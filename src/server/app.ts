import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { pinoHttp } from 'pino-http';
import { z } from 'zod';
import { CacheError, ValidationError, extractErrorMessage } from '../errors/cache-errors.js';
import type { ICache, IMetricsCollector } from '../interfaces/cache.js';
import type { IRedisClient } from '../interfaces/redis.js';
import type { AppLogger } from '../utils/logger.js';

export interface HttpServerDeps {
  readonly cache: ICache;
  readonly redis: IRedisClient;
  readonly metrics: IMetricsCollector;
  readonly instanceId: string;
  readonly logger: AppLogger;
}

const setBodySchema = z.object({
  value: z.unknown().refine((val) => val !== undefined, {
    message: 'value is required and must not be undefined',
  }),
  ttlMs: z.number().int().min(0).max(31_536_000_000).optional(),
});

const cleanupBodySchema = z
  .object({
    batchSize: z.number().int().min(1).max(1000).optional(),
  })
  .optional();

function extractKeyParam(req: Request): string {
  const raw = req.params.key;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ValidationError('Route parameter "key" is required');
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ValidationError('Route parameter "key" contains invalid URL encoding');
  }
}

export function createHttpApp(deps: HttpServerDeps): Express {
  const { cache, redis, metrics, instanceId, logger } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) => req.url === '/health' || req.url === '/ready',
      },
    }),
  );

  // Liveness probe
  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      instanceId,
      uptimeSeconds: Number(process.uptime().toFixed(2)),
    });
  });

  // Readiness probe verifying live Redis connectivity
  app.get('/ready', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const pong = await redis.ping();
      res.status(200).json({
        status: 'ready',
        instanceId,
        redis: pong,
      });
    } catch (err: unknown) {
      next(err);
    }
  });

  // Prometheus text metrics endpoint
  app.get('/metrics', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const stats = await cache.getStats();
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.status(200).send(metrics.formatPrometheus(stats));
    } catch (err: unknown) {
      next(err);
    }
  });

  // JSON cache statistics endpoint
  app.get('/api/v1/stats', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const stats = await cache.getStats();
      res.status(200).json(stats);
    } catch (err: unknown) {
      next(err);
    }
  });

  // Clear entire cache namespace
  app.post('/api/v1/cache/clear', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const removed = await cache.clear();
      res.status(200).json({ cleared: true, removed });
    } catch (err: unknown) {
      next(err);
    }
  });

  // Trigger bounded active TTL cleanup
  app.post('/api/v1/cache/cleanup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = cleanupBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid cleanup request body', {
          issues: parsed.error.issues,
        });
      }
      const result = await cache.cleanupExpired(parsed.data?.batchSize);
      res.status(200).json(result);
    } catch (err: unknown) {
      next(err);
    }
  });

  // Existence check (does not alter LRU recency)
  app.get('/api/v1/cache/:key/exists', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = extractKeyParam(req);
      const exists = await cache.exists(key);
      res.status(200).json({ key, exists });
    } catch (err: unknown) {
      next(err);
    }
  });

  // Hot-key getOrLoad endpoint (demonstrates SingleFlight + distributed locking + fencing)
  app.post('/api/v1/cache/:key/load', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = extractKeyParam(req);
      const bodySchema = z.object({
        ttlMs: z.number().int().min(0).max(31_536_000_000).optional(),
        delayMs: z.number().int().min(0).max(10_000).default(50),
        value: z.unknown().optional(),
      });
      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new ValidationError('Invalid load request body', {
          issues: parsed.error.issues,
        });
      }

      let loadedFromSource = false;
      const result = await cache.getOrLoad<unknown>(
        key,
        async () => {
          loadedFromSource = true;
          if (parsed.data.delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, parsed.data.delayMs));
          }
          return (
            parsed.data.value ?? {
              key,
              loadedBy: instanceId,
              loadedAt: new Date().toISOString(),
            }
          );
        },
        { ttlMs: parsed.data.ttlMs },
      );

      res.status(200).json({
        key,
        value: result,
        loadedFromSource,
        servedBy: instanceId,
      });
    } catch (err: unknown) {
      next(err);
    }
  });

  // GET cached value
  app.get('/api/v1/cache/:key', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = extractKeyParam(req);
      const value = await cache.get<unknown>(key);
      if (value === null) {
        res.status(404).json({
          error: 'CACHE_MISS',
          message: `Key "${key}" not found`,
          key,
        });
        return;
      }
      res.status(200).json({ key, value, servedBy: instanceId });
    } catch (err: unknown) {
      next(err);
    }
  });

  // PUT cached value with optional per-key TTL
  app.put('/api/v1/cache/:key', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = extractKeyParam(req);
      const parsed = setBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid cache set body', {
          issues: parsed.error.issues,
        });
      }
      const result = await cache.set(key, parsed.data.value, {
        ttlMs: parsed.data.ttlMs,
      });
      res.status(200).json({
        key,
        ...result,
        servedBy: instanceId,
      });
    } catch (err: unknown) {
      next(err);
    }
  });

  // DELETE cached value
  app.delete('/api/v1/cache/:key', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = extractKeyParam(req);
      const deleted = await cache.delete(key);
      res.status(200).json({ key, deleted, servedBy: instanceId });
    } catch (err: unknown) {
      next(err);
    }
  });

  // Typed error handler mapping CacheError subclasses to structured JSON responses
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof CacheError) {
      if (err.statusCode >= 500) {
        logger.error({ err: err.toJSON() }, err.message);
      } else {
        logger.warn({ err: err.toJSON() }, err.message);
      }
      res.status(err.statusCode).json({
        error: err.code,
        message: err.message,
        retryable: err.retryable,
        context: err.context,
      });
      return;
    }

    const message = extractErrorMessage(err);
    logger.error({ err: message }, 'Unhandled Express error');
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred',
      retryable: false,
    });
  });

  return app;
}
