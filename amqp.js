/* eslint-disable prefer-object-spread */
process.env.SUPPRESS_NO_CONFIG_WARNING = 'y';
process.env.ALLOW_CONFIG_MUTATIONS = 'y';

const path = require('path');
const config = require('config');
const amqpManager = require('amqp-connection-manager');
const { v4: uuid } = require('uuid');
const { name: product, version } = require('./package.json');
const { context, propagation } = require('@opentelemetry/api');

// init default config
const ourConfigDir = path.join(__dirname, 'config');
const baseConfig = config.util.loadFileConfigs(ourConfigDir);
config.util.setModuleDefaults('amqp', baseConfig);

function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]]; // eslint-disable-line no-param-reassign
  }
  return array;
}

function getDefaultDrainTimeoutMs() {
  if (config.has('amqp.shutdownDrainTimeoutMs')) {
    return Number(config.get('amqp.shutdownDrainTimeoutMs'));
  }
  return 25000;
}

function waitForInFlight(connection, timeoutMs) {
  if (connection._inFlight === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const start = Date.now();
    const interval = setInterval(() => {
      if (connection._inFlight === 0 || Date.now() - start >= timeoutMs) {
        clearInterval(interval);
        if (connection._inFlight > 0) {
          console.warn(
            connection._logLabel,
            `drain timeout after ${timeoutMs}ms with ${connection._inFlight} in-flight message(s)`,
          );
        }
        resolve();
      }
    }, 50);
  });
}

function scheduleSettlement(connection, delay, logLabel, doSettle, failureMessage) {
  connection._inFlight += 1;
  const run = () =>
    Promise.resolve()
      .then(doSettle)
      .catch((err) => {
        console.error(logLabel, failureMessage, err);
      })
      .finally(() => {
        connection._inFlight -= 1;
      });

  // Defer even for delay 0 so the handler's finally block runs first (microtasks
  // before macrotasks). Immediate run() would queue a microtask that can settle
  // before the handler decrements, breaking _inFlight accounting during drain.
  setTimeout(run, delay);
}

const connectionRegistry = new Set();
const namedConnections = new Map();

class AmqpConnection {
  constructor(options = {}) {
    this._shuttingDown = false;
    this._closePromise = null;
    this._neverConnected = true;
    this._channels = new Set();
    this._inFlight = 0;
    this._logLabel = options.connectionName ? `[ec.amqp:${options.connectionName}]` : '[ec.amqp]';

    const {
      hosts = [],
      user = 'guest',
      password = 'guest',
      tls = false,
      vhost = '',
      heartbeatIntervalInSeconds = 60,
      reconnectTimeInSeconds = 10,
    } = options;

    const encodedUser = encodeURIComponent(user);
    const encodedPassword = encodeURIComponent(password);
    const vhostPath = vhost ? `/${encodeURIComponent(vhost)}` : '';
    const connectionURLs = shuffleArray(
      hosts.map((host) => `amqp${tls ? 's' : ''}://${encodedUser}:${encodedPassword}@${host}${vhostPath}`),
    );

    const redactedURLs = connectionURLs.map((url) => url.replace(/\/\/[^@]+@/, '//***:***@'));
    console.log(this._logLabel, 'trying to connect...', JSON.stringify({ connectionURLs: redactedURLs }));

    let clientProperties;
    if (process.env.HOSTNAME) {
      clientProperties = {
        connection_name: `${process.env.HOSTNAME}-${process.pid}`,
        product,
        version,
      };
    }

    this._connectionManager = amqpManager.connect(connectionURLs, {
      json: true,
      heartbeatIntervalInSeconds,
      reconnectTimeInSeconds,
      connectionOptions: {
        clientProperties,
      },
    });

    this._connectionManager.on('connect', (c) => {
      console.log(
        this._logLabel,
        `connected to ${c.url.replace(/\/\/[^@]+@/, '//***:***@')} (${clientProperties ? clientProperties.connection_name : 'no hostname'})`,
      );
      this._neverConnected = false;
    });
    this._connectionManager.on('connectFailed', (err) => {
      console.error(this._logLabel, 'connect failed:', err);
    });
    this._connectionManager.on('disconnect', ({ err }) => {
      console.warn(
        this._logLabel,
        `disconnected (${hosts.join('|')}) (${clientProperties ? clientProperties.connection_name : 'no hostname'})`,
      );
      if (err) {
        console.warn(this._logLabel, 'disconnect reason:', err.message, err.stack, JSON.stringify(err));
      }
    });

    connectionRegistry.add(this);
  }

  get connectionManager() {
    return this._connectionManager;
  }

  _trackChannel(channelWrapper) {
    this._channels.add(channelWrapper);
    channelWrapper.once('close', () => {
      this._channels.delete(channelWrapper);
    });
    return channelWrapper;
  }

  async isReachable() {
    if (this._shuttingDown) {
      console.info(this._logLabel, 'is shutting down');
      return false;
    }
    if (this._connectionManager.isConnected()) {
      return true;
    }
    if (this._neverConnected) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (this._connectionManager.isConnected()) {
        return true;
      }
      throw new Error('amqp did not connect yet');
    }
    throw new Error('amqp is not connected');
  }

  async workerQueue(queueName, exchange, bindings, handler, prefetch = 1) {
    const connection = this;
    const channelWrapper = this._trackChannel(
      this._connectionManager.createChannel({
        setup(channel) {
          return Promise.all([
            channel.assertExchange(exchange, 'topic', { durable: true }),
            channel.assertQueue(queueName, {
              durable: true,
              arguments: {
                'x-queue-type': 'quorum',
              },
            }),
            channel.prefetch(prefetch),
            ...bindings.map((binding) => channel.bindQueue(queueName, exchange, binding)),
          ]);
        },
      }),
    );

    await channelWrapper.consume(
      queueName,
      async (message) => {
        if (!message) {
          // Consumer canceled (e.g. during graceful shutdown) — expected, not an error.
          return;
        }
        connection._inFlight += 1;
        const logLabel = connection._logLabel;
        try {
          const event = JSON.parse(message.content.toString());
          const properties = Object.assign({}, message.properties, { redelivered: message.fields.redelivered });
          let messageSettledBy;
          const trySettleMessage = (nextAction) => {
            if (messageSettledBy) {
              console.warn(
                logLabel,
                `message(type=${message.properties.type || 'unknown'}) already settled by ${messageSettledBy}, ignoring ${nextAction}`,
              );
              return false;
            }
            messageSettledBy = nextAction;
            return true;
          };
          const ack = () => {
            if (!trySettleMessage('ack')) {
              return;
            }
            channelWrapper.ack(message);
          };
          const nack = (timeout = 10000, requeue = false, redirectQueue) => {
            if (!trySettleMessage('nack')) {
              return;
            }
            const delay = connection._shuttingDown ? 0 : timeout;
            const doNack = async () => {
              if (redirectQueue) {
                await channelWrapper.assertQueue(redirectQueue, {
                  durable: true,
                  arguments: {
                    'x-queue-type': 'quorum',
                  },
                });
                await channelWrapper.sendToQueue(redirectQueue, message.content, message.properties);
              }
              return channelWrapper.nack(message, false, requeue);
            };
            scheduleSettlement(
              connection,
              delay,
              logLabel,
              doNack,
              delay === 0 ? 'nack during shutdown failed:' : 'nack failed:',
            );
          };
          try {
            await handler(event, properties, {
              ack,
              nack,
            });
          } catch (err) {
            console.error(logLabel, 'workerQueue handler error:', err);
            nack(10000, true);
          }
        } finally {
          connection._inFlight -= 1;
        }
      },
      { exclusive: false },
    );

    return channelWrapper;
  }

  async subscribe(queueNamePrefix, exchange, bindings, handler, options = {}) {
    const connection = this;
    const queueName = `${queueNamePrefix}-${uuid()}`;
    let consumeOptions;
    if (options.noAck) {
      consumeOptions = { noAck: true };
    }
    let exchangeType = 'topic';
    if (options.exchangeType) {
      exchangeType = options.exchangeType;
    }

    const channelWrapper = this._trackChannel(
      this._connectionManager.createChannel({
        setup(channel) {
          return Promise.all([
            channel.assertExchange(exchange, exchangeType, {
              durable: 'durableExchange' in options ? options.durableExchange : true,
            }),
            channel.assertQueue(queueName, {
              durable: 'durableQueue' in options ? options.durableQueue : false,
              exclusive: 'exclusiveQueue' in options ? options.exclusiveQueue : true,
              arguments: {
                'x-queue-type': 'classic',
              },
            }),
            ...bindings.map((binding) => channel.bindQueue(queueName, exchange, binding)),
          ]);
        },
      }),
    );

    await channelWrapper.consume(
      queueName,
      async (message) => {
        if (!message) {
          // Consumer canceled (e.g. during graceful shutdown) — expected, not an error.
          return;
        }
        connection._inFlight += 1;
        const logLabel = connection._logLabel;
        try {
          const event = JSON.parse(message.content.toString());
          let messageSettledBy;
          const trySettleMessage = (nextAction) => {
            if (messageSettledBy) {
              console.warn(
                logLabel,
                `message(type=${message.properties.type || 'unknown'}) already settled by ${messageSettledBy}, ignoring ${nextAction}`,
              );
              return false;
            }
            messageSettledBy = nextAction;
            return true;
          };
          const ack = () => {
            if (!trySettleMessage('ack')) {
              return;
            }
            channelWrapper.ack(message);
          };
          const nack = (timeout = 10000) => {
            if (!trySettleMessage('nack')) {
              return;
            }
            const delay = connection._shuttingDown ? 0 : timeout;
            const doNack = async () => channelWrapper.nack(message);
            scheduleSettlement(
              connection,
              delay,
              logLabel,
              doNack,
              delay === 0 ? 'nack during shutdown failed:' : 'nack failed:',
            );
          };
          try {
            await handler(event, message.properties, {
              ack,
              nack,
            });
          } catch (err) {
            console.error(logLabel, 'subscribe handler error:', err);
            nack(10000);
          }
        } finally {
          connection._inFlight -= 1;
        }
      },
      Object.assign({}, { exclusive: true }, consumeOptions),
    );

    return channelWrapper;
  }

  plainChannel(exchange, exchangeType = 'topic', durable = true) {
    if (typeof exchangeType === 'function') {
      console.error(this._logLabel, 'plainChannel `channelCallback` has been removed in v0.8.0');
      exchangeType = 'topic'; // eslint-disable-line no-param-reassign
    }
    return this._trackChannel(
      this._connectionManager.createChannel({
        setup(channel) {
          return channel.assertExchange(exchange, exchangeType, { durable });
        },
      }),
    );
  }

  async publishChannel(exchange, exchangeType, durable) {
    const channelWrapper = this.plainChannel(exchange, exchangeType, durable);
    return async function publish(routingKey, content, type, appID, options) {
      const headers = { ...(options && options.headers) };
      propagation.inject(context.active(), headers);

      return channelWrapper.publish(
        exchange,
        routingKey,
        Buffer.from(JSON.stringify(content)),
        Object.assign(
          {
            persistent: true,
            contentType: 'application/json',
            messageId: uuid(),
            type: 'event',
            appId: 'unknown',
            timestamp: new Date().getTime(),
          },
          { type, appId: appID },
          options,
          { headers },
        ),
      );
    };
  }

  async close(options = {}) {
    if (this._closePromise) {
      return this._closePromise;
    }
    this._shuttingDown = true;
    const drainTimeoutMs =
      options.drainTimeoutMs !== undefined ? options.drainTimeoutMs : getDefaultDrainTimeoutMs();

    this._closePromise = (async () => {
      try {
        // 1. Stop receiving new messages
        await Promise.all(
          [...this._channels].map((ch) =>
            typeof ch.cancelAll === 'function' ? ch.cancelAll().catch(() => {}) : Promise.resolve(),
          ),
        );

        // 2. Wait for in-flight handlers to finish (and ack/nack)
        await waitForInFlight(this, drainTimeoutMs);

        // 3. Close channels + connection
        await this._connectionManager.close();
      } catch (err) {
        console.error(this._logLabel, 'Error during graceful shutdown:', err);
      }
    })();

    return this._closePromise;
  }
}

function createConnection(name, options) {
  const opts = typeof name === 'object' ? name : options;
  const useMock =
    process.env.NODE_ENV === 'testing' || (opts && opts.active === false);

  if (useMock) {
    const mock = createMockConnection(typeof name === 'object' ? undefined : name);
    if (typeof name === 'object') {
      return mock;
    }
    if (namedConnections.has(name)) {
      throw new Error(`ec.amqp: connection "${name}" already exists`);
    }
    namedConnections.set(name, mock);
    return mock;
  }
  if (typeof name === 'object') {
    return new AmqpConnection(name);
  }
  if (namedConnections.has(name)) {
    throw new Error(`ec.amqp: connection "${name}" already exists`);
  }
  const connection = new AmqpConnection({ ...options, connectionName: name });
  namedConnections.set(name, connection);
  return connection;
}

function getConnection(name) {
  const connection = namedConnections.get(name);
  if (!connection) {
    throw new Error(
      `ec.amqp: connection "${name}" not found. Create it first with createConnection("${name}", options).`,
    );
  }
  return connection;
}

function createMockConnection(connectionName) {
  const logLabel = connectionName ? `[ec.amqp:${connectionName}]` : '[ec.amqp]';
  console.warn(logLabel, 'ec.amqp is in testing mode and not attempting to connect to RabbitMQ.');
  const mockConnectionManager = {
    isConnected: () => true,
    createChannel: () => ({
      publish: () => {},
      addSetup: () => Promise.resolve(),
      cancelAll: () => Promise.resolve(),
      once: () => {},
    }),
    close: () => Promise.resolve(),
  };
  const mock = {
    _shuttingDown: false,
    _closePromise: null,
    _channels: new Set(),
    _inFlight: 0,
    _logLabel: logLabel,
    connectionManager: mockConnectionManager,
    isReachable: () => Promise.resolve(true),
    workerQueue: () => Promise.resolve(mockConnectionManager.createChannel()),
    subscribe: () => Promise.resolve(mockConnectionManager.createChannel()),
    plainChannel: () => mockConnectionManager.createChannel(),
    publishChannel: () => Promise.resolve(() => {}),
    close(options = {}) {
      if (this._closePromise) {
        return this._closePromise;
      }
      this._shuttingDown = true;
      const drainTimeoutMs =
        options.drainTimeoutMs !== undefined ? options.drainTimeoutMs : getDefaultDrainTimeoutMs();

      this._closePromise = (async () => {
        try {
          await Promise.all(
            [...this._channels].map((ch) =>
              typeof ch.cancelAll === 'function' ? ch.cancelAll().catch(() => {}) : Promise.resolve(),
            ),
          );
          await waitForInFlight(this, drainTimeoutMs);
          await this.connectionManager.close();
        } catch (err) {
          console.error(logLabel, 'Error during graceful shutdown:', err);
        }
      })();

      return this._closePromise;
    },
  };
  connectionRegistry.add(mock);
  return mock;
}

const isTesting =
  process.env.NODE_ENV === 'testing' || (config.has('amqp.active') && config.get('amqp.active') === false);

let defaultConnection;

function getDefaultConnection() {
  if (!defaultConnection) {
    if (isTesting) {
      defaultConnection = createMockConnection('default');
    } else {
      defaultConnection = createConnection({
        connectionName: 'default',
        hosts: config.get('amqp.hosts'),
        user: config.get('amqp.user'),
        password: config.get('amqp.password'),
        tls: config.get('amqp.tls'),
        vhost: config.has('amqp.vhost') ? config.get('amqp.vhost') : '',
        heartbeatIntervalInSeconds: config.get('amqp.heartbeatIntervalInSeconds'),
        reconnectTimeInSeconds: config.get('amqp.reconnectTimeInSeconds'),
      });
    }
  }
  return defaultConnection;
}

let _globalShutdownPromise = null;

async function closeAllRegisteredConnections(options) {
  for (;;) {
    const pending = [];
    for (const conn of connectionRegistry) {
      if (!conn._closePromise) {
        pending.push(conn);
      }
    }
    if (defaultConnection && !connectionRegistry.has(defaultConnection) && !defaultConnection._closePromise) {
      pending.push(defaultConnection);
    }
    if (pending.length === 0) {
      return;
    }
    await Promise.all(pending.map((conn) => conn.close(options)));
  }
}

async function gracefulShutdown(options = {}) {
  if (!_globalShutdownPromise) {
    _globalShutdownPromise = closeAllRegisteredConnections(options);
  }
  return _globalShutdownPromise;
}

function registerProcessHandlers() {
  if (process.env.AMQP_AUTO_SHUTDOWN_HANDLERS === 'false') {
    return;
  }

  process.on('SIGHUP', async () => {
    console.log('[ec.amqp] SIGHUP received.');
    await gracefulShutdown();
  });

  process.on('SIGINT', async () => {
    console.log('[ec.amqp] SIGINT received.');
    await gracefulShutdown();
  });

  process.on('SIGTERM', async () => {
    console.log('[ec.amqp] SIGTERM received.');
    await gracefulShutdown();
  });

  // Close connections on fatal errors; leave process.exit to the app when handlers are disabled.
  process.on('uncaughtException', async (err) => {
    console.log('[ec.amqp] uncaughtException received.', err);
    await gracefulShutdown();
    process.exit(1);
  });

  process.on('unhandledRejection', async () => {
    console.log('[ec.amqp] unhandledRejection received.');
    await gracefulShutdown();
    process.exit(1);
  });
}

registerProcessHandlers();

const moduleExports = {
  isReachable: (...args) => getDefaultConnection().isReachable(...args),
  workerQueue: (...args) => getDefaultConnection().workerQueue(...args),
  subscribe: (...args) => getDefaultConnection().subscribe(...args),
  plainChannel: (...args) => getDefaultConnection().plainChannel(...args),
  publishChannel: (...args) => getDefaultConnection().publishChannel(...args),
  gracefulShutdown,
  createConnection,
  getConnection,
  AmqpConnection,
};

Object.defineProperty(moduleExports, 'connectionManager', {
  get: () => getDefaultConnection().connectionManager,
  enumerable: true,
});

module.exports = moduleExports;
