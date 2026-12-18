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
          const { warning, ...out } = await compositeProductOnVisualStandard(cutout, options);
          return {
            ...out,
            engine: 'photoroom-cutout',
            notice: [`${notice} Used Photoroom background removal + local placement instead (no AI shadow/relight).`, warning].filter(Boolean).join(' '),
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
  const { warning, ...out } = await compositeProductOnVisualStandard(isolated, options);
  if (!meta.hasAlpha && !notice) {
    notice = 'No Photoroom key: used basic local cutout, which only works on plain backgrounds. Add a Photoroom key in Settings for studio-quality results.';
  }
  return { ...out, engine: 'local', notice: [notice, warning].filter(Boolean).join(' ') || undefined };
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
): Promise<{ buffer: Buffer; width: number; height: number ; warning?: string }> {
  const { baselineY = VISUAL_STANDARD.baselineY, shadowIntensity = 0.75, customOffsetX = 0, horizontalAlign = 'center' } = options;
  const W = VISUAL_STANDARD.canvasWidth;
  const H = VISUAL_STANDARD.canvasHeight;

  // 1. Crop to the product itself. sharp.trim() keeps stray semi-transparent specks left by
  //    cutouts, which shrank the product; this ignores sparse rows/columns.
  const clean = await removeAlphaHaze(isolatedProductBuffer);
  const box = await alphaBounds(clean);
  if (!box) throw new StudioQualityError('The cutout came back empty — nothing to place in the scene.');
  const cropped = await sharp(clean).extract(box).png().toBuffer();
  const warning = (await looksRectangular(isolatedProductBuffer))
    ? 'The cutout looks like a rectangle, so it probably kept part of the original photo\'s background (it will show as a faint box). ' +
      'For a clean result use a working Photoroom key, or a supplier photo on a plain white background.'
    : undefined;

  // 2. Size like the reference listing photos: products fill a ~600×460 box on the runner
  //    (reference bowl ≈ 593 px wide), leaving the wall as calm negative space.
  const scale = Math.min(PRODUCT_BOX.width / box.width, PRODUCT_BOX.height / box.height);
  const pw = Math.max(1, Math.round(box.width * scale));
  const ph = Math.max(1, Math.round(box.height * scale));
  const product = await sharp(cropped).resize(pw, ph, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer();

  // 3. Position: bottom edge on the runner baseline
  const centerX = (horizontalAlign === 'left' ? W * 0.36 : horizontalAlign === 'right' ? W * 0.64 : W / 2) + customOffsetX;
  const left = clamp(Math.round(centerX - pw / 2), 0, W - pw);
  const top = clamp(baselineY - ph, 0, H - ph);
  const bottom = top + ph;

  const background = await fs.readFile(path.join(assetsDir(), 'background-master.png'));

  // 4. Shadows from the product's real silhouette (not a generic oval):
  //    contact = its footprint (bottom band) squashed flat; ambient = whole silhouette, soft and wide.
  const mask = await sharp(product).extractChannel(3).png().toBuffer();
  const footH = Math.max(4, Math.round(ph * 0.14));
  const footprint = await sharp(mask).extract({ left: 0, top: ph - footH, width: pw, height: footH }).png().toBuffer();
  const contact = await shadowLayer(footprint, Math.round(pw * 1.02), Math.max(6, Math.round(Math.min(pw, ph) * 0.045)), 3, 0.78 * shadowIntensity);
  const ambient = await shadowLayer(mask, Math.round(pw * 1.12), Math.max(12, Math.round(ph * 0.16)), 14, 0.34 * shadowIntensity);

  const place = (layer: { buffer: Buffer; width: number; height: number }, cx: number, cy: number): OverlayOptions => ({
    input: layer.buffer,
    left: clamp(Math.round(cx - layer.width / 2), 0, W - layer.width),
    top: clamp(Math.round(cy - layer.height / 2), 0, H - layer.height),
  });

  // 5. Light wrap: let the scene's blurred colour bleed ~2 px into the product edge so it sits
  //    *in* the photo instead of looking pasted on with a hard outline.
  const wrap = await lightWrap(background, product, left, top, pw, ph);

  const scene = await sharp(background)
    .composite([
      place(ambient, left + pw / 2 + pw * 0.02, bottom - ambient.height * 0.12),
      place(contact, left + pw / 2, bottom - 1),
      { input: product, left, top },
      ...(wrap ? [{ input: wrap, left, top }] : []),
    ])
    .png()
    .toBuffer();
  return { ...(await finishCanvas(scene, options)), warning };
}

/**
 * True when the cutout fills ~all of its own bounding box, i.e. it is a rectangle with the
 * product inside: the background remover kept part of the old backdrop. Real product
 * silhouettes (cups, bowls, bottles) fill ~70–88%; a boxy product can trip this, which only
 * costs a notice.
 */
async function looksRectangular(png: Buffer): Promise<boolean> {
  const { data, info } = await sharp(png).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  let x0 = w, x1 = -1, y0 = h, y1 = -1, filled = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[y * w + x] > 32) {
        filled++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0) return false;
  return filled / ((x1 - x0 + 1) * (y1 - y0 + 1)) >= 0.93;
}

/** Box the product is scaled into (px on the 1024 canvas). */
const PRODUCT_BOX = { width: 600, height: 460 };

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/**
 * Cutouts often leave a faint semi-transparent haze of the old background (alpha ~20–120)
 * around the product; on our scene it shows as a ghost rectangle. Keep partial alpha only
 * near solid product pixels (soft edges, hair-thin parts), fade it out further away.
 */
async function removeAlphaHaze(png: Buffer): Promise<Buffer> {
  const img = sharp(png).ensureAlpha();
  const { width, height } = await img.metadata();
  if (!width || !height) return png;
  const alpha = await sharp(png).ensureAlpha().extractChannel(3).raw().toBuffer();
  const solid = Buffer.alloc(width * height);
  let solidCount = 0;
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] >= 200) {
      solid[i] = 255;
      solidCount++;
    }
  }
  if (solidCount < 50) return sharp(png).ensureAlpha().png().toBuffer(); // e.g. all-glass product: leave it alone
  // "Near the product" = solid region grown by ~1% of the image size, with a soft falloff
  const reach = Math.max(2, Math.round(Math.max(width, height) * 0.01));
  const near = await sharp(solid, { raw: { width, height, channels: 1 } })
    .blur(reach / 2)
    .linear(6, 0) // anything within reach → ~255
    .extractChannel(0)
    .raw()
    .toBuffer();
  const out = Buffer.alloc(alpha.length);
  for (let i = 0; i < alpha.length; i++) out[i] = Math.round((alpha[i] * near[i]) / 255);
  // (ensureAlpha().removeAlpha() keeps 4 channels in sharp — strip alpha on its own)
  const rgb = await sharp(png).removeAlpha().raw().toBuffer();
  return sharp(rgb, { raw: { width, height, channels: 3 } })
    .joinChannel(out, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();
}

/** Bounding box of real product pixels, ignoring sparse specks/haze rows and columns. */
async function alphaBounds(png: Buffer): Promise<{ left: number; top: number; width: number; height: number } | null> {
  const { data, info } = await sharp(png).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  const rows = new Uint32Array(h);
  const cols = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[y * w + x] > 96) {
        rows[y]++;
        cols[x]++;
      }
    }
  }
  const minRow = Math.max(2, Math.round(w * 0.004));
  const minCol = Math.max(2, Math.round(h * 0.004));
  let y0 = 0;
  while (y0 < h && rows[y0] < minRow) y0++;
  let y1 = h - 1;
  while (y1 > y0 && rows[y1] < minRow) y1--;
  let x0 = 0;
  while (x0 < w && cols[x0] < minCol) x0++;
  let x1 = w - 1;
  while (x1 > x0 && cols[x1] < minCol) x1--;
  if (y0 >= h || x0 >= w || y1 - y0 < 4 || x1 - x0 < 4) return null;
  // 1 px margin keeps the anti-aliased edge
  const left = Math.max(0, x0 - 1);
  const top = Math.max(0, y0 - 1);
  return { left, top, width: Math.min(w, x1 + 2) - left, height: Math.min(h, y1 + 2) - top };
}

/** Warm-umber shadow layer from a single-channel mask, squashed to w×h and blurred (padded so the blur isn't clipped). */
async function shadowLayer(mask: Buffer, w: number, h: number, blur: number, opacity: number) {
  const pad = Math.ceil(blur * 3);
  const alpha = await sharp(mask)
    .resize(Math.max(1, w), Math.max(1, h), { fit: 'fill' })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: { r: 0, g: 0, b: 0 } })
    .blur(Math.max(0.3, blur))
    .linear(opacity, 0)
    .extractChannel(0)
    .png()
    .toBuffer();
  const width = w + pad * 2;
  const height = h + pad * 2;
  const buffer = await sharp({ create: { width, height, channels: 3, background: { r: 38, g: 24, b: 14 } } })
    .joinChannel(alpha)
    .png()
    .toBuffer();
  return { buffer, width, height };
}

/** Blurred scene colour masked to the inner edge of the product (alpha × (1 − blurred alpha)). */
async function lightWrap(background: Buffer, product: Buffer, left: number, top: number, w: number, h: number): Promise<Buffer | null> {
  try {
    const sceneBlur = await sharp(background).extract({ left, top, width: w, height: h }).blur(6).removeAlpha().raw().toBuffer();
    const a = await sharp(product).extractChannel(3).raw().toBuffer();
    const b = await sharp(product).extractChannel(3).blur(2.2).raw().toBuffer();
    const out = Buffer.alloc(w * h * 4);
    const STRENGTH = 0.5;
    for (let i = 0; i < w * h; i++) {
      out[i * 4] = sceneBlur[i * 3];
      out[i * 4 + 1] = sceneBlur[i * 3 + 1];
      out[i * 4 + 2] = sceneBlur[i * 3 + 2];
      out[i * 4 + 3] = Math.round(a[i] * (1 - b[i] / 255) * STRENGTH);
    }
    return sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  } catch {
    return null; // cosmetic only
  }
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
