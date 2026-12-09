/**
 * eBay Browse API (free, 5,000 searches/day). Needs a developer app's Client ID + Client Secret;
 * uses an application token (client-credentials grant) — no seller account required.
 * Gives an independent US price check for the same product outside Etsy.
 */
import { priceStats, trimOutliers, type PriceStats } from './stats';

export interface EbayMarket {
  query: string;
  totalListings: number;
  price: PriceStats | null;
  samples: Array<{ title: string; priceUsd: number; url: string }>;
}

export function resolveEbayCreds(id?: string | null, secret?: string | null): { id: string; secret: string } | null {
  const i = (id || '').trim() || process.env.EBAY_CLIENT_ID || '';
  const s = (secret || '').trim() || process.env.EBAY_CLIENT_SECRET || '';
  return i && s ? { id: i, secret: s } : null;
}

let cached: { key: string; token: string; expires: number } | null = null;

async function appToken(id: string, secret: string): Promise<string> {
  const cacheKey = `${id}:${secret.length}`;
  if (cached && cached.key === cacheKey && cached.expires > Date.now() + 60_000) return cached.token;
  const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=' + encodeURIComponent('https://api.ebay.com/oauth/api_scope'),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(
      res.status === 401
        ? 'eBay rejected the Client ID / Client Secret. Use the PRODUCTION keyset from developer.ebay.com → Application Keys.'
        : `eBay token error ${res.status}`
    );
  }
  const j = (await res.json()) as { access_token: string; expires_in: number };
  cached = { key: cacheKey, token: j.access_token, expires: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function ebayMarket(query: string, id: string, secret: string): Promise<EbayMarket> {
  const token = await appToken(id, secret);
  const q = new URLSearchParams({ q: query, limit: '100', filter: 'buyingOptions:{FIXED_PRICE},conditions:{NEW}' });
  const res = await fetch(`https://api.ebay.com/buy/browse/v1/item_summary/search?${q}`, {
    headers: { Authorization: `Bearer ${token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`eBay search error ${res.status}`);
  const j = (await res.json()) as { total?: number; itemSummaries?: any[] };
  const items = (j.itemSummaries || []).filter((i) => i.price?.currency === 'USD');
  const prices = trimOutliers(items.map((i) => Number(i.price.value)));
  return {
    query,
    totalListings: j.total || 0,
    price: priceStats(prices),
    samples: items.slice(0, 5).map((i) => ({ title: i.title, priceUsd: Number(i.price.value), url: i.itemWebUrl })),
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export async function pingEbay(id: string, secret: string): Promise<void> {
  await appToken(id, secret);
}
