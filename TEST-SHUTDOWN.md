# Graceful Shutdown Test Suite

This test suite verifies all graceful shutdown behaviors of the AMQP module.

## Running Tests

### Run all tests:
```bash
node test-graceful-shutdown.js
# or
node test-graceful-shutdown.js all
```

### Run individual tests:
```bash
node test-graceful-shutdown.js uncaughtException
node test-graceful-shutdown.js unhandledRejection
node test-graceful-shutdown.js sigterm
node test-graceful-shutdown.js sigint
node test-graceful-shutdown.js sighup
node test-graceful-shutdown.js errorHandling
node test-graceful-shutdown.js idempotency
node test-graceful-shutdown.js cancelBeforeClose
node test-graceful-shutdown.js drainInFlight
node test-graceful-shutdown.js drainTimeout
node test-graceful-shutdown.js pendingSettlementDrain
node test-graceful-shutdown.js immediateSettlementOrdering
node test-graceful-shutdown.js shutdownLateConnections
node test-graceful-shutdown.js autoHandlersOptOut
```

## Test Coverage

### 1. **Uncaught Exception Handler**
Tests that uncaught exceptions trigger graceful shutdown and the process exits with code 1.

### 2. **Unhandled Rejection Handler**
Tests that unhandled promise rejections trigger graceful shutdown and the process exits with code 1.

### 3. **Signal Handlers (SIGTERM, SIGINT, SIGHUP)**
Tests that signal handlers properly close AMQP connections when the process receives termination signals.

### 4. **Error Handling**
Tests that errors during `connectionManager.close()` are properly caught and logged without crashing the shutdown process.

### 5. **Idempotency**
Tests that parallel `gracefulShutdown()` calls only close connections once (global shutdown lock + per-connection `_closePromise`).

### 6. **Cancel Before Close**
Tests that `cancelAll()` on tracked channels runs before `connectionManager.close()`.

### 7. **Drain In-Flight**
Tests that `close()` waits until `_inFlight` reaches 0 before closing the connection.

### 8. **Drain Timeout**
Tests that `close()` proceeds after `drainTimeoutMs` even if handlers are still in flight.

### 9. **Pending Settlement Drain**
Tests that `close()` waits while a delayed `nack(timeout)` settlement is still pending (`_inFlight` elevated after handler returns).

### 10. **Immediate Settlement Ordering**
Tests that `nack(0)` / shutdown settlement is deferred until after the handler `finally` block, keeping `_inFlight` accounting correct.

### 11. **Shutdown Late Connections**
Tests that connections added to `connectionRegistry` after `gracefulShutdown()` starts are still closed (no snapshot race).

### 12. **Auto Handlers Opt-Out**
Tests that `AMQP_AUTO_SHUTDOWN_HANDLERS=false` skips registration of process signal/exception handlers.

## Test Environment

All tests run with `NODE_ENV=testing` to use the mock connection manager, ensuring tests don't require a real RabbitMQ connection.

## Expected Behavior

- **Signal handlers**: Should call `gracefulShutdown()` but NOT call `process.exit()` (process exits naturally)
- **Exception handlers**: Should call `gracefulShutdown()` AND call `process.exit(1)`
- **Idempotency**: Multiple shutdown attempts should only close once
- **Error handling**: Errors during shutdown should be logged but not crash the process
- **Drain sequence**: cancel consumers → wait for in-flight (with timeout) → close connection
- **Opt-out**: With `AMQP_AUTO_SHUTDOWN_HANDLERS=false`, apps must call `gracefulShutdown()` themselves
