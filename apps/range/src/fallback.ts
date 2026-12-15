type Fetch = typeof fetch;

const busy = (status: number) => status === 408 || status === 429 || status >= 500;

/**
 * Wraps fetch so a request to a primary NEAR RPC moves on to its backups when the primary rate
 * limits, errors on the server side or can't be reached. Contract errors come back as 200s and
 * are never retried elsewhere. A primary that failed is skipped for `restMs`, so a rate-limited
 * endpoint isn't hit again on every call. Only string bodies are resent.
 */
export function withRpcFallback(
  base: Fetch,
  routes: Record<string, string[]>,
  restMs = 60_000,
  now: () => number = Date.now,
): Fetch {
  const restingUntil = new Map<string, number>();
  return (async (input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    const backups = url === undefined ? undefined : routes[url];
    if (!backups?.length || (init?.body !== undefined && typeof init.body !== "string")) {
      return base(input, init);
    }
    const all = [url as string, ...backups];
    const ready = all.filter((u) => (restingUntil.get(u) ?? 0) <= now());
    const order = ready.length ? ready : all;
    let last: Response | undefined;
    let error: unknown;
    for (const u of order) {
      try {
        const res = await base(u, init);
        if (!busy(res.status)) return res;
        last = res;
      } catch (e) {
        error = e;
      }
      restingUntil.set(u, now() + restMs);
    }
    if (last) return last;
    throw error;
  }) as Fetch;
}
