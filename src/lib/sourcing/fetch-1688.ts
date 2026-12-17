/**
 * 1688 listing fetcher that works on serverless (no Chrome).
 *
 * The desktop page (detail.1688.com) returns an anti-bot "punish" wall to servers, but the
 * mobile page (m.1688.com/offer/<id>.html) server-renders `window.__INIT_DATA` with the
 * title, price range, images, variant names + variant photos, attributes and sales count.
 * Per-variant prices are NOT in that payload (1688 loads them separately), so callers must
 * treat variant prices as estimates unless the user confirms them.
 *
 * When 1688 blocks the server, the "Send to RavidStudio" bookmark sends the page data from the
 * user's own browser instead (see parseImported1688). Desktop page data includes real
 * per-variant prices (skuInfoMap).
 */
import { extractOfferId } from '@/lib/utils';

export interface Sourced1688Variant {
  name: string;
  imageUrl?: string;
  priceCny?: number; // real per-variant price (desktop page data only)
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

const imgOf = (v: any): string | undefined => {
  const u = v?.imageUrl || v?.imgUrl || v?.fullPathImageURI || v?.originalImageURI || v?.imageURI;
  if (typeof u !== 'string') return undefined;
  const abs = u.startsWith('//') ? `https:${u}` : u;
  return isAlicdn(abs) ? abs : undefined;
};

export function parse1688MobileHtml(html: string, offerId: string, sourceUrl: string): Sourced1688Listing {
  if (/punish|rgv587_flag|login\.1688\.com\/member/i.test(html.slice(0, 5000)) && !html.includes('__INIT_DATA')) {
    throw new SourcingError('1688 showed a verification (CAPTCHA) page to the server.', 'BLOCKED');
  }
  const init: any = extractAssignedJson(html, 'window.__INIT_DATA');
  if (!init) throw new SourcingError('Could not find product data on the 1688 page.', 'BLOCKED');
  return parse1688Data(init, offerId, sourceUrl);
}

/**
 * Parse 1688 page data (mobile `__INIT_DATA` or desktop `window.context`) into a listing.
 * Desktop data carries `skuInfoMap` with a real price per variant; mobile data does not.
 */
export function parse1688Data(init: any, offerId: string, sourceUrl: string): Sourced1688Listing {
  const offerInfo = findKey(init, 'offerInfoModel') || {};
  const title: string = offerInfo.title || findKey(init, 'offerTitle') || findKey(init, 'subject') || `1688 offer ${offerId}`;

  // Price range "5.50-52.00" and quantity tiers
  const rangeStr: string = String(offerInfo.price || findKey(init, 'priceDisplay') || findKey(init, 'price') || '');
  const nums = rangeStr.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const tiersRaw: any = findKey(init, 'skuRangePrices') || findKey(init, 'currentPrices') || findKey(init, 'priceRanges') || [];
  const priceTiers = (Array.isArray(tiersRaw) ? tiersRaw : [])
    .map((t: any) => ({ minQty: Number(t?.beginAmount ?? t?.startQuantity) || 1, priceCny: Number(t?.price) }))
    .filter((t: { priceCny: number }) => Number.isFinite(t.priceCny) && t.priceCny > 0);

  // Images (mobile: offerImages[].imgUrl, desktop: images[].fullPathImageURI)
  const imgList: any = findKey(init, 'offerImages') || findKey(init, 'images') || [];
  const images = [...new Set((Array.isArray(imgList) ? imgList : []).map(imgOf).filter((u): u is string => !!u))];

  // Attributes (材质, 规格, 产地…)
  const propsList: any = findKey(init, 'propsList') || findKey(init, 'productFeatureList') || [];
  const attributes: Record<string, string> = {};
  for (const p of Array.isArray(propsList) ? propsList : []) {
    const k = p?.name ?? p?.attributeName;
    const v = p?.value ?? p?.attributeValue ?? p?.values;
    if (k && v) attributes[String(k)] = Array.isArray(v) ? v.join(',') : String(v);
  }

  // Variant photos: mobile skuImages[{name,imgUrl}], desktop skuProps[{prop, value:[{name,imageUrl}]}]
  const imageByName = new Map<string, string>();
  const skuImages: any = findKey(init, 'skuImages') || [];
  for (const s of Array.isArray(skuImages) ? skuImages : []) {
    const u = imgOf(s);
    if (s?.name && u) imageByName.set(String(s.name), u);
  }
  const skuProps: any = findKey(init, 'skuProps') || [];
  for (const prop of Array.isArray(skuProps) ? skuProps : []) {
    for (const v of Array.isArray(prop?.value) ? prop.value : []) {
      const u = imgOf(v);
      if (v?.name && u) imageByName.set(String(v.name), u);
    }
  }
  const imageFor = (name: string): string | undefined => {
    const exact = imageByName.get(name);
    if (exact) return exact;
    // "樱花蓝>7件套" → photo of "樱花蓝"
    for (const part of name.split(/\s*[>/]\s*/)) if (imageByName.has(part)) return imageByName.get(part);
    // "樱花蓝6件套" → photo of "樱花蓝7件套" (best common prefix)
    let best = 0;
    let url: string | undefined;
    for (const [n, u] of imageByName) {
      let common = 0;
      while (common < n.length && common < name.length && n[common] === name[common]) common++;
      if (common > best) {
        best = common;
        url = u;
      }
    }
    return best >= 4 ? url : undefined;
  };

  // Desktop: skuInfoMap { "樱花蓝&gt;7件套": { price, discountPrice, ... } } → real per-variant prices
  const skuInfoMap = findKey(init, 'skuInfoMap');
  let variants: Sourced1688Variant[] = [];
  if (skuInfoMap && typeof skuInfoMap === 'object' && !Array.isArray(skuInfoMap)) {
    variants = Object.entries(skuInfoMap as Record<string, any>).map(([rawName, info]) => {
      const key = rawName.replace(/&gt;/g, '>');
      const name = key.replace(/>/g, ' / ').replace(/\s+/g, ' ').trim();
      const p = Number(info?.discountPrice ?? info?.price);
      return { name, imageUrl: imageFor(key), priceCny: Number.isFinite(p) && p > 0 ? p : undefined };
    });
  }
  if (!variants.length) {
    const specNames = (attributes['规格'] || attributes['颜色'] || '')
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const names = [...new Set([...specNames, ...imageByName.keys()])];
    variants = names.map((name) => ({ name, imageUrl: imageFor(name) }));
  }

  const allPrices = [...nums, ...priceTiers.map((t: { priceCny: number }) => t.priceCny), ...variants.map((v) => v.priceCny ?? 0)].filter(
    (n) => n > 0
  );
  const weights = Object.values(findKey(init, 'skuWeight') || {})
    .map(Number)
    .filter((n) => n > 0);
  const soldRaw = findKey(init, 'saledCount') ?? findKey(init, 'saleCount');

  return {
    offerId,
    sourceUrl,
    title: String(title),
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

/** Data sent by the "Send to RavidStudio" bookmark from a 1688 page open in the user's browser. */
export interface Imported1688Page {
  url: string;
  data?: Record<string, unknown>; // snapshots of window.__INIT_DATA / window.context / __GLOBAL_DATA
  html?: string;
  text?: string;
}

function listingScore(l: Sourced1688Listing): number {
  return l.variants.length * 2 + (l.priceMinCny ? 5 : 0) + l.images.length + (l.variants.some((v) => v.priceCny) ? 20 : 0);
}

/** Best-effort parse of a page sent from the user's own browser. Returns null if nothing usable. */
export function parseImported1688(page: Imported1688Page): Sourced1688Listing | null {
  const offerId = extractOfferId(page.url) || 'imported';
  const candidates: any[] = Object.values(page.data || {}).filter((v) => v && typeof v === 'object');
  if (page.html) {
    for (const name of ['window.__INIT_DATA', 'window.context', 'window.__GLOBAL_DATA']) {
      const obj = extractAssignedJson(page.html, name);
      if (obj) candidates.push(obj);
    }
  }
  let best: Sourced1688Listing | null = null;
  for (const c of candidates) {
    try {
      const l = parse1688Data(c, offerId, page.url);
      if (l.title.startsWith('1688 offer')) continue;
      if (!best || listingScore(l) > listingScore(best)) best = l;
    } catch {
      // try the next candidate
    }
  }
  return best && (best.variants.length || best.priceMinCny) ? best : null;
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
    const load = async () => {
      const res = await fetch(mobileUrl, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) throw new SourcingError('1688 says this offer does not exist (404).', 'NOT_FOUND');
      return res.text();
    };
    // Hard cap: a stalled connection (seen with 1688) must not eat the whole 60 s function budget
    let timer: ReturnType<typeof setTimeout> | undefined;
    html = await Promise.race([
      load(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('1688 did not respond within 20 seconds')), 20000);
      }),
    ]).finally(() => clearTimeout(timer));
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
