import type { IMetricsCollector, ISingleFlight } from '../interfaces/cache.js';

/**
 * Process-local SingleFlight deduplicator.
 *
 * IMPORTANT: This is NOT an L1 cache. It only holds references to currently
 * executing in-flight Promises so concurrent requests for the same key within
 * the same Node.js process share a single execution. Entries are deleted
 * synchronously in `finally` the moment the Promise settles.
 */
export class SingleFlight implements ISingleFlight {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private coalescedCount = 0;
  private readonly metrics?: IMetricsCollector;

  public constructor(metrics?: IMetricsCollector) {
    this.metrics = metrics;
  }

  public async do<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) {
      this.coalescedCount += 1;
      this.metrics?.incrementSingleFlightCoalesced();
      return (await existing) as T;
    }

    const execution = Promise.resolve().then(fn);
    this.inFlight.set(key, execution);

    try {
      return await execution;
    } finally {
      // Remove immediately upon settlement so no value is ever retained in process memory.
      if (this.inFlight.get(key) === execution) {
        this.inFlight.delete(key);
      }
    }
  }

  public getInFlightCount(): number {
    return this.inFlight.size;
  }

  public getCoalescedCount(): number {
    return this.coalescedCount;
  }
}
