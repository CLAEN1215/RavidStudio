/**
 * Products board storage.
 *
 * - Shared mode (team): when the server has Supabase configured, products live in the
 *   `pipeline_products` table and photos in private Supabase Storage — everyone who logs in
 *   sees the same board.
 * - Local mode (fallback): browser IndexedDB, photos stored as Blobs. Use Back up / Restore
 *   to move data, or "Move to shared board" once shared storage is switched on.
 *
 * The functions below pick the mode automatically; callers don't care which one is active.
 */

export const STAGES = ['researched', 'photos', 'listing', 'live'] as const;
export type ProductStage = (typeof STAGES)[number];

export const STAGE_LABEL: Record<ProductStage, string> = {
  researched: 'Researched',
  photos: 'Photos done',
  listing: 'Listing written',
  live: 'Live on Etsy',
};

export interface ProductPhoto {
  id: string;
  name: string;
  blob?: Blob; // local mode
  path?: string; // shared mode: Storage path
  url?: string; // shared mode: signed URL to view/download
}

export interface ProductRecord {
  id: string;
  createdAt: number;
  updatedAt: number;
  stage: ProductStage;
  name: string; // English name of the chosen variant
  supplierTitle?: string;
  variantName?: string; // supplier's variant name
  color?: string;
  productType?: string;
  sourceUrl?: string; // 1688 link
  thumbUrl?: string; // supplier photo (alicdn)
  supplierImages?: string[];
  priceCny?: number;
  weightKg?: number;
  retailUsd?: number;
  economics?: { landedCostUsd: number; netProfitUsd: number; marginPct: number; breakEvenPriceUsd?: number };
  market?: { query?: string; etsyListings?: number; etsyMedianUsd?: number | null; trend?: string };
  listing?: { title: string; tags: string[]; description: string; materials?: string[]; altText?: string };
  photos?: ProductPhoto[];
  etsyUrl?: string;
  notes?: string;
}

export const newId = () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

/** The furthest stage the record's contents justify (user can still move it further manually). */
export function derivedStage(p: Pick<ProductRecord, 'photos' | 'listing' | 'etsyUrl'>): ProductStage {
  if (p.etsyUrl) return 'live';
  const hasPhotos = !!p.photos?.length;
  if (hasPhotos && p.listing) return 'listing';
  if (hasPhotos) return 'photos';
  return 'researched';
}

export const laterStage = (a: ProductStage, b: ProductStage) => (STAGES.indexOf(a) >= STAGES.indexOf(b) ? a : b);

// ── Mode detection ────────────────────────────────────────────────────────
export type StorageMode = 'shared' | 'local';
let modePromise: Promise<StorageMode> | null = null;

export function storageMode(): Promise<StorageMode> {
  if (!modePromise) {
    modePromise = fetch('/api/pipeline', { method: 'GET', cache: 'no-store' })
      .then(async (r) => ((await r.json().catch(() => ({})))?.shared ? 'shared' : 'local') as StorageMode)
      .catch(() => 'local' as StorageMode);
  }
  return modePromise;
}

// ── Local backend (IndexedDB) ─────────────────────────────────────────────
const DB_NAME = 'ravidstudio';
const STORE = 'products';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => {
      db.close();
      resolve(req.result);
    };
    t.onerror = () => {
      db.close();
      reject(t.error);
    };
  });
}

const local = {
  list: async () => (await tx<ProductRecord[]>('readonly', (s) => s.getAll())).sort((a, b) => b.updatedAt - a.updatedAt),
  get: (id: string) => tx<ProductRecord | undefined>('readonly', (s) => s.get(id)),
  put: async (p: ProductRecord) => {
    await tx('readwrite', (s) => s.put(p));
    return p;
  },
  remove: async (id: string) => {
    await tx('readwrite', (s) => s.delete(id));
  },
};

// ── Shared backend (server API → Supabase) ────────────────────────────────
async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { cache: 'no-store', ...init });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `Server error ${res.status}`);
  return j as T;
}

const forServer = (p: ProductRecord) => ({
  ...p,
  photos: (p.photos || []).filter((ph) => ph.path).map(({ id, name, path }) => ({ id, name, path })),
});

const shared = {
  list: async () => (await api<{ products?: ProductRecord[] }>('/api/pipeline')).products || [],
  get: async (id: string) => {
    const res = await fetch(`/api/pipeline/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (res.status === 404) return undefined;
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `Server error ${res.status}`);
    return j as ProductRecord;
  },
  put: (p: ProductRecord) =>
    api<ProductRecord>(`/api/pipeline/${encodeURIComponent(p.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(forServer(p)),
    }),
  remove: async (id: string) => {
    await api(`/api/pipeline/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  uploadPhoto: (id: string, photo: { id: string; name: string; blob: Blob }) => {
    const form = new FormData();
    form.append('file', photo.blob, `${photo.id}.${photo.blob.type.includes('png') ? 'png' : 'jpg'}`);
    form.append('photoId', photo.id);
    form.append('name', photo.name);
    return api<ProductRecord>(`/api/pipeline/${encodeURIComponent(id)}/photos`, { method: 'POST', body: form });
  },
};

const backend = async () => ((await storageMode()) === 'shared' ? shared : local);

// ── Public API ────────────────────────────────────────────────────────────
export async function listProducts(): Promise<ProductRecord[]> {
  return (await backend()).list();
}

export async function getProduct(id: string): Promise<ProductRecord | undefined> {
  return (await backend()).get(id);
}

/** Insert or merge-update. Stage only ever moves forward automatically. */
export async function saveProduct(input: Partial<ProductRecord> & { id?: string; name: string }): Promise<ProductRecord> {
  const b = await backend();
  const existing = input.id ? await b.get(input.id) : undefined;
  const now = Date.now();
  const merged = {
    ...(existing || { createdAt: now, stage: 'researched' as ProductStage }),
    ...input,
    id: input.id || existing?.id || newId(),
    updatedAt: now,
  } as ProductRecord;
  merged.stage = laterStage(input.stage || existing?.stage || 'researched', derivedStage(merged));
  return b.put(merged);
}

/** Set the stage explicitly (moving backwards allowed from the board). */
export async function setStage(id: string, stage: ProductStage): Promise<void> {
  const b = await backend();
  const p = await b.get(id);
  if (p) await b.put({ ...p, stage, updatedAt: Date.now() });
}

export async function deleteProduct(id: string): Promise<void> {
  await (await backend()).remove(id);
}

/** Attach finished studio photos (Blobs) to a product. */
export async function addPhotos(id: string, photos: Array<{ id: string; name: string; blob: Blob }>): Promise<ProductRecord | undefined> {
  if ((await storageMode()) === 'shared') {
    let rec: ProductRecord | undefined;
    for (const ph of photos) rec = await shared.uploadPhoto(id, ph); // one per request: stays under the upload size limit
    if (rec) rec = await saveProduct({ ...rec }); // advance the stage now that photos exist
    return rec;
  }
  const p = await local.get(id);
  if (!p) return undefined;
  return saveProduct({ ...p, photos: [...(p.photos || []), ...photos] });
}

/** Blob for a stored photo in either mode (for ZIP downloads / backups). */
export async function photoBlob(ph: ProductPhoto): Promise<Blob> {
  if (ph.blob) return ph.blob;
  if (ph.url) return (await fetch(ph.url)).blob();
  throw new Error(`Photo ${ph.name} is not available.`);
}

// ── Moving data ───────────────────────────────────────────────────────────
/** Products still in this browser while the board is shared (e.g. saved before the database was set up). */
export async function localLeftovers(): Promise<number> {
  if ((await storageMode()) !== 'shared') return 0;
  try {
    return (await local.list()).length;
  } catch {
    return 0;
  }
}

/** Copy this browser's products (with photos) to the shared board, then clear them locally. */
export async function moveLocalToShared(): Promise<number> {
  if ((await storageMode()) !== 'shared') return 0;
  const items = await local.list();
  for (const p of items) {
    const blobs = (p.photos || []).filter((ph) => ph.blob) as Array<{ id: string; name: string; blob: Blob }>;
    await shared.put({ ...p, photos: [] });
    for (const ph of blobs) await shared.uploadPhoto(p.id, ph);
    await local.remove(p.id);
  }
  return items.length;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

export async function exportBackup(): Promise<Blob> {
  const all = await listProducts();
  const out = await Promise.all(
    all.map(async (p) => ({
      ...p,
      photos: await Promise.all(
        (p.photos || []).map(async (ph) => ({ id: ph.id, name: ph.name, dataUrl: await blobToDataUrl(await photoBlob(ph)) }))
      ),
    }))
  );
  return new Blob([JSON.stringify({ app: 'ravidstudio', version: 1, exportedAt: new Date().toISOString(), products: out })], {
    type: 'application/json',
  });
}

export async function importBackup(file: File): Promise<number> {
  const j = JSON.parse(await file.text());
  if (j?.app !== 'ravidstudio' || !Array.isArray(j.products)) throw new Error('This is not a RavidStudio backup file.');
  const mode = await storageMode();
  let n = 0;
  for (const p of j.products) {
    if (!p?.id || !p?.name) continue;
    const photos = await Promise.all(
      (p.photos || []).map(async (ph: { id: string; name: string; dataUrl: string }) => ({
        id: ph.id,
        name: ph.name,
        blob: await (await fetch(ph.dataUrl)).blob(),
      }))
    );
    if (mode === 'shared') {
      await shared.put({ ...p, photos: [] });
      for (const ph of photos) await shared.uploadPhoto(p.id, ph);
    } else {
      await local.put({ ...p, photos });
    }
    n++;
  }
  return n;
}
