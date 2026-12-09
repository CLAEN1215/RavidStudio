/**
 * Etsy listing copy generator (title, 13 tags, description, materials, alt text).
 * Gemini writes; this module enforces Etsy's hard limits so output is always pasteable.
 */
import type { Part } from '@google/genai';
import sharp from 'sharp';
import { generateJson } from './gemini-client';
import { fetchSupplierImage, isAlicdn } from '@/lib/sourcing/fetch-1688';

export interface ListingInput {
  productTitle: string; // supplier title (any language)
  variantName?: string; // e.g. "Sakura Blue Matcha Set, 7 pieces"
  color?: string;
  productType?: string;
  attributes?: Record<string, string>;
  notes?: string; // free text from the user: dimensions, what's included, shop voice
  imageUrl?: string; // alicdn image to look at
  imageDataUrl?: string; // or a user photo
  competitorTags?: Array<{ tag: string; count: number }>; // most-used tags among top Etsy competitors
  marketPriceBand?: string; // e.g. "$38–$62 (median $48)"
}

export interface ListingCopy {
  title: string;
  tags: string[];
  description: string;
  materials: string[];
  altText: string;
  primaryColor: string;
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    tags: { type: 'ARRAY', items: { type: 'STRING' } },
    description: { type: 'STRING' },
    materials: { type: 'ARRAY', items: { type: 'STRING' } },
    altText: { type: 'STRING' },
    primaryColor: { type: 'STRING' },
  },
  required: ['title', 'tags', 'description', 'materials', 'altText', 'primaryColor'],
};

export const ETSY_LIMITS = { titleChars: 140, tagCount: 13, tagChars: 20 };

/** Etsy titles: ≤140 chars, cut on a word boundary, no ALL-CAPS spam, no repeated separators. */
export function cleanTitle(t: string): string {
  let s = t.replace(/\s+/g, ' ').replace(/[|]{2,}/g, '|').trim();
  if (s.length > ETSY_LIMITS.titleChars) {
    s = s.slice(0, ETSY_LIMITS.titleChars);
    const cut = Math.max(s.lastIndexOf(' '), s.lastIndexOf(','));
    if (cut > 80) s = s.slice(0, cut);
    s = s.replace(/[\s,|\-–]+$/, '');
  }
  return s;
}

/** Etsy tags: max 13, ≤20 chars, letters/numbers/spaces only, lowercase, unique. */
export function cleanTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t || t.length > ETSY_LIMITS.tagChars) continue;
    if (out.includes(t)) continue;
    out.push(t);
    if (out.length === ETSY_LIMITS.tagCount) break;
  }
  return out;
}

async function imagePart(input: ListingInput): Promise<Part | null> {
  try {
    let buf: Buffer | null = null;
    if (input.imageDataUrl?.startsWith('data:image/')) {
      buf = Buffer.from(input.imageDataUrl.replace(/^data:image\/[\w+.-]+;base64,/, ''), 'base64');
    } else if (input.imageUrl && isAlicdn(input.imageUrl)) {
      buf = await fetchSupplierImage(input.imageUrl);
    }
    if (!buf) return null;
    const small = await sharp(buf).resize(640, 640, { fit: 'inside' }).jpeg({ quality: 82 }).toBuffer();
    return { inlineData: { mimeType: 'image/jpeg', data: small.toString('base64') } };
  } catch {
    return null;
  }
}

export async function generateListingCopy(input: ListingInput, apiKey: string): Promise<{ copy: ListingCopy; model: string }> {
  const attrs = Object.entries(input.attributes || {})
    .filter(([k]) => k !== '规格')
    .map(([k, v]) => `${k}: ${v}`)
    .join('; ');

  const prompt = `You write Etsy listings that rank in Etsy search and convert US buyers.
Write the listing for this product (look at the photo for color, shape, finish, what's included):

Supplier title: ${input.productTitle}
Variant: ${input.variantName || 'n/a'}
Color: ${input.color || 'see photo'}
Product type: ${input.productType || 'infer from title/photo'}
Supplier attributes (Chinese): ${attrs || 'n/a'}
Seller notes: ${input.notes || 'none'}
${
  input.competitorTags?.length
    ? `REAL ETSY DATA — tags used most by the top-ranking competing listings (tag × how many of 100 listings use it):
${input.competitorTags.slice(0, 25).map((t) => `${t.tag} ×${t.count}`).join(', ')}
Use the high-count phrases that fit THIS item (they are proven search terms), but also include 3–4 less-crowded long-tail phrases so we are not identical to competitors.`
    : ''
}${input.marketPriceBand ? `\nCompetitor price band on Etsy: ${input.marketPriceBand}.` : ''}

RULES
- title: 110–140 characters. Most-searched buyer phrase FIRST (what the item is), then color/style, then use/gift angle. Natural language, comma-separated phrases, no word repeated more than twice, no ALL CAPS, no emojis, no "free shipping", no brand names you can't verify.
- tags: exactly 13 multi-word long-tail phrases buyers actually type, each ≤20 characters including spaces, no tag repeating the exact title phrase, mix of: item type, style, color, occasion/gift, recipient, use.
- description: plain text for Etsy (no markdown symbols like ** or #). Structure: 1–2 sentence hook; "WHAT'S INCLUDED" list using "• "; "DETAILS" list (material, size/capacity if known — never invent exact measurements; say "see photos for size" if unknown); "CARE" list; one closing gift line. 120–220 words. Do not claim handmade, Japanese-made, food-safe certification or lead-free unless the supplier attributes say so.
- materials: up to 5 single words/short phrases (e.g. "ceramic", "bamboo").
- altText: ≤250 chars describing the main photo for accessibility.
- primaryColor: one simple color word.`;

  const parts: Part[] = [{ text: prompt }];
  const img = await imagePart(input);
  if (img) parts.push(img);

  const { data, model } = await generateJson<ListingCopy>({ apiKey, parts, schema: SCHEMA, temperature: 0.5 });
  return {
    model,
    copy: {
      title: cleanTitle(data.title || ''),
      tags: cleanTags(data.tags || []),
      description: (data.description || '').replace(/\*\*|__|^#+\s*/gm, '').trim(),
      materials: (data.materials || []).map((m) => m.trim()).filter(Boolean).slice(0, 5),
      altText: (data.altText || '').slice(0, 250),
      primaryColor: data.primaryColor || '',
    },
  };
}
