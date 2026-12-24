import { z } from 'zod';
import { ConfigurationError } from '../errors/cache-errors.js';

const booleanFromEnv = z.union([z.boolean(), z.string()]).transform((value, ctx) => {
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === '') {
    return false;
  }
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: `Invalid boolean value: "${value}"`,
  });
  return z.NEVER;
});

const optionalString = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    HOST: z.string().min(1).default('0.0.0.0'),
    INSTANCE_ID: z.string().min(1).default(`node-${process.pid}`),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(10000),

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    LOG_PRETTY: booleanFromEnv.default(false),

    REDIS_URL: optionalString,
    REDIS_HOST: z.string().min(1).default('localhost'),
    REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
    REDIS_PASSWORD: optionalString,
    REDIS_DB: z.coerce.number().int().min(0).max(15).default(0),
    REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
    REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(50).max(60000).default(3000),
    REDIS_MAX_RECONNECT_RETRIES: z.coerce.number().int().min(0).max(50).default(5),
    REDIS_RECONNECT_BASE_DELAY_MS: z.coerce.number().int().min(10).max(10000).default(100),
    REDIS_RECONNECT_MAX_DELAY_MS: z.coerce.number().int().min(50).max(60000).default(2000),

    CACHE_NAMESPACE: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/, 'CACHE_NAMESPACE must be alphanumeric with _ or -')
      .default('lru_cache'),
    CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(10_000_000).default(10000),
    CACHE_DEFAULT_TTL_MS: z.coerce.number().int().min(0).max(31_536_000_000).default(300000),
    CACHE_MAX_CLEANUP_BATCH: z.coerce.number().int().min(1).max(1000).default(64),
    CACHE_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(0).max(3_600_000).default(30000),

    LOCK_TTL_MS: z.coerce.number().int().min(100).max(300000).default(10000),
    LOCK_MAX_RETRIES: z.coerce.number().int().min(0).max(100).default(10),
    LOCK_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(1).max(5000).default(25),
    LOCK_RETRY_MAX_DELAY_MS: z.coerce.number().int().min(5).max(10000).default(250),
    LOCK_AUTO_EXTEND: booleanFromEnv.default(true),
    LOCK_EXTEND_INTERVAL_RATIO: z.coerce.number().min(0.1).max(0.8).default(0.5),

    LOADER_TIMEOUT_MS: z.coerce.number().int().min(50).max(300000).default(8000),
  })
  .superRefine((data, ctx) => {
    if (data.REDIS_RECONNECT_MAX_DELAY_MS < data.REDIS_RECONNECT_BASE_DELAY_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REDIS_RECONNECT_MAX_DELAY_MS'],
        message: 'REDIS_RECONNECT_MAX_DELAY_MS must be >= REDIS_RECONNECT_BASE_DELAY_MS',
      });
    }
    if (data.LOCK_RETRY_MAX_DELAY_MS < data.LOCK_RETRY_BASE_DELAY_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LOCK_RETRY_MAX_DELAY_MS'],
        message: 'LOCK_RETRY_MAX_DELAY_MS must be >= LOCK_RETRY_BASE_DELAY_MS',
      });
    }
    if (data.REDIS_URL !== undefined) {
      try {
        const parsed = new URL(data.REDIS_URL);
        if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['REDIS_URL'],
            message: 'REDIS_URL protocol must be redis:// or rediss://',
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['REDIS_URL'],
          message: 'REDIS_URL must be a valid URL',
        });
      }
    }
  });

export interface ServerConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly host: string;
  readonly instanceId: string;
  readonly shutdownTimeoutMs: number;
}

export interface LogConfig {
  readonly level: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  readonly pretty: boolean;
}

export interface RedisConfig {
  readonly url?: string;
  readonly host: string;
  readonly port: number;
  readonly password?: string;
  readonly database: number;
  readonly connectTimeoutMs: number;
  readonly commandTimeoutMs: number;
  readonly maxReconnectRetries: number;
  readonly reconnectBaseDelayMs: number;
  readonly reconnectMaxDelayMs: number;
}

export interface CacheConfig {
  readonly namespace: string;
  readonly maxEntries: number;
  readonly defaultTtlMs: number;
  readonly maxCleanupBatch: number;
  readonly cleanupIntervalMs: number;
  readonly loaderTimeoutMs: number;
}

export interface LockConfig {
  readonly ttlMs: number;
  readonly maxRetries: number;
  readonly retryBaseDelayMs: number;
  readonly retryMaxDelayMs: number;
  readonly autoExtend: boolean;
  readonly extendIntervalRatio: number;
}

export interface AppConfig {
  readonly server: ServerConfig;
  readonly log: LogConfig;
  readonly redis: RedisConfig;
  readonly cache: CacheConfig;
  readonly lock: LockConfig;
}

/**
 * Validates environment variables with Zod and returns an immutable typed AppConfig.
 * Throws ConfigurationError with all validation issues if any variable is invalid.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    throw new ConfigurationError('Invalid environment configuration', { issues }, result.error);
  }

  const parsed = result.data;
  return {
    server: {
      nodeEnv: parsed.NODE_ENV,
      port: parsed.PORT,
      host: parsed.HOST,
      instanceId: parsed.INSTANCE_ID,
      shutdownTimeoutMs: parsed.SHUTDOWN_TIMEOUT_MS,
    },
    log: {
      level: parsed.LOG_LEVEL,
      pretty: parsed.LOG_PRETTY,
    },
    redis: {
      url: parsed.REDIS_URL,
      host: parsed.REDIS_HOST,
      port: parsed.REDIS_PORT,
      password: parsed.REDIS_PASSWORD,
      database: parsed.REDIS_DB,
      connectTimeoutMs: parsed.REDIS_CONNECT_TIMEOUT_MS,
      commandTimeoutMs: parsed.REDIS_COMMAND_TIMEOUT_MS,
      maxReconnectRetries: parsed.REDIS_MAX_RECONNECT_RETRIES,
      reconnectBaseDelayMs: parsed.REDIS_RECONNECT_BASE_DELAY_MS,
      reconnectMaxDelayMs: parsed.REDIS_RECONNECT_MAX_DELAY_MS,
    },
    cache: {
      namespace: parsed.CACHE_NAMESPACE,
      maxEntries: parsed.CACHE_MAX_ENTRIES,
      defaultTtlMs: parsed.CACHE_DEFAULT_TTL_MS,
      maxCleanupBatch: parsed.CACHE_MAX_CLEANUP_BATCH,
      cleanupIntervalMs: parsed.CACHE_CLEANUP_INTERVAL_MS,
      loaderTimeoutMs: parsed.LOADER_TIMEOUT_MS,
    },
    lock: {
      ttlMs: parsed.LOCK_TTL_MS,
      maxRetries: parsed.LOCK_MAX_RETRIES,
      retryBaseDelayMs: parsed.LOCK_RETRY_BASE_DELAY_MS,
      retryMaxDelayMs: parsed.LOCK_RETRY_MAX_DELAY_MS,
      autoExtend: parsed.LOCK_AUTO_EXTEND,
      extendIntervalRatio: parsed.LOCK_EXTEND_INTERVAL_RATIO,
    },
  };
}

/**
 * Redacts credentials from a Redis URL so secrets never appear in logs or errors.
 */
export function redactRedisUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      parsed.password = '***';
    }
    if (parsed.username) {
      parsed.username = '***';
    }
    return parsed.toString();
  } catch {
    return '[invalid-redis-url]';
  }
}
