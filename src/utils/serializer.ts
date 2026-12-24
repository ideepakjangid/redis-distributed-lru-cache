import { SerializationError, extractErrorMessage } from '../errors/cache-errors.js';
import type { CacheEnvelope, ISerializer } from '../interfaces/cache.js';

function isCacheEnvelope(value: unknown): value is CacheEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    'v' in record &&
    typeof record.createdAtMs === 'number' &&
    Number.isFinite(record.createdAtMs) &&
    typeof record.fencingToken === 'number' &&
    Number.isFinite(record.fencingToken)
  );
}

/**
 * JSON serializer wrapping cached values in a versioned envelope containing
 * creation timestamp and fencing token metadata.
 */
export class JsonSerializer implements ISerializer {
  public serialize<T>(value: T, fencingToken = 0): string {
    if (value === undefined) {
      throw new SerializationError('Cannot serialize undefined cache value');
    }

    const envelope: CacheEnvelope<T> = {
      v: value,
      createdAtMs: Date.now(),
      fencingToken,
    };

    try {
      return JSON.stringify(envelope);
    } catch (err: unknown) {
      throw new SerializationError(
        `Failed to serialize cache value: ${extractErrorMessage(err)}`,
        undefined,
        err,
      );
    }
  }

  public deserialize<T>(raw: string): CacheEnvelope<T> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err: unknown) {
      throw new SerializationError(
        `Failed to parse cached JSON payload: ${extractErrorMessage(err)}`,
        { payloadLength: raw.length },
        err,
      );
    }

    if (!isCacheEnvelope(parsed)) {
      throw new SerializationError('Cached payload does not match expected envelope shape', {
        payloadLength: raw.length,
      });
    }

    return parsed as CacheEnvelope<T>;
  }
}
