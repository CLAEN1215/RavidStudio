/**
 * 1688 listing fetcher that works on serverless (no Chrome).
 *
 * The desktop page (detail.1688.com) returns an anti-bot "punish" wall to servers, but the
 * mobile page (m.1688.com/offer/<id>.html) server-renders `window.__INIT_DATA` with the
 * title, price range, images, variant names + variant photos, attributes and sales count.
 * Per-variant prices are NOT in that payload (1688 loads them separately), so callers must
 * treat variant prices as estimates unless the user confirms them.
 */
import { extractOfferId } from '@/lib/utils';

export interface Sourced1688Variant {
  name: string;
  imageUrl?: string;
}

export interface Sourced1688Listing {
  offerId: string;
  sourceUrl: string;
  title: string;
  priceMinCny: number | null;
  priceMaxCny: number | null;
  priceTiers: Array<{ minQty: number; priceCny: number }>;
  images: string[];
  variants: Sourced1688Variant[];
  attributes: Record<string, string>;
  weightRangeKg: { min: number; max: number } | null;
  soldCount: number | null;
}

export class SourcingError extends Error {
  constructor(message: string, public code: 'BLOCKED' | 'NOT_FOUND' | 'BAD_URL' | 'NETWORK') {
    super(message);
  }
}

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** Extract a JSON object assigned as `name = {...}` from HTML using a string-aware brace scanner. */
export function extractAssignedJson(html: string, name: string): unknown | null {
  const at = html.indexOf(name);
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function findKey(obj: any, key: string, depth = 0): any {
  if (!obj || typeof obj !== 'object' || depth > 8) return undefined;
  if (key in obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  for (const v of Object.values(obj)) {
    const found = findKey(v, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function isAlicdn(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'alicdn.com' || u.hostname.endsWith('.alicdn.com'));
  } catch {
    return false;
  }
}

export function parse1688MobileHtml(html: string, offerId: string, sourceUrl: string): Sourced1688Listing {
  if (/punish|rgv587_flag|login\.1688\.com\/member/i.test(html.slice(0, 5000)) && !html.includes('__INIT_DATA')) {
    throw new SourcingError('1688 showed a verification (CAPTCHA) page to the server.', 'BLOCKED');
  }
  const init: any = extractAssignedJson(html, 'window.__INIT_DATA');
  if (!init) throw new SourcingError('Could not find product data on the 1688 page.', 'BLOCKED');

  const offerInfo = findKey(init, 'offerInfoModel') || {};
  const title: string = offerInfo.title || findKey(init, 'offerTitle') || `1688 offer ${offerId}`;

  // Price range "5.50-52.00" and quantity tiers
  const rangeStr: string = String(offerInfo.price || findKey(init, 'price') || '');
  const nums = rangeStr.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const tiersRaw: any[] = findKey(init, 'skuRangePrices') || findKey(init, 'currentPrices') || [];
  const priceTiers = tiersRaw
    .map((t) => ({ minQty: Number(t.beginAmount) || 1, priceCny: Number(t.price) }))
    .filter((t) => Number.isFinite(t.priceCny) && t.priceCny > 0);
  const allPrices = [...nums, ...priceTiers.map((t) => t.priceCny)].filter((n) => n > 0);

  // Images
  const offerImages: any[] = findKey(init, 'offerImages') || [];
  const images = [...new Set(offerImages.map((i) => i?.imgUrl).filter((u: unknown): u is string => typeof u === 'string' && isAlicdn(u)))];

  // Attributes (材质, 规格, 产地…)
  const propsList: any[] = findKey(init, 'propsList') || [];
  const attributes: Record<string, string> = {};
  for (const p of propsList) if (p?.name && p?.value) attributes[String(p.name)] = String(p.value);

  // Variants: full spec list from 规格 + per-variant photos from skuImages
  const skuImages: any[] = findKey(init, 'skuImages') || [];
  const imageByName = new Map<string, string>();
  for (const s of skuImages) if (s?.name && isAlicdn(String(s.imgUrl))) imageByName.set(String(s.name), String(s.imgUrl));

  const specNames = (attributes['规格'] || attributes['颜色'] || '')
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const names = [...new Set([...specNames, ...imageByName.keys()])];
  const variants: Sourced1688Variant[] = names.map((name) => {
    // Variants like "樱花蓝6件套" often share the photo of "樱花蓝7件套": fall back to best partial match
    let imageUrl = imageByName.get(name);
    if (!imageUrl) {
      let best = 0;
      for (const [n, url] of imageByName) {
        let common = 0;
        while (common < n.length && common < name.length && n[common] === name[common]) common++;
        if (common > best) {
          best = common;
          imageUrl = url;
        }
      }
      if (best < 4) imageUrl = undefined;
    }
    return { name, imageUrl };
  });

  const weights = Object.values(findKey(init, 'skuWeight') || {}).map(Number).filter((n) => n > 0);
  const soldRaw = findKey(init, 'saledCount');

  return {
    offerId,
    sourceUrl,
    title,
    priceMinCny: allPrices.length ? Math.min(...allPrices) : null,
    priceMaxCny: allPrices.length ? Math.max(...allPrices) : null,
    priceTiers,
    images: images.slice(0, 12),
    variants,
    attributes,
    weightRangeKg: weights.length ? { min: Math.min(...weights), max: Math.max(...weights) } : null,
    soldCount: soldRaw !== undefined && Number.isFinite(Number(soldRaw)) ? Number(soldRaw) : null,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export async function fetch1688Listing(url: string): Promise<Sourced1688Listing> {
  const offerId = extractOfferId(url);
  if (!offerId) {
    throw new SourcingError('That link has no 1688 offer number. Use a link like https://detail.1688.com/offer/123456789.html', 'BAD_URL');
  }
  const mobileUrl = `https://m.1688.com/offer/${offerId}.html`;

  let html: string;
  try {
    const res = await fetch(mobileUrl, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404) throw new SourcingError('1688 says this offer does not exist (404).', 'NOT_FOUND');
    html = await res.text();
  } catch (err) {
    if (err instanceof SourcingError) throw err;
    throw new SourcingError(`Could not reach 1688: ${err instanceof Error ? err.message : err}`, 'NETWORK');
  }
  return parse1688MobileHtml(html, offerId, url);
}

/** Download a supplier image (alicdn only) for vision analysis / studio processing. */
export async function fetchSupplierImage(url: string, maxBytes = 15 * 1024 * 1024): Promise<Buffer> {
  if (!isAlicdn(url)) throw new Error('Only 1688 (alicdn.com) images can be fetched.');
  const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://m.1688.com/' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Image download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error('Image too large');
  return buf;
}

export { isAlicdn };
