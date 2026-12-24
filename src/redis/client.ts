import { createClient, type RedisClientType } from 'redis';
import type { RedisConfig } from '../config/env.js';
import { redactRedisUrl } from '../config/env.js';
import {
  RedisConnectionError,
  RedisOperationError,
  extractErrorMessage,
  wrapRedisError,
} from '../errors/cache-errors.js';
import type {
  IRedisClient,
  RedisConnectionState,
  RedisEvalOptions,
  RedisInfoMemory,
} from '../interfaces/redis.js';
import type { AppLogger } from '../utils/logger.js';

type NodeRedisClient = RedisClientType<
  Record<string, never>,
  Record<string, never>,
  Record<string, never>
>;

/**
 * Computes bounded exponential backoff with full jitter for reconnect attempts.
 */
export function calculateReconnectDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number = Math.random,
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  return Math.max(10, Math.floor(exponential * (0.5 + randomFn() * 0.5)));
}

/**
 * Parses Redis `INFO memory` response into structured memory metrics.
 */
export function parseRedisMemoryInfo(info: string): RedisInfoMemory {
  const fields = new Map<string, string>();
  for (const rawLine of info.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    fields.set(line.slice(0, colonIdx), line.slice(colonIdx + 1));
  }

  const usedMemoryBytes = Number.parseInt(fields.get('used_memory') ?? '0', 10) || 0;
  const maxMemoryBytes = Number.parseInt(fields.get('maxmemory') ?? '0', 10) || 0;
  const usedMemoryHuman = fields.get('used_memory_human') ?? `${usedMemoryBytes}B`;
  const maxMemoryHuman = fields.get('maxmemory_human') ?? `${maxMemoryBytes}B`;
  const maxMemoryPolicy = fields.get('maxmemory_policy') ?? 'unknown';
  const utilizationRatio =
    maxMemoryBytes > 0 ? Number((usedMemoryBytes / maxMemoryBytes).toFixed(4)) : null;

  return {
    usedMemoryBytes,
    maxMemoryBytes,
    usedMemoryHuman,
    maxMemoryHuman,
    maxMemoryPolicy,
    utilizationRatio,
  };
}

/**
 * Production wrapper around node-redis implementing strict timeouts, bounded
 * reconnection with jitter, structured Pino logging, and graceful shutdown.
 */
export class RedisClientService implements IRedisClient {
  private readonly client: NodeRedisClient;
  private readonly config: RedisConfig;
  private readonly logger: AppLogger;
  private state: RedisConnectionState = 'idle';
  private shutdownPromise: Promise<void> | null = null;
  private connectPromise: Promise<void> | null = null;

  public constructor(config: RedisConfig, logger: AppLogger) {
    this.config = config;
    this.logger = logger.child({ component: 'redis-client' });

    const endpointLabel = config.url
      ? redactRedisUrl(config.url)
      : `redis://${config.host}:${config.port}/${config.database}`;

    const clientOptions = {
      ...(config.url
        ? { url: config.url, database: config.database }
        : {
            database: config.database,
            ...(config.password !== undefined ? { password: config.password } : {}),
          }),
      disableOfflineQueue: true,
      socket: {
        ...(config.url ? {} : { host: config.host, port: config.port }),
        connectTimeout: config.connectTimeoutMs,
        reconnectStrategy: (retries: number): number | Error => {
          if (this.state === 'closing' || this.state === 'closed') {
            return new Error('Redis client is shutting down');
          }
          if (retries >= config.maxReconnectRetries) {
            this.logger.error(
              { endpoint: endpointLabel, retries, maxRetries: config.maxReconnectRetries },
              'Redis max reconnect retries exceeded',
            );
            return new Error(`Redis reconnect limit exceeded after ${retries} attempts`);
          }
          const delay = calculateReconnectDelayMs(
            retries,
            config.reconnectBaseDelayMs,
            config.reconnectMaxDelayMs,
          );
          this.logger.warn(
            { endpoint: endpointLabel, retry: retries + 1, delayMs: delay },
            'Scheduling Redis reconnect',
          );
          return delay;
        },
      },
    };

    this.client = createClient(clientOptions);
    this.bindEvents(endpointLabel);
  }

  private bindEvents(endpointLabel: string): void {
    this.client.on('connect', () => {
      this.state = 'connecting';
      this.logger.info({ endpoint: endpointLabel }, 'Redis TCP connection established');
    });

    this.client.on('ready', () => {
      this.state = 'ready';
      this.logger.info({ endpoint: endpointLabel }, 'Redis client ready');
    });

    this.client.on('reconnecting', () => {
      if (this.state !== 'closing' && this.state !== 'closed') {
        this.state = 'reconnecting';
      }
      this.logger.warn({ endpoint: endpointLabel }, 'Redis client reconnecting');
    });

    this.client.on('end', () => {
      this.state = 'closed';
      this.logger.info({ endpoint: endpointLabel }, 'Redis connection closed');
    });

    this.client.on('error', (err: unknown) => {
      // Always register an error listener so node-redis never triggers unhandled EventEmitter errors.
      this.logger.error(
        { endpoint: endpointLabel, err: extractErrorMessage(err) },
        'Redis client error event',
      );
    });
  }

  public getState(): RedisConnectionState {
    return this.state;
  }

  public isReady(): boolean {
    return this.state === 'ready' && this.client.isReady;
  }

  public async connect(): Promise<void> {
    if (this.isReady()) {
      return;
    }
    if (this.state === 'closing' || this.state === 'closed') {
      throw new RedisConnectionError('Cannot connect a closed Redis client');
    }
    if (this.connectPromise !== null) {
      return this.connectPromise;
    }

    this.state = 'connecting';
    this.connectPromise = (async () => {
      try {
        await this.withTimeout(this.client.connect(), this.config.connectTimeoutMs, 'connect');
        this.state = 'ready';
      } catch (err: unknown) {
        this.state = 'closed';
        throw new RedisConnectionError(
          `Failed to connect to Redis: ${extractErrorMessage(err)}`,
          {
            host: this.config.host,
            port: this.config.port,
            database: this.config.database,
          },
          err,
        );
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  public async shutdown(): Promise<void> {
    if (this.state === 'closed' || this.state === 'idle') {
      this.state = 'closed';
      return;
    }
    if (this.shutdownPromise !== null) {
      return this.shutdownPromise;
    }

    this.state = 'closing';
    this.shutdownPromise = (async () => {
      try {
        if (this.client.isOpen) {
          await this.withTimeout(this.client.quit(), this.config.connectTimeoutMs, 'quit');
        }
      } catch (err: unknown) {
        this.logger.warn(
          { err: extractErrorMessage(err) },
          'Graceful Redis QUIT failed, forcing socket close',
        );
        try {
          if (this.client.isOpen) {
            this.client.destroy();
          }
        } catch (destroyErr: unknown) {
          this.logger.error(
            { err: extractErrorMessage(destroyErr) },
            'Redis destroy failed during shutdown',
          );
        }
      } finally {
        this.state = 'closed';
      }
    })();

    return this.shutdownPromise;
  }

  public async ping(): Promise<string> {
    return this.execute('ping', () => this.client.ping());
  }

  public async scriptLoad(script: string): Promise<string> {
    return this.execute('scriptLoad', () => this.client.scriptLoad(script));
  }

  public async evalSha(sha: string, options: RedisEvalOptions): Promise<unknown> {
    return this.execute(
      'evalSha',
      () =>
        this.client.evalSha(sha, {
          keys: [...options.keys],
          arguments: [...options.arguments],
        }),
      { sha },
    );
  }

  public async eval(script: string, options: RedisEvalOptions): Promise<unknown> {
    return this.execute('eval', () =>
      this.client.eval(script, {
        keys: [...options.keys],
        arguments: [...options.arguments],
      }),
    );
  }

  public async getMemoryInfo(): Promise<RedisInfoMemory> {
    const rawInfo = await this.execute('info:memory', () => this.client.info('memory'));
    return parseRedisMemoryInfo(rawInfo);
  }

  public async hGet(key: string, field: string): Promise<string | null> {
    return this.execute('hGet', () => this.client.hGet(key, field), { key, field });
  }

  public async hGetAll(key: string): Promise<Record<string, string>> {
    return this.execute('hGetAll', () => this.client.hGetAll(key), { key });
  }

  public async hLen(key: string): Promise<number> {
    return this.execute('hLen', () => this.client.hLen(key), { key });
  }

  public async zCard(key: string): Promise<number> {
    return this.execute('zCard', () => this.client.zCard(key), { key });
  }

  public async zScore(key: string, member: string): Promise<number | null> {
    return this.execute('zScore', () => this.client.zScore(key, member), { key, member });
  }

  public async zRange(key: string, start: number, stop: number): Promise<string[]> {
    return this.execute('zRange', () => this.client.zRange(key, start, stop), {
      key,
      start,
      stop,
    });
  }

  public async get(key: string): Promise<string | null> {
    return this.execute('get', () => this.client.get(key), { key });
  }

  public async pTtl(key: string): Promise<number> {
    return this.execute('pTtl', () => this.client.pTTL(key), { key });
  }

  private async execute<T>(
    operation: string,
    fn: () => Promise<T>,
    context?: Readonly<Record<string, unknown>>,
  ): Promise<T> {
    if (!this.client.isReady) {
      throw new RedisConnectionError(
        `Redis client is not ready (state: ${this.state}) for operation ${operation}`,
        { operation, state: this.state, ...(context ?? {}) },
      );
    }

    try {
      return await this.withTimeout(fn(), this.config.commandTimeoutMs, operation);
    } catch (err: unknown) {
      throw wrapRedisError(err, operation, context);
    }
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    operation: string,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new RedisOperationError(`Redis ${operation} timed out after ${timeoutMs}ms`, {
            operation,
            timeoutMs,
          }),
        );
      }, timeoutMs);
      timer.unref();
    });

    try {
      return await Promise.race([promise, timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}
