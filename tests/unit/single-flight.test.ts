import { describe, expect, it, vi } from 'vitest';
import { SingleFlight } from '../../src/cache/single-flight.js';
import { MetricsCollector } from '../../src/metrics/metrics.js';

describe('SingleFlight (process-local deduplication, no L1 cache)', () => {
  it('coalesces concurrent executions for the same key and clears state after completion', async () => {
    const metrics = new MetricsCollector();
    const sf = new SingleFlight(metrics);
    const loader = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { value: 'computed' };
    });

    const results = await Promise.all(Array.from({ length: 20 }, () => sf.do('hot', loader)));

    expect(loader).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(20);
    for (const item of results) {
      expect(item).toEqual({ value: 'computed' });
    }
    expect(sf.getCoalescedCount()).toBe(19);
    expect(sf.getInFlightCount()).toBe(0);

    // Subsequent call executes fresh because SingleFlight NEVER caches resolved values.
    await sf.do('hot', loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(sf.getInFlightCount()).toBe(0);
  });

  it('propagates errors to waiting callers and removes failed flight entry immediately', async () => {
    const sf = new SingleFlight();
    let calls = 0;
    const flakyLoader = async (): Promise<string> => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (calls === 1) {
        throw new Error('upstream boom');
      }
      return 'recovered';
    };

    const settled = await Promise.allSettled([
      sf.do('flaky', flakyLoader),
      sf.do('flaky', flakyLoader),
    ]);

    expect(calls).toBe(1);
    expect(settled[0].status).toBe('rejected');
    expect(settled[1].status).toBe('rejected');
    expect(sf.getInFlightCount()).toBe(0);

    const retryResult = await sf.do('flaky', flakyLoader);
    expect(retryResult).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('executes distinct keys independently in parallel', async () => {
    const sf = new SingleFlight();
    const loaderA = vi.fn(async () => 'A');
    const loaderB = vi.fn(async () => 'B');

    const [a, b] = await Promise.all([sf.do('keyA', loaderA), sf.do('keyB', loaderB)]);
    expect(a).toBe('A');
    expect(b).toBe('B');
    expect(loaderA).toHaveBeenCalledTimes(1);
    expect(loaderB).toHaveBeenCalledTimes(1);
  });
});
