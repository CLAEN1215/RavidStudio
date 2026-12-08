// POST /api/titles/generate — used by the SEO Titles page.
// Previously called the shut-down `gemini-1.5-flash` model, failed silently, and returned the
// same hardcoded matcha whisk-holder titles for every product. Now uses the shared listing writer.
import { NextRequest, NextResponse } from 'next/server';
import { generateListingCopy } from '@/lib/ai/listing-copy';
import { resolveGeminiKey, explainGeminiError } from '@/lib/ai/gemini-client';

export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const productDescription = String(body?.productDescription || '').trim();
  if (!productDescription) {
    return NextResponse.json({ error: 'Describe the product first.' }, { status: 400 });
  }
  const key = resolveGeminiKey(body?.apiKey);
  if (!key) {
    return NextResponse.json(
      { error: 'Gemini is not connected. Add your Gemini API key in Settings (or set GEMINI_API_KEY on the server).' },
      { status: 400 }
    );
  }
  try {
    const { copy, model } = await generateListingCopy(
      { productTitle: productDescription, productType: body?.productType, notes: body?.notes, imageDataUrl: body?.imageDataUrl },
      key
    );
    return NextResponse.json({
      success: true,
      titles: [{ type: 'SEO Optimized', title: copy.title }],
      tags: copy.tags,
      description: copy.description,
      materials: copy.materials,
      model,
    });
  } catch (err) {
    const e = explainGeminiError(err);
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
}
