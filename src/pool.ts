/** Run async tasks with a max concurrency. Results come back in input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Retry with exponential backoff + jitter. */
export async function withRetry<R>(
  fn: (attempt: number) => Promise<R>,
  opts: { attempts: number; baseMs?: number; onRetry?: (err: unknown, attempt: number) => void },
): Promise<R> {
  const base = opts.baseMs ?? 1000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt === opts.attempts) break;
      opts.onRetry?.(err, attempt);
      const delay = base * Math.pow(2, attempt - 1) + Math.random() * 500;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}
