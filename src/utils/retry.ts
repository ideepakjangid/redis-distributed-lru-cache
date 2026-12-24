/**
 * Computes bounded exponential backoff with equal jitter:
 * returns a delay in [exponential/2, exponential], capped at maxDelayMs.
 * This prevents synchronized retry storms (thundering herd) across instances.
 */
export function computeJitteredBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number = Math.random,
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  const half = exponential / 2;
  return Math.max(1, Math.floor(half + randomFn() * half));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * Runs an async operation with a bounded timeout and ensures the timer is cleared
 * so no dangling timers or unhandled rejections remain.
 */
export async function runWithTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  onTimeoutError: () => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(onTimeoutError());
    }, timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([operation(), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
