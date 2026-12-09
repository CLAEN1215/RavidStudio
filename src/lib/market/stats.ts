export interface PriceStats {
  count: number;
  min: number;
  p25: number;
  median: number;
  p75: number;
  max: number;
}

export function priceStats(prices: number[]): PriceStats | null {
  const xs = prices.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const q = (p: number) => {
    const pos = (xs.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return Math.round((xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)) * 100) / 100;
  };
  return { count: xs.length, min: xs[0], p25: q(0.25), median: q(0.5), p75: q(0.75), max: xs[xs.length - 1] };
}

/** Drop extreme outliers (accessories, bulk lots) before computing a market price band. */
export function trimOutliers(prices: number[]): number[] {
  const s = priceStats(prices);
  if (!s || s.count < 8) return prices;
  const iqr = s.p75 - s.p25;
  return prices.filter((p) => p >= s.p25 - 1.5 * iqr && p <= s.p75 + 1.5 * iqr);
}
