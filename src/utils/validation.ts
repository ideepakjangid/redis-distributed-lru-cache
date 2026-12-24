import { ValidationError } from '../errors/cache-errors.js';

const MAX_KEY_LENGTH = 512;

export function assertValidCacheKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0) {
    throw new ValidationError('Cache key must be a non-empty string');
  }
  if (key.length > MAX_KEY_LENGTH) {
    throw new ValidationError(`Cache key length exceeds maximum of ${MAX_KEY_LENGTH} characters`, {
      length: key.length,
      maxLength: MAX_KEY_LENGTH,
    });
  }
  if (key.trim().length === 0) {
    throw new ValidationError('Cache key must not be whitespace-only');
  }
}

export function normalizeTtlMs(ttlMs: number | undefined, defaultTtlMs: number): number {
  const effective = ttlMs ?? defaultTtlMs;
  if (!Number.isFinite(effective) || !Number.isInteger(effective) || effective < 0) {
    throw new ValidationError('TTL must be a non-negative integer in milliseconds', {
      ttlMs: effective,
    });
  }
  return effective;
}

export function assertPositiveInteger(value: number, fieldName: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new ValidationError(`${fieldName} must be a positive integer`, {
      fieldName,
      value,
    });
  }
}
