/**
 * Etsy Open API v3 (free). Auth: x-api-key = "<keystring>:<shared_secret>".
 * Gives: how many active listings compete for a search, their real prices, the tags they use,
 * and — via each competitor's shop — total units sold (the only real sales signal Etsy exposes).
 */
import { priceStats, trimOutliers, type PriceStats } from './stats';

const BASE = 'https://openapi.etsy.com/v3/application';

export interface EtsyCompetitor {
  listingId: number;
  title: string;
  url: string;
  priceUsd: number;
  favorites: number;
  shopName?: string;
  shopUnitsSold?: number;
  shopRating?: number;
  shopReviews?: number;
  ageDays: number;
}

export interface EtsyMarket {
  query: string;
  totalListings: number;
  price: PriceStats | null;
  topTags: Array<{ tag: string; count: number }>;
  competitors: EtsyCompetitor[];
  avgFavorites: number;
}

export function resolveEtsyKey(override?: string | null): string | null {
  const k = (override || '').trim() || process.env.ETSY_API_KEY || '';
  return k ? k : null;
}

export class EtsyError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

async function etsyGet<T>(path: string, key: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new EtsyError(
        key.includes(':')
          ? 'Etsy rejected the API key. Check the keystring and shared secret in your Etsy developer app (it must be approved/active).'
          : 'Etsy key must be "KEYSTRING:SHARED_SECRET" (both values from your Etsy developer app, joined by a colon).',
        res.status
      );
    }
    if (res.status === 429) throw new EtsyError('Etsy rate limit reached. Try again in a minute.', 429);
    throw new EtsyError(`Etsy API error ${res.status}: ${body.slice(0, 160)}`, res.status);
  }
  return res.json() as Promise<T>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function usd(listing: any): number {
  const p = listing.price?.currency_code === 'USD' ? listing.price : listing.converted_price?.currency_code === 'USD' ? listing.converted_price : null;
  if (!p || !p.divisor) return NaN;
  return p.amount / p.divisor;
}

export async function etsyMarket(query: string, key: string, opts: { shopLookups?: number } = {}): Promise<EtsyMarket> {
  const q = new URLSearchParams({ keywords: query, limit: '100', sort_on: 'score' });
  const data = await etsyGet<{ count: number; results: any[] }>(`/listings/active?${q}`, key);
  const results = data.results || [];

  const prices = trimOutliers(results.map(usd));
  const tagCounts = new Map<string, number>();
  for (const r of results) {
    for (const t of (r.tags || []) as string[]) {
      const tag = t.toLowerCase().trim();
      if (tag) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([tag, count]) => ({ tag, count }));

  const now = Date.now() / 1000;
  const top = results.slice(0, 12);
  const competitors: EtsyCompetitor[] = top.map((r) => ({
    listingId: r.listing_id,
    title: r.title,
    url: r.url,
    priceUsd: Math.round(usd(r) * 100) / 100,
    favorites: r.num_favorers || 0,
    ageDays: Math.round((now - (r.original_creation_timestamp || r.creation_timestamp || now)) / 86400),
    shopUnitsSold: undefined,
  }));

  // Shop-level units sold for the top competitors (one call per shop; Etsy allows ~10 req/s)
  const shopIds = [...new Set(top.map((r) => r.shop_id))].slice(0, opts.shopLookups ?? 8);
  const shops = await Promise.allSettled(shopIds.map((id) => etsyGet<any>(`/shops/${id}`, key)));
  const shopById = new Map<number, any>();
  shops.forEach((s, i) => s.status === 'fulfilled' && shopById.set(shopIds[i], s.value));
  top.forEach((r, i) => {
    const s = shopById.get(r.shop_id);
    if (!s) return;
    competitors[i].shopName = s.shop_name;
    competitors[i].shopUnitsSold = s.transaction_sold_count;
    competitors[i].shopRating = s.review_average ?? undefined;
    competitors[i].shopReviews = s.review_count ?? undefined;
  });

  const favs = results.map((r) => r.num_favorers || 0);
  return {
    query,
    totalListings: data.count || 0,
    price: priceStats(prices),
    topTags,
    competitors,
    avgFavorites: favs.length ? Math.round(favs.reduce((a, b) => a + b, 0) / favs.length) : 0,
  };
}

/** Cheap count + median for a variant-specific search (e.g. "pink matcha set"). */
export async function etsyQuickCheck(query: string, key: string): Promise<{ query: string; totalListings: number; medianUsd: number | null }> {
  const q = new URLSearchParams({ keywords: query, limit: '50', sort_on: 'score' });
  const data = await etsyGet<{ count: number; results: any[] }>(`/listings/active?${q}`, key);
  const s = priceStats(trimOutliers((data.results || []).map(usd)));
  return { query, totalListings: data.count || 0, medianUsd: s?.median ?? null };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export async function pingEtsy(key: string): Promise<number> {
  const data = await etsyGet<{ count: number }>(`/listings/active?keywords=matcha&limit=1`, key);
  return data.count;
}
