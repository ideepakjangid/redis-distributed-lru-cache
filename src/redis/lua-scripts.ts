import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RedisScriptError,
  extractErrorMessage,
  isNoScriptError,
  wrapRedisError,
} from '../errors/cache-errors.js';
import type { ILuaScriptRunner, IRedisClient, LuaScriptName } from '../interfaces/redis.js';
import type { AppLogger } from '../utils/logger.js';

const ALL_SCRIPTS: readonly LuaScriptName[] = [
  'get',
  'set',
  'delete',
  'exists',
  'clear',
  'cleanup_expired',
  'stats',
  'lock_acquire',
  'lock_release',
  'lock_extend',
];

const DEFAULT_LUA_DIR = join(dirname(fileURLToPath(import.meta.url)), 'lua');

/**
 * Loads Redis Lua scripts from separate `.lua` files, preloads their SHA1 digests,
 * and transparently reloads a script once if Redis replies with NOSCRIPT (e.g. after SCRIPT FLUSH).
 */
export class LuaScriptRunner implements ILuaScriptRunner {
  private readonly redis: IRedisClient;
  private readonly logger: AppLogger;
  private readonly luaDir: string;
  private readonly sources = new Map<LuaScriptName, string>();
  private readonly shas = new Map<LuaScriptName, string>();
  private readonly loadPromises = new Map<LuaScriptName, Promise<string>>();

  public constructor(redis: IRedisClient, logger: AppLogger, luaDir: string = DEFAULT_LUA_DIR) {
    this.redis = redis;
    this.logger = logger.child({ component: 'lua-script-runner' });
    this.luaDir = luaDir;
  }

  public async preloadAll(): Promise<void> {
    await Promise.all(ALL_SCRIPTS.map((name) => this.ensureLoaded(name, true)));
    this.logger.info({ count: ALL_SCRIPTS.length }, 'Preloaded all Redis Lua scripts');
  }

  public async runRaw(
    name: LuaScriptName,
    keys: readonly string[],
    args: readonly string[],
  ): Promise<unknown> {
    const sha = await this.ensureLoaded(name, false);

    try {
      return await this.redis.evalSha(sha, { keys, arguments: args });
    } catch (err: unknown) {
      if (isNoScriptError(err)) {
        this.logger.warn(
          { script: name },
          'Lua script evicted from Redis cache (NOSCRIPT); reloading',
        );
        this.shas.delete(name);
        const reloadedSha = await this.ensureLoaded(name, true);
        try {
          return await this.redis.evalSha(reloadedSha, { keys, arguments: args });
        } catch (retryErr: unknown) {
          throw wrapRedisError(retryErr, `lua:${name}:retry`, { script: name });
        }
      }
      throw wrapRedisError(err, `lua:${name}`, { script: name });
    }
  }

  private async ensureLoaded(name: LuaScriptName, forceReload: boolean): Promise<string> {
    if (!forceReload) {
      const cached = this.shas.get(name);
      if (cached !== undefined) {
        return cached;
      }
    }

    const inFlight = this.loadPromises.get(name);
    if (inFlight !== undefined && !forceReload) {
      return inFlight;
    }

    const loadTask = (async (): Promise<string> => {
      const source = await this.readScriptSource(name);
      try {
        const sha = await this.redis.scriptLoad(source);
        this.shas.set(name, sha);
        return sha;
      } catch (err: unknown) {
        throw wrapRedisError(err, `scriptLoad:${name}`, { script: name });
      }
    })();

    this.loadPromises.set(name, loadTask);
    try {
      return await loadTask;
    } finally {
      if (this.loadPromises.get(name) === loadTask) {
        this.loadPromises.delete(name);
      }
    }
  }

  private async readScriptSource(name: LuaScriptName): Promise<string> {
    const cachedSource = this.sources.get(name);
    if (cachedSource !== undefined) {
      return cachedSource;
    }

    const filePath = join(this.luaDir, `${name}.lua`);
    try {
      const content = await readFile(filePath, 'utf8');
      this.sources.set(name, content);
      return content;
    } catch (err: unknown) {
      throw new RedisScriptError(
        `Failed to load Lua script file "${filePath}": ${extractErrorMessage(err)}`,
        { script: name, filePath },
        err,
      );
    }
  }
}

export function expectLuaArray(
  value: unknown,
  scriptName: LuaScriptName,
  minLength?: number,
): unknown[] {
  if (!Array.isArray(value)) {
    throw new RedisScriptError(`Expected array result from Lua script "${scriptName}"`, {
      script: scriptName,
      actualType: typeof value,
    });
  }
  if (minLength !== undefined && value.length < minLength) {
    throw new RedisScriptError(
      `Expected at least ${minLength} elements from Lua script "${scriptName}", got ${value.length}`,
      { script: scriptName, length: value.length, minLength },
    );
  }
  return value;
}

export function expectLuaInteger(value: unknown, scriptName: LuaScriptName, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  throw new RedisScriptError(`Expected integer for "${field}" from Lua script "${scriptName}"`, {
    script: scriptName,
    field,
    actualType: typeof value,
  });
}

export function expectLuaString(value: unknown, scriptName: LuaScriptName, field: string): string {
  if (typeof value === 'string') {
    return value;
  }
  throw new RedisScriptError(`Expected string for "${field}" from Lua script "${scriptName}"`, {
    script: scriptName,
    field,
    actualType: typeof value,
  });
}
