import { describe, expect, it, vi } from 'vitest';
import { LuaScriptRunner } from '../../src/redis/lua-scripts.js';
import type { IRedisClient, RedisInfoMemory } from '../../src/interfaces/redis.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { RedisScriptError } from '../../src/errors/cache-errors.js';

function createMockRedis(overrides: Partial<IRedisClient>): IRedisClient {
  const emptyMem: RedisInfoMemory = {
    usedMemoryBytes: 0,
    maxMemoryBytes: 0,
    usedMemoryHuman: '0B',
    maxMemoryHuman: '0B',
    maxMemoryPolicy: 'noeviction',
    utilizationRatio: null,
  };
  return {
    connect: async () => undefined,
    shutdown: async () => undefined,
    ping: async () => 'PONG',
    getState: () => 'ready',
    isReady: () => true,
    scriptLoad: async () => 'sha-default',
    evalSha: async () => null,
    eval: async () => null,
    getMemoryInfo: async () => emptyMem,
    hGet: async () => null,
    hGetAll: async () => ({}),
    hLen: async () => 0,
    zCard: async () => 0,
    zScore: async () => null,
    zRange: async () => [],
    get: async () => null,
    pTtl: async () => -2,
    ...overrides,
  };
}

describe('LuaScriptRunner', () => {
  it('preloads all .lua scripts from disk and caches their SHAs', async () => {
    const scriptLoad = vi.fn(async () => 'sha-123');
    const evalSha = vi.fn(async () => 1);
    const runner = new LuaScriptRunner(
      createMockRedis({ scriptLoad, evalSha }),
      createSilentLogger(),
    );

    await runner.preloadAll();
    expect(scriptLoad).toHaveBeenCalledTimes(10);

    const res = await runner.runRaw('exists', ['v', 'l', 't', 's'], ['k1']);
    expect(res).toBe(1);
    expect(scriptLoad).toHaveBeenCalledTimes(10); // reused cached SHA
    expect(evalSha).toHaveBeenCalledTimes(1);
  });

  it('reloads once transparently on NOSCRIPT error', async () => {
    let loadCount = 0;
    const scriptLoad = vi.fn(async () => {
      loadCount += 1;
      return `sha-${loadCount}`;
    });
    const evalSha = vi
      .fn()
      .mockRejectedValueOnce(new Error('NOSCRIPT No matching script. Please use EVAL.'))
      .mockResolvedValueOnce(1);

    const runner = new LuaScriptRunner(
      createMockRedis({ scriptLoad, evalSha }),
      createSilentLogger(),
    );

    const res = await runner.runRaw('delete', ['v', 'l', 't', 's'], ['k1']);
    expect(res).toBe(1);
    expect(scriptLoad).toHaveBeenCalledTimes(2);
    expect(evalSha).toHaveBeenCalledTimes(2);
    expect(evalSha).toHaveBeenNthCalledWith(1, 'sha-1', expect.anything());
    expect(evalSha).toHaveBeenNthCalledWith(2, 'sha-2', expect.anything());
  });

  it('throws RedisScriptError when a Lua file is missing', async () => {
    const runner = new LuaScriptRunner(
      createMockRedis({}),
      createSilentLogger(),
      '/nonexistent/lua/dir',
    );
    await expect(runner.runRaw('get', [], [])).rejects.toThrow(RedisScriptError);
  });
});
