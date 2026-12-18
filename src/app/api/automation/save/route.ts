/**
 * POST /api/automation/save — last step of the n8n automation (see automation/README.md).
 *
 * Takes what the other API steps returned and files it as one product card on the shared
 * Products board:
 *   { research: <POST /api/research/launch response>,
 *     variantIndex?: number,            // index into research.variants (default 0 = best ranked)
 *     listing?: <POST /api/listing/generate response>,
 *     photos?: [{ name, dataUrl }],     // processedDataUrl values from POST /api/studio/process
 *     notes?: string }
 * → { success, id, stage, name, photos, boardUrl, warnings }
 *
 * Needs the shared board (Supabase): a server-side automation can't write to a browser's local board.
 */
import { NextRequest, NextResponse } from 'next/server';
import { addSharedPhoto, putShared, sharedConfigured, SharedStoreError, type StoredProduct } from '@/lib/products/server';
import type { ProductStage } from '@/lib/products/store';
import type { LaunchResponse, LaunchVariant } from '@/app/api/research/launch/route';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_PHOTOS = 6;
const MAX_PHOTO_BYTES = 4 * 1024 * 1024;

interface ListingIn {
  title?: string;
  tags?: string[];
  description?: string;
  materials?: string[];
  altText?: string;
}

const str = (v: unknown, max = 2000) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

export async function POST(req: NextRequest) {
  if (!sharedConfigured()) {
    return NextResponse.json(
      {
        error:
          'The shared Products board is not set up on this server, so the automation has nowhere to save. ' +
          'Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see README → Deploy).',
        code: 'NO_SHARED_BOARD',
      },
      { status: 501 }
    );
  }
  const body = await req.json().catch(() => null);
  const research = body?.research as LaunchResponse | undefined;
  if (!research || !Array.isArray(research.variants) || research.variants.length === 0 || !research.listing) {
    return NextResponse.json({ error: 'Send the research result (from /api/research/launch) as "research".' }, { status: 400 });
  }
  const index = Number.isInteger(body.variantIndex) ? body.variantIndex : 0;
  const v: LaunchVariant | undefined = research.variants[index];
  if (!v) return NextResponse.json({ error: `No variant at index ${index}.` }, { status: 400 });

  const warnings: string[] = [];
  const l = (body.listing || null) as ListingIn | null;
  const listing =
    l && str(l.title) && str(l.description, 20000)
      ? {
          title: str(l.title, 200)!,
          tags: Array.isArray(l.tags) ? l.tags.map((t) => String(t).slice(0, 40)).slice(0, 13) : [],
          description: str(l.description, 20000)!,
          materials: Array.isArray(l.materials) ? l.materials.map(String).slice(0, 13) : undefined,
          altText: str(l.altText, 500),
        }
      : undefined;
  if (l && !listing) warnings.push('Listing copy was missing a title or description, so it was not saved.');

  // Decode photos first so a bad one doesn't leave a half-saved card
  const photosIn: Array<{ name: string; blob: Blob }> = [];
  for (const [k, p] of (Array.isArray(body.photos) ? body.photos : []).slice(0, MAX_PHOTOS).entries()) {
    const m = typeof p?.dataUrl === 'string' ? p.dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/) : null;
    if (!m) {
      warnings.push(`Photo ${k + 1} was not an image data URL; skipped.`);
      continue;
    }
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_PHOTO_BYTES) {
      warnings.push(`Photo ${k + 1} is larger than 4 MB; skipped.`);
      continue;
    }
    photosIn.push({ name: str(p.name, 120) || `photo-${k + 1}.jpg`, blob: new Blob([new Uint8Array(buf)], { type: m[1] }) });
  }

  const id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  const stage: ProductStage = photosIn.length && listing ? 'listing' : photosIn.length ? 'photos' : 'researched';
  const record: StoredProduct = {
    id,
    createdAt: now,
    updatedAt: now,
    stage,
    name: v.nameEn || v.name || research.listing.title || 'Untitled product',
    supplierTitle: research.listing.title,
    variantName: v.name,
    color: v.color || undefined,
    productType: research.productType || undefined,
    sourceUrl: research.listing.sourceUrl || undefined,
    thumbUrl: v.imageUrl || research.listing.images?.[0],
    supplierImages: research.listing.images,
    priceCny: v.priceCny,
    weightKg: v.weightKg,
    retailUsd: v.retailUsd,
    economics: v.economics
      ? {
          landedCostUsd: v.economics.landedCostUsd,
          netProfitUsd: v.economics.netProfitUsd,
          marginPct: v.economics.marginPct,
          breakEvenPriceUsd: v.economics.breakEvenPriceUsd,
        }
      : undefined,
    market: research.searchQuery ? { query: research.searchQuery } : undefined,
    listing,
    notes: [str(body.notes), 'Added by the n8n automation.', ...(research.warnings || []).slice(0, 3)].filter(Boolean).join('\n'),
    photos: [],
  };

  try {
    let saved = await putShared(record);
    for (const [k, p] of photosIn.entries()) {
      try {
        saved = await addSharedPhoto(id, `auto_${k + 1}`, p.name, p.blob);
      } catch (e) {
        warnings.push(`Photo ${k + 1} upload failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    // Stage from what actually landed (an upload may have failed)
    const finalStage: ProductStage = saved.photos?.length && listing ? 'listing' : saved.photos?.length ? 'photos' : 'researched';
    if (finalStage !== saved.stage) saved = await putShared({ ...saved, stage: finalStage });
    return NextResponse.json({
      success: true,
      id,
      stage: saved.stage,
      name: saved.name,
      photos: saved.photos?.length || 0,
      boardUrl: `${req.nextUrl.origin}/products`,
      warnings,
    });
  } catch (err) {
    const e = err instanceof SharedStoreError ? err : new SharedStoreError(String(err));
    return NextResponse.json({ error: e.message, warnings }, { status: e.status });
  }
}
