/**
 * Shared Products board storage on Supabase (server-side only).
 * Table `pipeline_products` (see supabase/pipeline.sql) + private Storage bucket `product-photos`.
 * Used only when NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set; otherwise the
 * board falls back to per-browser storage.
 */
import { supabaseAdmin } from '@/lib/supabase/admin';
import type { ProductRecord } from './store';

export const TABLE = 'pipeline_products';
export const BUCKET = 'product-photos';
const SIGNED_URL_SECONDS = 60 * 60 * 12;

/** Photo as stored on the server: a Storage path instead of a Blob. */
export interface StoredPhoto {
  id: string;
  name: string;
  path: string;
  url?: string; // signed URL, added when sent to the browser
}
export type StoredProduct = Omit<ProductRecord, 'photos'> & { photos?: StoredPhoto[] };

export function sharedConfigured(): boolean {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return !!url && !!key && !url.includes('placeholder') && !key.includes('placeholder');
}

export class SharedStoreError extends Error {
  constructor(message: string, public status = 500) {
    super(message);
  }
}

function explain(err: { message?: string; code?: string } | null): SharedStoreError {
  const msg = err?.message || 'Unknown database error';
  if (err?.code === '42P01' || /relation .* does not exist|could not find the table/i.test(msg)) {
    return new SharedStoreError(
      'The shared Products table is not set up yet. In Supabase → SQL Editor, run the file supabase/pipeline.sql from this project once.',
      503
    );
  }
  if (/invalid api key|jwt|unauthorized/i.test(msg)) {
    return new SharedStoreError('Supabase rejected the server key. Check SUPABASE_SERVICE_ROLE_KEY in the deployment settings.', 503);
  }
  return new SharedStoreError(`Database error: ${msg}`);
}

let bucketReady = false;
async function ensureBucket() {
  if (bucketReady) return;
  const { data } = await supabaseAdmin.storage.getBucket(BUCKET);
  if (!data) {
    const { error } = await supabaseAdmin.storage.createBucket(BUCKET, { public: false, fileSizeLimit: '10MB' });
    if (error && !/already exists/i.test(error.message)) throw new SharedStoreError(`Could not create the photo storage bucket: ${error.message}`);
  }
  bucketReady = true;
}

async function withSignedUrls(p: StoredProduct): Promise<StoredProduct> {
  const photos = p.photos || [];
  if (!photos.length) return p;
  const { data } = await supabaseAdmin.storage.from(BUCKET).createSignedUrls(
    photos.map((ph) => ph.path),
    SIGNED_URL_SECONDS
  );
  const byPath = new Map((data || []).map((d) => [d.path, d.signedUrl]));
  return { ...p, photos: photos.map((ph) => ({ ...ph, url: byPath.get(ph.path) || undefined })) };
}

/** Never trust client-sent photo entries: keep only paths that belong to this product. */
function cleanPhotos(id: string, photos: unknown): StoredPhoto[] {
  if (!Array.isArray(photos)) return [];
  return photos
    .filter((ph): ph is StoredPhoto => !!ph && typeof ph.id === 'string' && typeof ph.path === 'string' && ph.path.startsWith(`${id}/`))
    .map(({ id: pid, name, path }) => ({ id: pid, name: String(name || '').slice(0, 120), path }));
}

/** Cheap connectivity check for Settings → Test connections. Returns the number of products. */
export async function pingShared(): Promise<number> {
  const { count, error } = await supabaseAdmin.from(TABLE).select('id', { count: 'exact', head: true });
  if (error) throw explain(error);
  return count || 0;
}

export async function listShared(): Promise<StoredProduct[]> {
  const { data, error } = await supabaseAdmin.from(TABLE).select('data').order('updated_at', { ascending: false }).limit(500);
  if (error) throw explain(error);
  return Promise.all((data || []).map((r) => withSignedUrls(r.data as StoredProduct)));
}

export async function getShared(id: string): Promise<StoredProduct | null> {
  const { data, error } = await supabaseAdmin.from(TABLE).select('data').eq('id', id).maybeSingle();
  if (error) throw explain(error);
  return data ? withSignedUrls(data.data as StoredProduct) : null;
}

async function getRaw(id: string): Promise<StoredProduct | null> {
  const { data, error } = await supabaseAdmin.from(TABLE).select('data').eq('id', id).maybeSingle();
  if (error) throw explain(error);
  return (data?.data as StoredProduct) || null;
}

/** Full replace of one record. Photo files the record no longer lists are deleted. */
export async function putShared(input: StoredProduct): Promise<StoredProduct> {
  if (!input?.id || !/^[\w-]{3,64}$/.test(input.id) || !input.name) throw new SharedStoreError('Invalid product.', 400);
  const before = await getRaw(input.id);
  const record: StoredProduct = { ...input, photos: cleanPhotos(input.id, input.photos), updatedAt: Date.now() };
  const { error } = await supabaseAdmin.from(TABLE).upsert({
    id: record.id,
    stage: record.stage,
    data: record,
    updated_at: new Date(record.updatedAt).toISOString(),
  });
  if (error) throw explain(error);
  const keep = new Set((record.photos || []).map((p) => p.path));
  const removed = (before?.photos || []).map((p) => p.path).filter((p) => !keep.has(p));
  if (removed.length) await supabaseAdmin.storage.from(BUCKET).remove(removed);
  return withSignedUrls(record);
}

export async function deleteShared(id: string): Promise<void> {
  const before = await getRaw(id);
  const { error } = await supabaseAdmin.from(TABLE).delete().eq('id', id);
  if (error) throw explain(error);
  const paths = (before?.photos || []).map((p) => p.path);
  if (paths.length) await supabaseAdmin.storage.from(BUCKET).remove(paths);
}

export async function addSharedPhoto(id: string, photoId: string, name: string, file: Blob): Promise<StoredProduct> {
  const rec = await getRaw(id);
  if (!rec) throw new SharedStoreError('That product is no longer on the Products board.', 404);
  await ensureBucket();
  const ext = file.type.includes('png') ? 'png' : 'jpg';
  const safeId = photoId.replace(/[^\w-]/g, '').slice(0, 64) || `ph_${Date.now()}`;
  const path = `${id}/${safeId}.${ext}`;
  const { error } = await supabaseAdmin.storage.from(BUCKET).upload(path, file, { contentType: file.type || 'image/jpeg', upsert: true });
  if (error) throw new SharedStoreError(`Photo upload failed: ${error.message}`);
  const photos = [...(rec.photos || []).filter((p) => p.path !== path), { id: safeId, name: name.slice(0, 120), path }];
  return putShared({ ...rec, photos });
}
