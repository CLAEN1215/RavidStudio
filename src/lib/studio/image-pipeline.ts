import path from 'path';
import fs from 'fs/promises';
import sharp, { OverlayOptions } from 'sharp';
import { StudioOptions } from './types';

// Default Visual Standard Configuration derived from reference photos
export const VISUAL_STANDARD = {
  canvasWidth: 1024,
  canvasHeight: 1024,
  baselineY: 805, // Where product sits on woven runner
  maxProductHeight: 430, // Preserves elegant upper wall negative space
  maxProductWidth: 560, // Preserves natural framing on the runner
  watermarkX: 860,
  watermarkY: 24,
  badgeX: 32,
  badgeY: 32,
  badgeDiameter: 140,
};

export type StudioEngine = 'photoroom-studio' | 'photoroom-cutout' | 'local';

export interface StudioRenderResult {
  buffer: Buffer;
  width: number;
  height: number;
  engine: StudioEngine;
  notice?: string;
}

const assetsDir = () => path.join(process.cwd(), 'public', 'studio-assets');

export class StudioQualityError extends Error {}

class PhotoroomError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

function explainPhotoroom(status: number, body: string): string {
  if (status === 401 || status === 403) {
    return status === 403 && /plan|plus|upgrade|not allowed/i.test(body)
      ? 'Your Photoroom plan does not include the Image Editing API (Plus plan).'
      : 'Photoroom rejected the API key (401/403). Copy the key again from app.photoroom.com/api-dashboard.';
  }
  if (status === 402) return 'Photoroom: no credits left or your plan does not include this feature (402).';
  if (status === 429) return 'Photoroom rate limit reached (429). Wait a minute and retry.';
  return `Photoroom error ${status}: ${body.slice(0, 200)}`;
}

/**
 * Photoroom Image Editing API (v2/edit, Plus plan; sandbox_ keys work with a watermark).
 * Cuts out the product, places it on OUR store background at the runner baseline,
 * and adds an AI contact shadow + color-preserving relight in one call — this is what
 * makes it look photographed in the scene instead of pasted on top.
 */
export const DEFAULT_REMOVE_PROMPT =
  'packaging box, gift box, table, tabletop, tray, placemat, cloth, lamp, plant, furniture, wall, text banner, logo';

async function photoroomStudioEdit(
  imageBuffer: Buffer,
  apiKey: string,
  background: Buffer,
  options: StudioOptions,
  guided = true
): Promise<Buffer> {
  const W = VISUAL_STANDARD.canvasWidth;
  const H = VISUAL_STANDARD.canvasHeight;
  const form = new FormData();
  form.append('imageFile', new Blob([new Uint8Array(imageBuffer)], { type: 'image/jpeg' }), 'product.jpg');
  form.append('background.imageFile', new Blob([new Uint8Array(background)], { type: 'image/png' }), 'background.png');
  form.append('outputSize', `${W}x${H}`);
  form.append('scaling', 'fit');
  form.append('horizontalAlignment', 'center');
  form.append('verticalAlignment', 'bottom');
  // Product box: bottom edge on the runner (y=805), max ~430px tall, ~560px wide
  form.append('paddingBottom', ((H - VISUAL_STANDARD.baselineY) / H).toFixed(3));
  form.append('paddingTop', ((VISUAL_STANDARD.baselineY - VISUAL_STANDARD.maxProductHeight) / H).toFixed(3));
  const side = ((W - VISUAL_STANDARD.maxProductWidth) / 2 / W).toFixed(3);
  form.append('paddingLeft', side);
  form.append('paddingRight', side);
  form.append('shadow.mode', 'ai.soft');
  form.append('lighting.mode', 'ai.preserve-hue-and-saturation');
  form.append('export.format', 'png');

  // 1688 photos are lifestyle scenes: without guidance the cutout keeps gift boxes, table
  // edges and trays as "foreground" (the leftover rectangles). Tell it what the product is.
  if (guided) {
    const keep = options.keepPrompt?.trim();
    if (keep) form.append('segmentation.prompt', keep.slice(0, 300));
    form.append('segmentation.negativePrompt', (options.removePrompt?.trim() || DEFAULT_REMOVE_PROMPT).slice(0, 300));
    // Strips overlaid supplier text/logos/watermarks (e.g. Chinese spec banners), not text printed on the product
    if (options.removeText !== false) form.append('textRemoval.mode', 'ai.artificial');
  }

  const res = await fetch('https://image-api.photoroom.com/v2/edit', {
    method: 'POST',
    headers: { 'x-api-key': apiKey },
    body: form,
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) {
    const body = await res.text();
    // Text-guided segmentation / text removal are preview features or may need a higher plan:
    // retry once with the plain studio edit rather than losing the whole render.
    if (guided && (res.status === 400 || res.status === 402 || res.status === 403) && !/api[ -]?key/i.test(body)) {
      console.warn('[photoroom] guided edit rejected, retrying without guidance:', res.status, body.slice(0, 200));
      return photoroomStudioEdit(imageBuffer, apiKey, background, options, false);
    }
    throw new PhotoroomError(explainPhotoroom(res.status, body), res.status);
  }
  return Buffer.from(await res.arrayBuffer());
}

/** Photoroom Remove Background API (v1/segment, Basic plan) — cutout only. */
async function photoroomSegment(imageBuffer: Buffer, apiKey: string): Promise<Buffer> {
  const form = new FormData();
  form.append('image_file', new Blob([new Uint8Array(imageBuffer)], { type: 'image/jpeg' }), 'product.jpg');
  form.append('format', 'png');
  const res = await fetch('https://sdk.photoroom.com/v1/segment', {
    method: 'POST',
    headers: { 'x-api-key': apiKey },
    body: form,
    signal: AbortSignal.timeout(40000),
  });
  if (!res.ok) throw new PhotoroomError(explainPhotoroom(res.status, await res.text()), res.status);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Main entry point used by /api/studio/process.
 * Order: Photoroom Studio (best) → Photoroom cutout + local composite → local composite.
 * Never fails silently: `notice` explains any downgrade so the UI can show it.
 */
export async function renderStudioImage(imageBuffer: Buffer, options: StudioOptions = {}): Promise<StudioRenderResult> {
  const apiKey = (options.apiKey || process.env.PHOTOROOM_API_KEY || '').trim();
  const meta = await sharp(imageBuffer).metadata();
  // Normalise input: rotate per EXIF, cap size (Photoroom relight max 3500px), JPEG for upload
  const prepared = meta.hasAlpha
    ? imageBuffer
    : await sharp(imageBuffer).rotate().resize(3000, 3000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 92 }).toBuffer();
  const background = await fs.readFile(path.join(assetsDir(), 'background-master.png'));

  let notice: string | undefined;

  if (apiKey && !meta.hasAlpha) {
    try {
      const scene = await photoroomStudioEdit(prepared, apiKey, background, options);
      const out = await finishCanvas(scene, options);
      return {
        ...out,
        engine: 'photoroom-studio',
        notice: apiKey.startsWith('sandbox_') ? 'Photoroom sandbox key: images carry a Photoroom watermark. Use a live key for final listing photos.' : undefined,
      };
    } catch (err) {
      const status = err instanceof PhotoroomError ? err.status : 0;
      notice = err instanceof Error ? err.message : String(err);
      // Bad key → no point trying the cutout endpoint with the same key
      if (status !== 401) {
        try {
          const cutout = await photoroomSegment(prepared, apiKey);
          const out = await compositeProductOnVisualStandard(cutout, options);
          return {
            ...out,
            engine: 'photoroom-cutout',
            notice: `${notice} Used Photoroom background removal + local placement instead (no AI shadow/relight).`,
          };
        } catch (err2) {
          notice = `${notice} ${err2 instanceof Error ? err2.message : ''}`.trim();
        }
      }
    }
  }

  const { buffer: isolated } = await removeProductBackground(imageBuffer);
  // If the basic cutout removed almost nothing, the product would be pasted as a rectangle
  // with its old background (the "bad image" problem). Refuse rather than output that.
  const alphaStats = await sharp(isolated).ensureAlpha().extractChannel(3).stats();
  if (!meta.hasAlpha && alphaStats.channels[0].mean > 0.85 * 255) {
    throw new StudioQualityError(
      `${notice ? notice + ' ' : ''}The basic cutout could not separate the product from this photo's background. ` +
        'Add a working Photoroom key in Settings, or use a photo on a plain background.'
    );
  }
  const out = await compositeProductOnVisualStandard(isolated, options);
  if (!meta.hasAlpha && !notice) {
    notice = 'No Photoroom key: used basic local cutout, which only works on plain backgrounds. Add a Photoroom key in Settings for studio-quality results.';
  }
  return { ...out, engine: 'local', notice };
}

/** Watermark, variant badge, resolution and format — shared by every engine. */
async function finishCanvas(canvas1024: Buffer, options: StudioOptions): Promise<{ buffer: Buffer; width: number; height: number }> {
  const { includeWatermark = true, variantBadge = 'none', outputFormat = 'jpeg', outputResolution = 1024 } = options;
  const layers: OverlayOptions[] = [];
  if (includeWatermark) {
    const wmFileName = options.watermarkStyle === 'ceramic-cosmic' ? 'watermark.png' : 'watermark-ravidstudio.png';
    try {
      layers.push({ input: await fs.readFile(path.join(assetsDir(), wmFileName)), top: VISUAL_STANDARD.watermarkY, left: VISUAL_STANDARD.watermarkX });
    } catch {
      // watermark asset missing — skip
    }
  }
  if (variantBadge && variantBadge !== 'none') {
    layers.push({ input: generateVariantBadgeSvg(variantBadge, VISUAL_STANDARD.badgeDiameter), top: VISUAL_STANDARD.badgeY, left: VISUAL_STANDARD.badgeX });
  }
  // Flatten first so composite/resize operate on a fixed 1024 canvas
  const base = await sharp(canvas1024)
    .resize(VISUAL_STANDARD.canvasWidth, VISUAL_STANDARD.canvasHeight, { fit: 'cover' })
    .composite(layers)
    .png()
    .toBuffer();
  let img = sharp(base);
  if (outputResolution === 2048) img = img.resize(2048, 2048, { kernel: 'lanczos3' });
  const buffer = outputFormat === 'png' ? await img.png().toBuffer() : await img.flatten({ background: '#ffffff' }).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
  return { buffer, width: outputResolution, height: outputResolution };
}

/**
 * Remove background using local segmentation fallback (input already transparent, or plain background)
 */
export async function removeProductBackground(
  imageBuffer: Buffer,
  apiKey?: string
): Promise<{ buffer: Buffer; usedPhotoroom: boolean }> {
  // 1. Already transparent (client-side neural remover output or transparent PNG): just clean the edge
  const meta = await sharp(imageBuffer).metadata();
  if (meta.hasAlpha) {
    return { buffer: await refineAlphaEdge(imageBuffer), usedPhotoroom: false };
  }

  const activeKey = apiKey;
  if (activeKey) {
    try {
      return { buffer: await photoroomSegment(imageBuffer, activeKey), usedPhotoroom: true };
    } catch (err) {
      console.warn('Photoroom cutout failed, falling back to local segmentation:', err);
    }
  }

  // Fallback: Smart local segmentation
  const fallbackBuffer = await smartLocalSegmentation(imageBuffer);
  return { buffer: fallbackBuffer, usedPhotoroom: false };
}

/**
 * Smart local background segmentation:
 * Handles images with pre-existing alpha or segments foreground from white/light studio background
 */
async function smartLocalSegmentation(imageBuffer: Buffer): Promise<Buffer> {
  const image = sharp(imageBuffer);
  const metadata = await image.metadata();

  // If already transparent PNG with alpha
  if (metadata.hasAlpha && metadata.format === 'png') {
    return imageBuffer;
  }

  // Extract raw RGB pixels to compute background color from corners
  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;

  // Sample corner pixels to determine background color
  const cornerCoords = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
    [Math.floor(width / 2), 2],
  ];

  let bgR = 0, bgG = 0, bgB = 0;
  for (const [x, y] of cornerCoords) {
    const idx = (y * width + x) * 4;
    bgR += data[idx];
    bgG += data[idx + 1];
    bgB += data[idx + 2];
  }
  bgR /= cornerCoords.length;
  bgG /= cornerCoords.length;
  bgB /= cornerCoords.length;

  const outBuffer = Buffer.from(data);

  // Soft threshold distance
  const threshold = 28;
  const feather = 18;

  for (let i = 0; i < outBuffer.length; i += 4) {
    const r = outBuffer[i];
    const g = outBuffer[i + 1];
    const b = outBuffer[i + 2];

    const dist = Math.sqrt(
      Math.pow(r - bgR, 2) + Math.pow(g - bgG, 2) + Math.pow(b - bgB, 2)
    );

    if (dist < threshold) {
      outBuffer[i + 3] = 0; // Transparent
    } else if (dist < threshold + feather) {
      const alphaFraction = (dist - threshold) / feather;
      outBuffer[i + 3] = Math.round(alphaFraction * 255);
    }
  }

  return await sharp(outBuffer, {
    raw: {
      width,
      height,
      channels: 4,
    },
  })
    .png()
    .toBuffer();
}

/**
 * Generate realistic contact & ambient shadow SVG matching the reference photos
 */
function generateShadowSvg(
  width: number,
  height: number,
  baselineY: number,
  productWidth: number,
  intensity: number = 0.75
): Buffer {
  const shadowWidth = Math.round(productWidth * 0.92);
  const shadowHeight = Math.round(Math.max(14, productWidth * 0.12));
  const centerX = width / 2;
  const shadowY = baselineY + 2;

  // Dual-layer shadow:
  // 1) Tight dark occlusion shadow right at the contact seam (warm umber)
  // 2) Diffused ambient shadow spreading onto the woven runner
  const occlusionOpacity = (0.75 * intensity).toFixed(2);
  const ambientOpacity = (0.32 * intensity).toFixed(2);

  const svg = `
  <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <!-- Ambient soft shadow -->
      <filter id="ambientBlur" x="-50%" y="-50%" width="200%" height="200%">
        <feGaussianBlur stdDeviation="9" />
      </filter>
      <!-- Tight contact occlusion shadow -->
      <filter id="occlusionBlur" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="3" />
      </filter>
      
      <radialGradient id="occlusionGrad" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#21150C" stop-opacity="${occlusionOpacity}" />
        <stop offset="70%" stop-color="#342114" stop-opacity="${(Number(occlusionOpacity) * 0.6).toFixed(2)}" />
        <stop offset="100%" stop-color="#342114" stop-opacity="0" />
      </radialGradient>
      
      <radialGradient id="ambientGrad" cx="52%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#3F2B1D" stop-opacity="${ambientOpacity}" />
        <stop offset="60%" stop-color="#4B3322" stop-opacity="${(Number(ambientOpacity) * 0.4).toFixed(2)}" />
        <stop offset="100%" stop-color="#4B3322" stop-opacity="0" />
      </radialGradient>
    </defs>
    
    <!-- Ambient Shadow Layer (slightly offset to front-right) -->
    <ellipse cx="${centerX + 4}" cy="${shadowY + 5}" rx="${shadowWidth * 0.52}" ry="${shadowHeight * 0.6}" 
             fill="url(#ambientGrad)" filter="url(#ambientBlur)" />
             
    <!-- Deep Occlusion Seam Layer -->
    <ellipse cx="${centerX}" cy="${shadowY}" rx="${shadowWidth * 0.44}" ry="${shadowHeight * 0.28}" 
             fill="url(#occlusionGrad)" filter="url(#occlusionBlur)" />
  </svg>
  `;

  return Buffer.from(svg);
}

/**
 * Generate variant badge SVG (white circle with letter A, B, C, D)
 */
function generateVariantBadgeSvg(
  badge: 'A' | 'B' | 'C' | 'D',
  size: number = 140
): Buffer {
  const svg = `
  <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">
    <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2 - 2}" fill="#FFFFFF" />
    <text x="${size / 2}" y="${size / 2 + size * 0.16}" 
          font-family="system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" 
          font-size="${size * 0.52}" 
          font-weight="700" 
          fill="#111827" 
          text-anchor="middle" 
          dominant-baseline="central">${badge}</text>
  </svg>
  `;
  return Buffer.from(svg);
}

/**
 * Main Studio Composite Pipeline
 * Transforms isolated product into reference-matched Etsy photograph
 */
export async function compositeProductOnVisualStandard(
  isolatedProductBuffer: Buffer,
  options: StudioOptions = {}
): Promise<{ buffer: Buffer; width: number; height: number }> {
  const { baselineY = VISUAL_STANDARD.baselineY, shadowIntensity = 0.75, customOffsetX = 0 } = options;

  // 1. Trim empty transparent edges to get exact product bounding box
  const trimmedImage = sharp(isolatedProductBuffer).trim();
  const trimmedBuffer = await trimmedImage.toBuffer();
  const trimmedMeta = await sharp(trimmedBuffer).metadata();

  const origWidth = trimmedMeta.width || 400;
  const origHeight = trimmedMeta.height || 400;
  const aspectRatio = origWidth / origHeight;

  // 2. Compute proportional scaling based on reference design specifications
  let scale = 1.0;
  if (aspectRatio > 1.3) {
    // Wide products (bowls, platters): limit by width ~520px
    const targetW = Math.min(520, VISUAL_STANDARD.maxProductWidth);
    scale = targetW / origWidth;
  } else if (aspectRatio < 0.8) {
    // Tall products (cups, whisks, vases): limit by height ~400px
    const targetH = Math.min(410, VISUAL_STANDARD.maxProductHeight);
    scale = targetH / origHeight;
  } else {
    // Compact / square products
    const maxDim = 450;
    scale = Math.min(maxDim / origWidth, maxDim / origHeight);
  }

  // Cap to max bounds
  const scaledWidth = Math.round(origWidth * scale);
  const scaledHeight = Math.round(origHeight * scale);

  // Resize product cleanly with Lanczos3
  const resizedProductBuffer = await sharp(trimmedBuffer)
    .resize(scaledWidth, scaledHeight, {
      fit: 'fill',
      kernel: 'lanczos3',
    })
    .toBuffer();

  // 3. Compute coordinates
  // Product baseline touches baselineY (805px on woven runner)
  const productTop = baselineY - scaledHeight;
  const productLeft = Math.round((VISUAL_STANDARD.canvasWidth - scaledWidth) / 2) + customOffsetX;

  // 4. Load master background template
  const bgPath = path.join(assetsDir(), 'background-master.png');
  let backgroundBuffer: Buffer;
  try {
    backgroundBuffer = await fs.readFile(bgPath);
  } catch {
    throw new Error('Master background template not found at ' + bgPath);
  }

  // 5. Generate realistic contact shadow
  const shadowSvg = generateShadowSvg(
    VISUAL_STANDARD.canvasWidth,
    VISUAL_STANDARD.canvasHeight,
    baselineY,
    scaledWidth,
    shadowIntensity
  );

  // 6. Build Composite Layers
  const compositeLayers: OverlayOptions[] = [
    // Layer 1: Shadow
    {
      input: shadowSvg,
      top: 0,
      left: 0,
    },
    // Layer 2: Product
    {
      input: resizedProductBuffer,
      top: Math.max(0, productTop),
      left: Math.max(0, productLeft),
    },
  ];

  // 7. Render base scene, then shared watermark/badge/resolution/format step
  const scene = await sharp(backgroundBuffer).composite(compositeLayers).png().toBuffer();
  return finishCanvas(scene, options);
}

/**
 * Clean the cut-out edge: removes the faint grey/white halo and stray semi-transparent
 * background specks left by automatic cutouts, then feathers slightly so it blends.
 */
async function refineAlphaEdge(pngBuffer: Buffer): Promise<Buffer> {
  const img = sharp(pngBuffer).ensureAlpha();
  const { width, height } = await img.metadata();
  if (!width || !height) return pngBuffer;
  const alpha = await sharp(pngBuffer)
    .ensureAlpha()
    .extractChannel(3)
    .linear(255 / 205, (-40 * 255) / 205) // alpha < ~40 → 0, ≥ ~245 → 255
    .blur(0.6)
    .toBuffer();
  const rgb = await sharp(pngBuffer).removeAlpha().toBuffer();
  return sharp(rgb).joinChannel(alpha).png().toBuffer();
}
