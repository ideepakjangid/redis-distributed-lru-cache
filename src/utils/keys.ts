/**
 * Generates namespaced Redis keys using hash tags `{namespace}` so all keys
 * touched by multi-key Lua scripts reside in the same Redis Cluster hash slot.
 */
export class RedisKeyBuilder {
  public readonly namespace: string;
  public readonly hashTag: string;
  public readonly valuesKey: string;
  public readonly lruKey: string;
  public readonly ttlKey: string;
  public readonly metaKey: string;
  public readonly statsKey: string;
  public readonly fencingKey: string;

  public constructor(namespace: string) {
    this.namespace = namespace;
    this.hashTag = `{${namespace}}`;
    this.valuesKey = `${this.hashTag}:values`;
    this.lruKey = `${this.hashTag}:lru`;
    this.ttlKey = `${this.hashTag}:ttl`;
    this.metaKey = `${this.hashTag}:meta`;
    this.statsKey = `${this.hashTag}:stats`;
    this.fencingKey = `${this.hashTag}:fencing`;
  }

  public lockKey(cacheKey: string): string {
    return `${this.hashTag}:lock:${cacheKey}`;
  }
}
