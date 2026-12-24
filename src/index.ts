import { createServer, type Server } from 'node:http';
import { loadConfig } from './config/env.js';
import { createCacheRuntime } from './container.js';
import { extractErrorMessage } from './errors/cache-errors.js';
import { createHttpApp } from './server/app.js';
import { createLogger } from './utils/logger.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.log, config.server.instanceId);
  const runtime = createCacheRuntime(config, logger);

  await runtime.connect();

  const app = createHttpApp({
    cache: runtime.cache,
    redis: runtime.redis,
    metrics: runtime.metrics,
    instanceId: config.server.instanceId,
    logger,
  });

  const server: Server = createServer(app);
  let shuttingDown = false;

  const gracefulShutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Received shutdown signal; draining connections');

    const forceExitTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, config.server.shutdownTimeoutMs);
    forceExitTimer.unref();

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      await runtime.shutdown();
      clearTimeout(forceExitTimer);
      logger.info('Graceful shutdown completed');
      process.exit(0);
    } catch (err: unknown) {
      logger.error({ err: extractErrorMessage(err) }, 'Error during graceful shutdown');
      clearTimeout(forceExitTimer);
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
  process.on('unhandledRejection', (reason: unknown) => {
    logger.fatal({ err: extractErrorMessage(reason) }, 'Unhandled promise rejection');
    void gracefulShutdown('unhandledRejection');
  });
  process.on('uncaughtException', (err: Error) => {
    logger.fatal({ err: err.message, stack: err.stack }, 'Uncaught exception');
    void gracefulShutdown('uncaughtException');
  });

  await new Promise<void>((resolve) => {
    server.listen(config.server.port, config.server.host, () => {
      logger.info(
        {
          host: config.server.host,
          port: config.server.port,
          namespace: config.cache.namespace,
          maxEntries: config.cache.maxEntries,
        },
        'Shared distributed LRU cache server listening',
      );
      resolve();
    });
  });
}

bootstrap().catch((err: unknown) => {
  console.error('Fatal startup error:', extractErrorMessage(err));
  process.exit(1);
});
