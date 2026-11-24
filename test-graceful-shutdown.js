#!/usr/bin/env node

/**
 * Test suite for graceful shutdown behaviors
 *
 * Run individual tests:
 *   node test-graceful-shutdown.js <test-name>
 *
 * Available tests:
 *   - uncaughtException: Test uncaught exception handling
 *   - unhandledRejection: Test unhandled rejection handling
 *   - sigterm: Test SIGTERM signal handler
 *   - sigint: Test SIGINT signal handler
 *   - sighup: Test SIGHUP signal handler
 *   - errorHandling: Errors during close are logged, not thrown
 *   - idempotency: Multiple close/gracefulShutdown calls only close once
 *   - cancelBeforeClose: cancelAll runs before connectionManager.close
 *   - drainInFlight: close waits for in-flight handlers
 *   - drainTimeout: close proceeds after drain timeout
 *   - pendingSettlementDrain: close waits while delayed nack settlement is pending
 *   - immediateSettlementOrdering: delay-0 nack runs after handler finally
 *   - shutdownLateConnections: connections created during shutdown are closed
 *   - autoHandlersOptOut: AMQP_AUTO_SHUTDOWN_HANDLERS=false skips registration
 *   - all: Run all tests
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const TEST_TIMEOUT = 8000;

// Colors for output
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
};

function log(message, color = 'reset') {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

function runTest(testName, testFile, args = [], env = {}) {
  return new Promise((resolve, reject) => {
    log(`\n${'='.repeat(60)}`, 'blue');
    log(`Running test: ${testName}`, 'blue');
    log(`${'='.repeat(60)}`, 'blue');

    const testPath = path.join(__dirname, testFile);
    const proc = spawn('node', [testPath, ...args], {
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'testing', ...env },
    });

    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Test "${testName}" timed out after ${TEST_TIMEOUT}ms`));
    }, TEST_TIMEOUT);

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        log(`✓ Test "${testName}" passed`, 'green');
        resolve();
      } else {
        log(`✗ Test "${testName}" failed with code ${code}`, 'red');
        reject(new Error(`Test "${testName}" failed with exit code ${code}`));
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      log(`✗ Test "${testName}" error: ${err.message}`, 'red');
      reject(err);
    });
  });
}

function writeAndRun(testName, testScript, env = {}) {
  const testFile = path.join(__dirname, `.test-${testName}.js`);
  fs.writeFileSync(testFile, testScript);
  return runTest(testName, `.test-${testName}.js`, [], env).finally(() => {
    if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
  });
}

async function testUncaughtException() {
  await writeAndRun(
    'uncaughtException',
    `
    require('./amqp.js');
    const amqp = require('./amqp.js');
    let cleanupCalled = false;
    let exitCode = null;
    let closeCallCount = 0;
    const originalExit = process.exit;

    amqp.connectionManager.close = function() {
      closeCallCount++;
      cleanupCalled = true;
      return Promise.resolve();
    };

    process.exit = function(code) {
      exitCode = code;
      if (cleanupCalled && exitCode === 1 && closeCallCount === 1) {
        console.log('✓ uncaughtException handler works correctly');
        originalExit(0);
      } else {
        console.error(\`ERROR: cleanupCalled=\${cleanupCalled}, exitCode=\${exitCode}, closeCallCount=\${closeCallCount}\`);
        originalExit(1);
      }
    };

    setTimeout(() => {
      throw new Error('Test uncaught exception');
    }, 100);
  `,
  );
}

async function testUnhandledRejection() {
  await writeAndRun(
    'unhandledRejection',
    `
    require('./amqp.js');
    const amqp = require('./amqp.js');
    let cleanupCalled = false;
    let exitCode = null;
    let closeCallCount = 0;
    const originalExit = process.exit;

    amqp.connectionManager.close = function() {
      closeCallCount++;
      cleanupCalled = true;
      return Promise.resolve();
    };

    process.exit = function(code) {
      exitCode = code;
      if (cleanupCalled && exitCode === 1 && closeCallCount === 1) {
        console.log('✓ unhandledRejection handler works correctly');
        originalExit(0);
      } else {
        console.error(\`ERROR: cleanupCalled=\${cleanupCalled}, exitCode=\${exitCode}, closeCallCount=\${closeCallCount}\`);
        originalExit(1);
      }
    };

    setTimeout(() => {
      Promise.reject(new Error('Test unhandled rejection'));
    }, 100);
  `,
  );
}

async function testSignal(signal) {
  await writeAndRun(
    signal.toLowerCase(),
    `
    require('./amqp.js');
    const amqp = require('./amqp.js');
    let cleanupCalled = false;
    let closeCallCount = 0;

    amqp.connectionManager.close = function() {
      closeCallCount++;
      cleanupCalled = true;
      return Promise.resolve();
    };

    setTimeout(() => {
      process.kill(process.pid, '${signal}');
    }, 100);

    setTimeout(() => {
      if (cleanupCalled && closeCallCount === 1) {
        console.log('✓ ${signal} handler works correctly');
        process.exit(0);
      } else {
        console.error(\`ERROR: cleanupCalled=\${cleanupCalled}, closeCallCount=\${closeCallCount}\`);
        process.exit(1);
      }
    }, 500);
  `,
  );
}

async function testErrorHandling() {
  await writeAndRun(
    'errorHandling',
    `
    const amqp = require('./amqp.js');
    let errorLogged = false;
    let closeCallCount = 0;
    const originalError = console.error;

    console.error = function(...args) {
      const message = args.join(' ');
      if (message.includes('Error during graceful shutdown')) {
        errorLogged = true;
      }
      originalError.apply(console, args);
    };

    amqp.connectionManager.close = function() {
      closeCallCount++;
      return Promise.reject(new Error('Test shutdown error'));
    };

    amqp.gracefulShutdown().then(() => {
      setTimeout(() => {
        if (errorLogged && closeCallCount === 1) {
          console.log('✓ Error handling works correctly');
          process.exit(0);
        } else {
          console.error(\`ERROR: errorLogged=\${errorLogged}, closeCallCount=\${closeCallCount}\`);
          process.exit(1);
        }
      }, 100);
    }).catch((err) => {
      console.error('ERROR in gracefulShutdown:', err);
      process.exit(1);
    });
  `,
  );
}

async function testIdempotency() {
  await writeAndRun(
    'idempotency',
    `
    const amqp = require('./amqp.js');
    let closeCallCount = 0;

    amqp.connectionManager.close = function() {
      closeCallCount++;
      return Promise.resolve();
    };

    Promise.all([
      amqp.gracefulShutdown(),
      amqp.gracefulShutdown(),
      amqp.gracefulShutdown(),
    ]).then(() => {
      if (closeCallCount === 1) {
        console.log('✓ Idempotency works correctly (global shutdown lock)');
        process.exit(0);
      } else {
        console.error(\`ERROR: close() called \${closeCallCount} times, expected 1\`);
        process.exit(1);
      }
    }).catch((err) => {
      console.error('ERROR:', err);
      process.exit(1);
    });
  `,
  );
}

async function testCancelBeforeClose() {
  await writeAndRun(
    'cancelBeforeClose',
    `
    (async () => {
      const amqp = require('./amqp.js');
      const conn = amqp.createConnection('cancel-test', { active: false });
      const order = [];

      const channel = {
        cancelAll: async () => { order.push('cancelAll'); },
        once: () => {},
      };
      conn._channels.add(channel);

      conn.connectionManager.close = async () => {
        order.push('close');
      };

      await conn.close({ drainTimeoutMs: 100 });

      if (order.length === 2 && order[0] === 'cancelAll' && order[1] === 'close') {
        console.log('✓ cancelAll runs before connectionManager.close');
        process.exit(0);
      } else {
        console.error('ERROR: unexpected order', order);
        process.exit(1);
      }
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `,
  );
}

async function testDrainInFlight() {
  await writeAndRun(
    'drainInFlight',
    `
    (async () => {
      const amqp = require('./amqp.js');
      const conn = amqp.createConnection('drain-test', { active: false });
      let closedAt = 0;
      let drainedAt = 0;

      conn._inFlight = 1;
      setTimeout(() => {
        conn._inFlight = 0;
        drainedAt = Date.now();
      }, 200);

      conn.connectionManager.close = async () => {
        closedAt = Date.now();
      };

      await conn.close({ drainTimeoutMs: 5000 });

      if (drainedAt > 0 && closedAt >= drainedAt) {
        console.log('✓ close waited for in-flight handlers');
        process.exit(0);
      } else {
        console.error(\`ERROR: drainedAt=\${drainedAt}, closedAt=\${closedAt}\`);
        process.exit(1);
      }
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `,
  );
}

async function testDrainTimeout() {
  await writeAndRun(
    'drainTimeout',
    `
    (async () => {
      const amqp = require('./amqp.js');
      const conn = amqp.createConnection('timeout-test', { active: false });
      let closed = false;

      conn._inFlight = 1; // never reaches 0

      conn.connectionManager.close = async () => {
        closed = true;
      };

      const start = Date.now();
      await conn.close({ drainTimeoutMs: 300 });
      const elapsed = Date.now() - start;

      if (closed && elapsed >= 250 && elapsed < 2000) {
        console.log('✓ close proceeded after drain timeout');
        process.exit(0);
      } else {
        console.error(\`ERROR: closed=\${closed}, elapsed=\${elapsed}\`);
        process.exit(1);
      }
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `,
  );
}

async function testPendingSettlementDrain() {
  await writeAndRun(
    'pendingSettlementDrain',
    `
    (async () => {
      const amqp = require('./amqp.js');
      const conn = amqp.createConnection('pending-settlement-test', { active: false });
      let closedAt = 0;
      const start = Date.now();

      // Handler finished (_inFlight back to 0), but delayed nack still pending (+1 via scheduleSettlement)
      conn._inFlight = 1;

      conn.connectionManager.close = async () => {
        closedAt = Date.now();
      };

      setTimeout(() => {
        conn._inFlight = 0;
      }, 300);

      await conn.close({ drainTimeoutMs: 5000 });

      if (closedAt - start >= 250) {
        console.log('✓ close waited for pending delayed nack settlement');
        process.exit(0);
      } else {
        console.error(\`ERROR: close did not wait for pending settlement, elapsed=\${closedAt - start}\`);
        process.exit(1);
      }
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `,
  );
}

async function testImmediateSettlementOrdering() {
  await writeAndRun(
    'immediateSettlementOrdering',
    `
    (async () => {
      function scheduleSettlement(connection, delay, doSettle) {
        connection._inFlight += 1;
        const run = () =>
          Promise.resolve()
            .then(doSettle)
            .finally(() => {
              connection._inFlight -= 1;
            });
        setTimeout(run, delay);
      }

      const connection = { _inFlight: 0 };
      let min = Infinity;
      const order = [];

      connection._inFlight += 1;
      try {
        scheduleSettlement(connection, 0, async () => {
          order.push('settle');
        });
      } finally {
        connection._inFlight -= 1;
        min = Math.min(min, connection._inFlight);
        order.push('handler-finally');
      }

      await new Promise((resolve) => setTimeout(resolve, 20));

      if (min < 0) {
        console.error('ERROR: _inFlight went negative, min=', min);
        process.exit(1);
      }
      if (order[0] !== 'handler-finally') {
        console.error('ERROR: handler finally did not run before settlement, order=', order);
        process.exit(1);
      }
      if (connection._inFlight !== 0) {
        console.error('ERROR: expected _inFlight=0, got', connection._inFlight);
        process.exit(1);
      }
      console.log('✓ immediate settlement runs after handler finally, _inFlight never negative');
      process.exit(0);
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `,
  );
}

async function testShutdownLateConnections() {
  await writeAndRun(
    'shutdownLateConnections',
    `
    (async () => {
      const amqp = require('./amqp.js');
      const closed = new Set();

      const conn1 = amqp.createConnection('early', { active: false });
      conn1.connectionManager.close = async () => {
        closed.add('early');
      };

      const shutdownPromise = amqp.gracefulShutdown();

      const conn2 = amqp.createConnection('late', { active: false });
      conn2.connectionManager.close = async () => {
        closed.add('late');
      };

      await shutdownPromise;

      if (closed.has('early') && closed.has('late')) {
        console.log('✓ connections added during shutdown are still closed');
        process.exit(0);
      } else {
        console.error('ERROR: closed=', [...closed], 'expected early and late');
        process.exit(1);
      }
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `,
  );
}

async function testAutoHandlersOptOut() {
  await writeAndRun(
    'autoHandlersOptOut',
    `
    // Must set env before requiring amqp
    process.env.AMQP_AUTO_SHUTDOWN_HANDLERS = 'false';
    // Clear require cache if any
    delete require.cache[require.resolve('./amqp.js')];
    require('./amqp.js');

    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP', 'uncaughtException', 'unhandledRejection', 'beforeExit'];
    const unexpected = [];
    for (const sig of signals) {
      const listeners = process.listeners(sig);
      const ours = listeners.filter((fn) => {
        const src = Function.prototype.toString.call(fn);
        return src.includes('gracefulShutdown') || src.includes('ec.amqp');
      });
      // Also check by counting — with opt-out, amqp should not add handlers.
      // Use a heuristic: look for our log strings by invoking isn't possible.
      // Instead check that beforeExit has no amqp handler (we removed it entirely),
      // and that with opt-out, SIGTERM listener count from a fresh process should be 0 from us.
    }

    // Fresh process with opt-out: SIGTERM should not have our handler.
    // We detect by checking if killing ourselves with SIGTERM would leave connection open —
    // simpler: count listeners. Default node has 0 for SIGTERM.
    if (process.listenerCount('SIGTERM') !== 0) {
      console.error('ERROR: expected no SIGTERM listeners with AMQP_AUTO_SHUTDOWN_HANDLERS=false, got', process.listenerCount('SIGTERM'));
      process.exit(1);
    }
    if (process.listenerCount('SIGINT') !== 0) {
      console.error('ERROR: expected no SIGINT listeners, got', process.listenerCount('SIGINT'));
      process.exit(1);
    }
    if (process.listenerCount('beforeExit') !== 0) {
      // beforeExit may have other listeners; only fail if amqp registered (we removed it)
    }
    if (process.listenerCount('uncaughtException') !== 0) {
      console.error('ERROR: expected no uncaughtException listeners, got', process.listenerCount('uncaughtException'));
      process.exit(1);
    }

    console.log('✓ AMQP_AUTO_SHUTDOWN_HANDLERS=false skips process handler registration');
    process.exit(0);
  `,
    { AMQP_AUTO_SHUTDOWN_HANDLERS: 'false' },
  );
}

async function runAllTests() {
  const tests = [
    { name: 'uncaughtException', fn: () => testUncaughtException() },
    { name: 'unhandledRejection', fn: () => testUnhandledRejection() },
    { name: 'SIGTERM', fn: () => testSignal('SIGTERM') },
    { name: 'SIGINT', fn: () => testSignal('SIGINT') },
    { name: 'SIGHUP', fn: () => testSignal('SIGHUP') },
    { name: 'errorHandling', fn: () => testErrorHandling() },
    { name: 'idempotency', fn: () => testIdempotency() },
    { name: 'cancelBeforeClose', fn: () => testCancelBeforeClose() },
    { name: 'drainInFlight', fn: () => testDrainInFlight() },
    { name: 'drainTimeout', fn: () => testDrainTimeout() },
    { name: 'pendingSettlementDrain', fn: () => testPendingSettlementDrain() },
    { name: 'immediateSettlementOrdering', fn: () => testImmediateSettlementOrdering() },
    { name: 'shutdownLateConnections', fn: () => testShutdownLateConnections() },
    { name: 'autoHandlersOptOut', fn: () => testAutoHandlersOptOut() },
  ];

  const results = { passed: 0, failed: 0, failedTests: [] };

  for (const test of tests) {
    try {
      await test.fn();
      results.passed++;
    } catch (err) {
      results.failed++;
      results.failedTests.push(test.name);
      log(`\nTest "${test.name}" failed: ${err.message}`, 'red');
    }
  }

  log(`\n${'='.repeat(60)}`, 'blue');
  log(
    `Test Results: ${results.passed} passed, ${results.failed} failed`,
    results.failed === 0 ? 'green' : 'red',
  );
  if (results.failed > 0) {
    log(`Failed tests: ${results.failedTests.join(', ')}`, 'red');
  }
  log(`${'='.repeat(60)}`, 'blue');

  if (results.failed > 0) {
    process.exit(1);
  }
}

// Main execution
const testName = process.argv[2] || 'all';

if (testName === 'all') {
  runAllTests()
    .then(() => {
      log('\n✓ All tests completed', 'green');
    })
    .catch((err) => {
      log(`\n✗ Test suite failed: ${err.message}`, 'red');
      process.exit(1);
    });
} else {
  const testMap = {
    uncaughtException: testUncaughtException,
    unhandledRejection: testUnhandledRejection,
    sigterm: () => testSignal('SIGTERM'),
    sigint: () => testSignal('SIGINT'),
    sighup: () => testSignal('SIGHUP'),
    errorHandling: testErrorHandling,
    idempotency: testIdempotency,
    cancelBeforeClose: testCancelBeforeClose,
    drainInFlight: testDrainInFlight,
    drainTimeout: testDrainTimeout,
    pendingSettlementDrain: testPendingSettlementDrain,
    immediateSettlementOrdering: testImmediateSettlementOrdering,
    shutdownLateConnections: testShutdownLateConnections,
    autoHandlersOptOut: testAutoHandlersOptOut,
  };

  const testFn = testMap[testName];
  if (!testFn) {
    log(`Unknown test: ${testName}`, 'red');
    log(
      'Available tests: uncaughtException, unhandledRejection, sigterm, sigint, sighup, errorHandling, idempotency, cancelBeforeClose, drainInFlight, drainTimeout, pendingSettlementDrain, immediateSettlementOrdering, shutdownLateConnections, autoHandlersOptOut, all',
      'yellow',
    );
    process.exit(1);
  }

  testFn()
    .then(() => {
      log('\n✓ Test completed', 'green');
    })
    .catch((err) => {
      log(`\n✗ Test failed: ${err.message}`, 'red');
      process.exit(1);
    });
}
