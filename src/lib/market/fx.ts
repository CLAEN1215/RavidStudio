/** Live CNY→USD rate from the free open.er-api.com feed (no key). Cached for 6 hours. */
let cache: { cnyPerUsd: number; at: number; source: string } | null = null;

export async function liveCnyPerUsd(): Promise<{ cnyPerUsd: number; source: string } | null> {
  if (cache && Date.now() - cache.at < 6 * 3600_000) return cache;
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const j = (await res.json()) as { rates?: Record<string, number>; time_last_update_utc?: string };
    const rate = j.rates?.CNY;
    if (!rate || rate < 3 || rate > 15) return null;
    cache = { cnyPerUsd: Math.round(rate * 1000) / 1000, at: Date.now(), source: `open.er-api.com (${j.time_last_update_utc || 'today'})` };
    return cache;
  } catch {
    return null;
  }
}
