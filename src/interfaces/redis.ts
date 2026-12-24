export type RedisConnectionState =
  'idle' | 'connecting' | 'ready' | 'reconnecting' | 'closing' | 'closed';

export interface RedisInfoMemory {
  readonly usedMemoryBytes: number;
  readonly maxMemoryBytes: number;
  readonly usedMemoryHuman: string;
  readonly maxMemoryHuman: string;
  readonly maxMemoryPolicy: string;
  readonly utilizationRatio: number | null;
}

export interface RedisEvalOptions {
  readonly keys: readonly string[];
  readonly arguments: readonly string[];
}

export type LuaScriptName =
  | 'get'
  | 'set'
  | 'delete'
  | 'exists'
  | 'clear'
  | 'cleanup_expired'
  | 'stats'
  | 'lock_acquire'
  | 'lock_release'
  | 'lock_extend';

/**
 * Abstraction over the Redis client driver (node-redis).
 * All cache, locking, and observability components depend on this interface
 * rather than importing node-redis directly.
 */
export interface IRedisClient {
  connect(): Promise<void>;
  shutdown(): Promise<void>;
  ping(): Promise<string>;
  getState(): RedisConnectionState;
  isReady(): boolean;
  scriptLoad(script: string): Promise<string>;
  evalSha(sha: string, options: RedisEvalOptions): Promise<unknown>;
  eval(script: string, options: RedisEvalOptions): Promise<unknown>;
  getMemoryInfo(): Promise<RedisInfoMemory>;
  hGet(key: string, field: string): Promise<string | null>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hLen(key: string): Promise<number>;
  zCard(key: string): Promise<number>;
  zScore(key: string, member: string): Promise<number | null>;
  zRange(key: string, start: number, stop: number): Promise<string[]>;
  get(key: string): Promise<string | null>;
  pTtl(key: string): Promise<number>;
}

/**
 * Abstraction for executing preloaded Redis Lua scripts with automatic NOSCRIPT reload.
 */
export interface ILuaScriptRunner {
  preloadAll(): Promise<void>;
  runRaw(name: LuaScriptName, keys: readonly string[], args: readonly string[]): Promise<unknown>;
}
