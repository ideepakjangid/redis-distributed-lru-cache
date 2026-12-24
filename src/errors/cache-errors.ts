/**
 * Typed application error hierarchy for the Shared Distributed LRU Cache.
 * Ensures callers, HTTP middleware, and observability layers receive structured,
 * actionable errors rather than raw Redis or driver exceptions.
 */

export type CacheErrorCode =
  | 'CONFIGURATION_ERROR'
  | 'VALIDATION_ERROR'
  | 'SERIALIZATION_ERROR'
  | 'REDIS_CONNECTION_ERROR'
  | 'REDIS_OPERATION_ERROR'
  | 'REDIS_SCRIPT_ERROR'
  | 'LOCK_ACQUISITION_ERROR'
  | 'LOCK_OWNERSHIP_ERROR'
  | 'LOADER_TIMEOUT_ERROR'
  | 'LOADER_EXECUTION_ERROR';

export interface CacheErrorOptions {
  readonly code: CacheErrorCode;
  readonly statusCode: number;
  readonly retryable: boolean;
  readonly cause?: unknown;
  readonly context?: Readonly<Record<string, unknown>>;
}

export class CacheError extends Error {
  public readonly code: CacheErrorCode;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly context: Readonly<Record<string, unknown>>;

  public constructor(message: string, options: CacheErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = options.code;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
    this.context = options.context ?? {};
    Error.captureStackTrace(this, new.target);
  }

  public toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      statusCode: this.statusCode,
      retryable: this.retryable,
      context: this.context,
    };
  }
}

export class ConfigurationError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'CONFIGURATION_ERROR',
      statusCode: 500,
      retryable: false,
      context,
      cause,
    });
  }
}

export class ValidationError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      retryable: false,
      context,
      cause,
    });
  }
}

export class SerializationError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'SERIALIZATION_ERROR',
      statusCode: 500,
      retryable: false,
      context,
      cause,
    });
  }
}

export class RedisConnectionError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'REDIS_CONNECTION_ERROR',
      statusCode: 503,
      retryable: true,
      context,
      cause,
    });
  }
}

export class RedisOperationError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'REDIS_OPERATION_ERROR',
      statusCode: 503,
      retryable: true,
      context,
      cause,
    });
  }
}

export class RedisScriptError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'REDIS_SCRIPT_ERROR',
      statusCode: 500,
      retryable: false,
      context,
      cause,
    });
  }
}

export class LockAcquisitionError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'LOCK_ACQUISITION_ERROR',
      statusCode: 423,
      retryable: true,
      context,
      cause,
    });
  }
}

export class LockOwnershipError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'LOCK_OWNERSHIP_ERROR',
      statusCode: 409,
      retryable: true,
      context,
      cause,
    });
  }
}

export class LoaderTimeoutError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'LOADER_TIMEOUT_ERROR',
      statusCode: 504,
      retryable: true,
      context,
      cause,
    });
  }
}

export class LoaderExecutionError extends CacheError {
  public constructor(
    message: string,
    context?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(message, {
      code: 'LOADER_EXECUTION_ERROR',
      statusCode: 502,
      retryable: true,
      context,
      cause,
    });
  }
}

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === 'string') {
    return err;
  }
  return 'Unknown error';
}

export function isNoScriptError(err: unknown): boolean {
  const message = extractErrorMessage(err);
  return message.includes('NOSCRIPT');
}

export function isConnectionFailure(err: unknown): boolean {
  const message = extractErrorMessage(err).toLowerCase();
  return (
    message.includes('econnrefused') ||
    message.includes('econnreset') ||
    message.includes('connection closed') ||
    message.includes('client is closed') ||
    message.includes('socket closed') ||
    message.includes('reconnect') ||
    message.includes('etimedout') ||
    message.includes('connection is not ready')
  );
}

/**
 * Normalizes an unknown error thrown by node-redis into a typed CacheError.
 */
export function wrapRedisError(
  err: unknown,
  operation: string,
  context?: Readonly<Record<string, unknown>>,
): CacheError {
  if (err instanceof CacheError) {
    return err;
  }
  const message = extractErrorMessage(err);
  const fullContext: Record<string, unknown> = {
    operation,
    ...(context ?? {}),
  };

  if (isConnectionFailure(err)) {
    return new RedisConnectionError(
      `Redis connection error during ${operation}: ${message}`,
      fullContext,
      err,
    );
  }

  return new RedisOperationError(
    `Redis operation failed during ${operation}: ${message}`,
    fullContext,
    err,
  );
}
