// POST /api/listing/generate — Etsy title, 13 tags, description for one product/variant
import { NextRequest, NextResponse } from 'next/server';
import { generateListingCopy, type ListingInput } from '@/lib/ai/listing-copy';
import { resolveGeminiKey, explainGeminiError } from '@/lib/ai/gemini-client';

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object' || !String(body.productTitle || body.variantName || '').trim()) {
    return NextResponse.json({ error: 'Give at least a product title or description.' }, { status: 400 });
  }
  const key = resolveGeminiKey(body.geminiApiKey);
  if (!key) {
    return NextResponse.json(
      { error: 'Gemini is not connected. Add your Gemini API key in Settings (or set GEMINI_API_KEY on the server).', code: 'NO_KEY' },
      { status: 400 }
    );
  }
  const input: ListingInput = {
    productTitle: String(body.productTitle || body.variantName),
    variantName: body.variantName,
    color: body.color,
    productType: body.productType,
    attributes: body.attributes,
    notes: body.notes,
    imageUrl: body.imageUrl,
    imageDataUrl: typeof body.imageDataUrl === 'string' && body.imageDataUrl.length < 8_000_000 ? body.imageDataUrl : undefined,
    competitorTags: Array.isArray(body.competitorTags) ? body.competitorTags.slice(0, 25) : undefined,
    marketPriceBand: typeof body.marketPriceBand === 'string' ? body.marketPriceBand.slice(0, 80) : undefined,
  };
  try {
    const { copy, model } = await generateListingCopy(input, key);
    return NextResponse.json({ success: true, ...copy, model });
  } catch (err) {
    const e = explainGeminiError(err);
    return NextResponse.json({ error: e.message, code: 'GEMINI' }, { status: e.status });
  }
}
