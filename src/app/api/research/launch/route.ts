/**
 * POST /api/research/launch
 * 1688 link (or pasted text) → real listing data → Gemini vision analysis of each variant
 * → deterministic profit math → ranked variants.
 */
import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import type { Part } from '@google/genai';
import {
  fetch1688Listing,
  fetchSupplierImage,
  parseImported1688,
  SourcingError,
  type Imported1688Page,
  type Sourced1688Listing,
} from '@/lib/sourcing/fetch-1688';
import { parsePasted1688Text, extractCnyPrice } from '@/lib/extractor';
import { computeEconomics, rankScore, DEFAULT_ASSUMPTIONS, type CostAssumptions, type UnitEconomics } from '@/lib/sourcing/economics';
import { generateJson, resolveGeminiKey, GeminiError } from '@/lib/ai/gemini-client';
import { is1688Url } from '@/lib/utils';
import { liveCnyPerUsd } from '@/lib/market/fx';

export const maxDuration = 60;

const MAX_VARIANTS = 60;
const MAX_VISION_IMAGES = 10;

export interface LaunchVariant {
  index: number;
  name: string; // original Chinese spec name
  nameEn: string;
  color: string;
  pieces: number;
  isBundle: boolean;
  imageUrl?: string;
  priceCny: number;
  priceIsEstimate: boolean;
  weightKg: number;
  retailUsd: number;
  demandScore: number | null;
  reasons: string[];
  risks: string[];
  economics: UnitEconomics;
  score: number;
  searchQuery: string;
}

export interface LaunchResponse {
  success: true;
  listing: Sourced1688Listing;
  productType: string;
  summary: string;
  targetBuyer: string;
  variants: LaunchVariant[];
  warnings: string[];
  aiModel: string | null;
  assumptions: CostAssumptions;
  /** English phrase US buyers type on Etsy for this product (drives the market check) */
  searchQuery: string;
  liveFx: { cnyPerUsd: number; source: string } | null;
}

interface GeminiVariant {
  index: number;
  nameEn: string;
  color: string;
  pieces: number;
  isBundle: boolean;
  estPriceCny: number;
  estWeightKg: number;
  suggestedRetailUsd: number;
  demandScore: number;
  reasons: string[];
  risks: string[];
  searchQuery: string;
}
interface GeminiAnalysis {
  productType: string;
  summary: string;
  targetBuyer: string;
  searchQuery: string;
  variants: GeminiVariant[];
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    productType: { type: 'STRING' },
    searchQuery: { type: 'STRING' },
    summary: { type: 'STRING' },
    targetBuyer: { type: 'STRING' },
    variants: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          index: { type: 'INTEGER' },
          nameEn: { type: 'STRING' },
          color: { type: 'STRING' },
          pieces: { type: 'INTEGER' },
          isBundle: { type: 'BOOLEAN' },
          estPriceCny: { type: 'NUMBER' },
          estWeightKg: { type: 'NUMBER' },
          suggestedRetailUsd: { type: 'NUMBER' },
          demandScore: { type: 'INTEGER' },
          reasons: { type: 'ARRAY', items: { type: 'STRING' } },
          risks: { type: 'ARRAY', items: { type: 'STRING' } },
          searchQuery: { type: 'STRING' },
        },
        required: ['index', 'nameEn', 'color', 'pieces', 'isBundle', 'estPriceCny', 'estWeightKg', 'suggestedRetailUsd', 'demandScore', 'reasons', 'risks', 'searchQuery'],
      },
    },
  },
  required: ['productType', 'summary', 'targetBuyer', 'searchQuery', 'variants'],
};

function fromPastedText(text: string): Sourced1688Listing {
  const p = parsePasted1688Text(text, 'pasted');
  const prices = p.skus.map((s) => s.priceCny).filter((n) => n > 0);
  return {
    offerId: 'pasted',
    sourceUrl: '',
    title: p.title,
    priceMinCny: prices.length ? Math.min(...prices) : null,
    priceMaxCny: prices.length ? Math.max(...prices) : null,
    priceTiers: [],
    images: [],
    variants: p.skus.map((s) => ({ name: s.name, imageUrl: s.imageUrl })),
    attributes: p.specifications,
    weightRangeKg: null,
    soldCount: null,
  };
}

async function visionParts(listing: Sourced1688Listing): Promise<{ parts: Part[]; note: string }> {
  // One image per distinct variant photo (many variants share a photo), plus the main image.
  const byUrl = new Map<string, number[]>();
  listing.variants.slice(0, MAX_VARIANTS).forEach((v, i) => {
    if (!v.imageUrl) return;
    byUrl.set(v.imageUrl, [...(byUrl.get(v.imageUrl) || []), i]);
  });
  const urls = [...byUrl.keys()].slice(0, MAX_VISION_IMAGES);
  if (urls.length === 0 && listing.images[0]) urls.push(listing.images[0]);

  const parts: Part[] = [];
  const labels: string[] = [];
  const results = await Promise.allSettled(
    urls.map(async (url) => {
      const buf = await fetchSupplierImage(url);
      return sharp(buf).resize(512, 512, { fit: 'inside' }).jpeg({ quality: 80 }).toBuffer();
    })
  );
  results.forEach((r, k) => {
    if (r.status !== 'fulfilled') return;
    const idx = byUrl.get(urls[k]);
    labels.push(`Photo ${parts.length + 1}: ${idx ? `variants #${idx.join(', #')}` : 'main product photo'}`);
    parts.push({ inlineData: { mimeType: 'image/jpeg', data: r.value.toString('base64') } });
  });
  return { parts, note: labels.join('\n') };
}

function buildPrompt(listing: Sourced1688Listing, photoNote: string): string {
  const variants = listing.variants
    .slice(0, MAX_VARIANTS)
    .map((v, i) => `#${i}: ${v.name}`)
    .join('\n');
  const attrs = Object.entries(listing.attributes)
    .filter(([k]) => k !== '规格')
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');
  return `You are a sourcing analyst for an Etsy shop that buys from 1688 (China wholesale) and sells to US buyers.
Pick which variants of this supplier listing will sell best and most profitably on Etsy US.

LISTING
Title: ${listing.title}
Supplier price range: ${listing.priceMinCny ?? '?'}–${listing.priceMaxCny ?? '?'} CNY (per-variant prices are NOT given)
Quantity tiers: ${listing.priceTiers.map((t) => `${t.minQty}+ pcs: ¥${t.priceCny}`).join(', ') || 'n/a'}
Shipping weight range across variants: ${listing.weightRangeKg ? `${listing.weightRangeKg.min}–${listing.weightRangeKg.max} kg` : 'unknown'}
Attributes: ${attrs || 'n/a'}
Supplier units sold: ${listing.soldCount ?? 'unknown'}

VARIANTS (index: Chinese name)
${variants}

PHOTOS
${photoNote || 'No photos available.'}

FOR EVERY VARIANT INDEX above, return:
- nameEn: short natural English product name for a US buyer (e.g. "Sakura Blue Matcha Set, 7 pieces with gift box")
- color: the English color name
- pieces / isBundle: piece count (single item = 1, false)
- estPriceCny: your best estimate of this variant's 1688 unit price. It MUST lie within the supplier price range; single items near the low end, bigger sets near the high end, consistent across colors of the same configuration.
- estWeightKg: shipping weight within the weight range (singles light, full sets heavy).
- suggestedRetailUsd: a realistic Etsy US price based on what comparable listings sell for (do not inflate). End in .99 or .00.
- demandScore 0–100: likelihood US Etsy buyers choose THIS variant (color appeal from the photos, gifting value, trend fit, thumbnail stand-out, uniqueness vs. common Amazon items). Be discriminating: spread scores, don't give everything 80.
- reasons: 2–3 short concrete reasons; risks: 0–2 short risks (fragility, generic look, IP/trademark, safety rules).
- searchQuery: the 2–4 word phrase a US buyer would type on Etsy to find THIS variant (e.g. "pink matcha set").
Also: productType (e.g. "ceramic matcha tea set"), summary (2 sentences on the opportunity), targetBuyer (1 sentence),
searchQuery: the 2–4 word phrase US buyers type on Etsy for the product in general (e.g. "matcha tea set").
Do not invent sales numbers.`;
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }
  const url = String(body.url || '').trim();
  const pastedText = String(body.pastedText || '').trim();
  const assumptions: CostAssumptions = { ...DEFAULT_ASSUMPTIONS, ...(body.assumptions || {}) };
  const warnings: string[] = [];
  // Free live exchange rate unless the user switched it off to use their own agent's rate
  const liveFx = body.useLiveFx === false ? null : await liveCnyPerUsd();
  if (liveFx) assumptions.cnyPerUsd = liveFx.cnyPerUsd;

  // ── 1. Get real listing data ────────────────────────────────────────────
  let listing: Sourced1688Listing;
  const imported = body.imported as Imported1688Page | undefined;
  if (imported && typeof imported === 'object' && typeof imported.url === 'string') {
    if (!is1688Url(imported.url)) {
      return NextResponse.json({ error: 'The import did not come from a 1688.com product page.' }, { status: 400 });
    }
    const parsed = parseImported1688(imported);
    if (parsed) {
      listing = parsed;
    } else if (typeof imported.text === 'string' && imported.text.trim()) {
      // Unknown page layout: fall back to the visible page text
      listing = { ...fromPastedText(imported.text.slice(0, 20000)), sourceUrl: imported.url };
      warnings.push('Could not read the structured product data on that page, so the visible page text was used. Check variant names and prices.');
    } else {
      return NextResponse.json({ error: 'No product data found on that 1688 page. Open the product page itself, then click the bookmark.' }, { status: 422 });
    }
  } else if (url) {
    if (!is1688Url(url)) {
      return NextResponse.json({ error: 'Please paste a 1688.com product link.' }, { status: 400 });
    }
    try {
      listing = await fetch1688Listing(url);
    } catch (err) {
      if (err instanceof SourcingError && pastedText) {
        listing = fromPastedText(pastedText);
        warnings.push(`Link could not be read (${err.message}); used the pasted text instead.`);
      } else {
        const e = err as SourcingError;
        return NextResponse.json(
          {
            error: e.message,
            code: e.code || 'NETWORK',
            hint: 'Open the product on 1688 in your browser and click the "Send to RavidStudio" bookmark (set it up under "1688 import button" below). Or paste the title and variant names with prices in the "Paste text" box.',
          },
          { status: 422 }
        );
      }
    }
  } else if (pastedText) {
    listing = fromPastedText(pastedText);
  } else {
    return NextResponse.json({ error: 'Paste a 1688 link (or the listing text).' }, { status: 400 });
  }

  if (listing.variants.length === 0) {
    listing.variants = [{ name: listing.title, imageUrl: listing.images[0] }];
  }
  if (listing.variants.length > MAX_VARIANTS) {
    warnings.push(`Listing has ${listing.variants.length} variants; analysed the first ${MAX_VARIANTS}.`);
    listing.variants = listing.variants.slice(0, MAX_VARIANTS);
  }

  // ── 2. Gemini vision analysis ───────────────────────────────────────────
  const key = resolveGeminiKey(body.geminiApiKey);
  let ai: GeminiAnalysis | null = null;
  let aiModel: string | null = null;
  if (key) {
    try {
      const { parts: imageParts, note } = await visionParts(listing);
      const { data, model } = await generateJson<GeminiAnalysis>({
        apiKey: key,
        parts: [{ text: buildPrompt(listing, note) }, ...imageParts],
        schema: SCHEMA,
        temperature: 0.2,
      });
      ai = data;
      aiModel = model;
    } catch (err) {
      // Don't lose the whole research to an AI outage: the 1688 data and profit math still work.
      const e = err instanceof GeminiError ? err : new GeminiError(String(err));
      warnings.push(`AI analysis skipped — ${e.message} Variants are ranked by profit only with rough estimates; click "Find best variant" again later for the full analysis.`);
    }
  } else {
    warnings.push('Gemini is not connected, so variants are ranked by profit only with rough estimates. Add a Gemini key in Settings for real analysis.');
  }

  // ── 3. Profit math + ranking (always in code, never trusted to the AI) ──
  const lo = listing.priceMinCny ?? 20;
  const hi = listing.priceMaxCny ?? lo;
  const wLo = listing.weightRangeKg?.min ?? 0.5;
  const wHi = listing.weightRangeKg?.max ?? Math.max(wLo, 1);
  const aiByIndex = new Map((ai?.variants || []).map((v) => [v.index, v]));

  const variants: LaunchVariant[] = listing.variants.map((v, index) => {
    const g = aiByIndex.get(index);
    // Real per-variant prices come from desktop page data (bookmark import) or pasted text; the mobile page never has them.
    const pastedPrice = v.priceCny ?? (listing.offerId === 'pasted' ? extractCnyPrice(v.name) : null);
    const priceCny = pastedPrice ?? clamp(g?.estPriceCny ?? hi, lo, hi); // no AI → assume the worst (highest) price
    const weightKg = clamp(g?.estWeightKg ?? wHi, wLo, wHi);
    const roughLanded = computeEconomics(priceCny, weightKg, 0, assumptions).landedCostUsd;
    const retailUsd = g?.suggestedRetailUsd && g.suggestedRetailUsd > 0 ? g.suggestedRetailUsd : Math.ceil(roughLanded * 2.6) - 0.01;
    const economics = computeEconomics(priceCny, weightKg, retailUsd, assumptions);
    const demandScore = g ? clamp(Math.round(g.demandScore), 0, 100) : null;
    return {
      index,
      name: v.name,
      nameEn: g?.nameEn || v.name,
      color: g?.color || '',
      pieces: g?.pieces || 1,
      isBundle: g?.isBundle ?? false,
      imageUrl: v.imageUrl || listing.images[0],
      priceCny: Math.round(priceCny * 100) / 100,
      priceIsEstimate: pastedPrice === null,
      weightKg: Math.round(weightKg * 100) / 100,
      retailUsd,
      demandScore,
      reasons: g?.reasons?.slice(0, 3) || [],
      risks: g?.risks?.slice(0, 2) || [],
      economics,
      score: rankScore(economics, demandScore),
      searchQuery: g?.searchQuery || '',
    };
  });
  variants.sort((a, b) => b.score - a.score);

  if (variants.some((v) => v.priceIsEstimate)) {
    warnings.push('1688 does not publish per-variant prices on the page. Prices marked "est." are estimates inside the real price range — tap a price to correct it and profits update instantly.');
  }

  const response: LaunchResponse = {
    success: true,
    listing,
    productType: ai?.productType || '',
    summary: ai?.summary || '',
    targetBuyer: ai?.targetBuyer || '',
    variants,
    warnings,
    aiModel,
    assumptions,
    searchQuery: ai?.searchQuery || '',
    liveFx,
  };
  return NextResponse.json(response);
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return hi;
  return Math.min(Math.max(n, Math.min(lo, hi)), Math.max(lo, hi));
}
