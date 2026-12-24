import { afterEach, describe, expect, it } from 'vitest';
import type { CacheRuntime } from '../../src/container.js';
import { sleep } from '../../src/utils/retry.js';
import { cleanupAndShutdown, createTestRuntime, uniqueNamespace } from './helpers.js';

describe('Redis distributed lock ownership, expiry, and fencing tokens', () => {
  const runtimes: CacheRuntime[] = [];

  afterEach(async () => {
    await cleanupAndShutdown(runtimes.splice(0));
  });

  it('enforces mutual exclusion, unique tokens, and owner-verified release/extend', async () => {
    const ns = uniqueNamespace('lock_own');
    const nodeA = await createTestRuntime({ namespace: ns, instanceId: 'node-a', lockTtlMs: 2000 });
    const nodeB = await createTestRuntime({ namespace: ns, instanceId: 'node-b', lockTtlMs: 2000 });
    runtimes.push(nodeA, nodeB);

    const lockA = await nodeA.lockManager.tryAcquire('resource:1', 2000);
    expect(lockA).not.toBeNull();
    expect(lockA!.token.startsWith('node-a:')).toBe(true);
    expect(lockA!.fencingToken).toBe(1);

    // Node B cannot acquire while Node A holds the lock.
    expect(await nodeB.lockManager.tryAcquire('resource:1', 2000)).toBeNull();

    // Node B cannot release or extend Node A's lock with a spoofed token.
    expect(await nodeB.lockManager.releaseByToken('resource:1', 'node-b:fake-token')).toBe(false);
    expect(await nodeB.lockManager.extendByToken('resource:1', 'node-b:fake-token', 5000)).toBe(
      false,
    );

    // Node A can extend and release its own lock safely.
    expect(await lockA!.extend(3000)).toBe(true);
    expect(await lockA!.release()).toBe(true);

    // Node B can now acquire with strictly higher fencing token.
    const lockB = await nodeB.lockManager.tryAcquire('resource:1', 2000);
    expect(lockB).not.toBeNull();
    expect(lockB!.fencingToken).toBe(2);
    expect(lockB!.token).not.toBe(lockA!.token);
    expect(await lockB!.release()).toBe(true);
  });

  it('handles lock expiry safely and rejects stale fencing token writes in Redis Lua', async () => {
    const ns = uniqueNamespace('lock_exp');
    const staleOwner = await createTestRuntime({
      namespace: ns,
      instanceId: 'stale-node',
      lockTtlMs: 120,
    });
    const newOwner = await createTestRuntime({
      namespace: ns,
      instanceId: 'fresh-node',
      lockTtlMs: 2000,
    });
    runtimes.push(staleOwner, newOwner);

    // Owner 1 acquires lock with short TTL (fencingToken = 1).
    const lock1 = await staleOwner.lockManager.tryAcquire('item:hot', 120);
    expect(lock1).not.toBeNull();
    expect(lock1!.fencingToken).toBe(1);

    // Simulate Owner 1 pausing past lock TTL.
    await sleep(170);

    // Owner 2 acquires the expired lock (fencingToken = 2).
    const lock2 = await newOwner.lockManager.tryAcquire('item:hot', 2000);
    expect(lock2).not.toBeNull();
    expect(lock2!.fencingToken).toBe(2);

    // Stale Owner 1 tries to extend or release -> MUST return false without touching Owner 2's lock.
    expect(await lock1!.extend(2000)).toBe(false);
    expect(lock1!.isLost()).toBe(true);
    expect(await lock1!.release()).toBe(false);

    // Owner 2's lock is still intact!
    expect(await staleOwner.lockManager.tryAcquire('item:hot', 2000)).toBeNull();

    // Stale Owner 1 tries to write using fencingToken = 1 -> REJECTED atomically by set.lua!
    // Even BEFORE Owner 2 writes!
    const staleWrite = await staleOwner.cache.set(
      'item:hot',
      { source: 'stale-owner' },
      { fencingToken: lock1!.fencingToken },
    );
    expect(staleWrite.status).toBe('STALE_FENCING_TOKEN');
    expect(staleWrite.currentFencingToken).toBe(2);

    // Owner 2 writes with fencingToken = 2 -> ACCEPTED!
    const freshWrite = await newOwner.cache.set(
      'item:hot',
      { source: 'fresh-owner' },
      { fencingToken: lock2!.fencingToken },
    );
    expect(freshWrite.status).toBe('OK');
    expect(await staleOwner.cache.get<{ source: string }>('item:hot')).toEqual({
      source: 'fresh-owner',
    });

    // Stale Owner 1 tries again after Owner 2 wrote -> still REJECTED!
    const staleWrite2 = await staleOwner.cache.set(
      'item:hot',
      { source: 'late-overwrite' },
      { fencingToken: lock1!.fencingToken },
    );
    expect(staleWrite2.status).toBe('STALE_FENCING_TOKEN');
    expect(await newOwner.cache.get<{ source: string }>('item:hot')).toEqual({
      source: 'fresh-owner',
    });

    const stats = await newOwner.cache.getStats();
    expect(stats.shared.fencingRejections).toBe(2);

    expect(await lock2!.release()).toBe(true);
  });
});
