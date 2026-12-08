import { NextRequest, NextResponse } from 'next/server';
import sharp from 'sharp';
import { renderStudioImage, StudioQualityError } from '@/lib/studio/image-pipeline';
import { StudioOptions } from '@/lib/studio/types';
import { fetchSupplierImage, isAlicdn } from '@/lib/sourcing/fetch-1688';

export const maxDuration = 60; // Photoroom AI shadow + relight can take 10–25s

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export async function POST(req: NextRequest) {
  const startTime = Date.now();

  try {
    const contentType = req.headers.get('content-type') || '';
    let imageBuffer: Buffer;
    let options: StudioOptions = {};
    let filename = 'product.jpg';

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const file = formData.get('file') as File | null;
      if (!file) {
        return NextResponse.json({ error: 'No image file provided' }, { status: 400 });
      }
      filename = file.name;
      imageBuffer = Buffer.from(await file.arrayBuffer());
      const optionsJson = formData.get('options') as string | null;
      if (optionsJson) {
        try {
          options = JSON.parse(optionsJson);
        } catch {
          // ignore
        }
      }
    } else {
      const body = await req.json().catch(() => null);
      if (!body || (typeof body.image !== 'string' && typeof body.imageUrl !== 'string')) {
        return NextResponse.json({ error: 'No image provided' }, { status: 400 });
      }
      filename = body.filename || 'product.jpg';
      options = body.options || {};
      if (typeof body.imageUrl === 'string') {
        // Supplier photo straight from 1688 — fetched server-side (no browser CORS / upload size limits)
        if (!isAlicdn(body.imageUrl)) {
          return NextResponse.json({ error: 'Only 1688 (alicdn.com) image links are supported.' }, { status: 400 });
        }
        try {
          imageBuffer = await fetchSupplierImage(body.imageUrl, MAX_IMAGE_BYTES);
        } catch (e) {
          return NextResponse.json({ error: `Could not download the 1688 photo: ${e instanceof Error ? e.message : e}` }, { status: 502 });
        }
      } else {
        imageBuffer = Buffer.from(body.image.replace(/^data:image\/[\w+.-]+;base64,/, ''), 'base64');
      }
    }

    if (imageBuffer.length > MAX_IMAGE_BYTES) {
      return NextResponse.json({ error: 'Image too large (max 15 MB).' }, { status: 413 });
    }
    try {
      const meta = await sharp(imageBuffer).metadata();
      if (!meta.width || !meta.height) throw new Error('no dimensions');
    } catch {
      return NextResponse.json({ error: 'Unsupported or corrupt image. Upload a JPG, PNG or WebP.' }, { status: 400 });
    }

    let result;
    try {
      result = await renderStudioImage(imageBuffer, options);
    } catch (e) {
      if (e instanceof StudioQualityError) {
        // engine 'local' + CUTOUT_FAILED tells the browser to retry with its neural cutout
        return NextResponse.json({ error: e.message, engine: 'local', code: 'CUTOUT_FAILED' }, { status: 422 });
      }
      throw e;
    }
    const mimeType = options.outputFormat === 'png' ? 'image/png' : 'image/jpeg';

    return NextResponse.json({
      success: true,
      filename,
      processedDataUrl: `data:${mimeType};base64,${result.buffer.toString('base64')}`,
      width: result.width,
      height: result.height,
      processingTimeMs: Date.now() - startTime,
      engine: result.engine,
      notice: result.notice,
      usedPhotoroom: result.engine !== 'local',
    });
  } catch (error: unknown) {
    console.error('Error processing product image:', error);
    const message = error instanceof Error ? error.message : 'Internal image processing error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
