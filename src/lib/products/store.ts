/**
 * Product pipeline storage (browser IndexedDB — holds photos as Blobs, unlike localStorage's 5 MB).
 * One record per product we decide to sell: research numbers → listing copy → studio photos → live on Etsy.
 * Data stays in this browser; use Export/Import on the Products page to back up or move it.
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
  blob: Blob;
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

export const newId = () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

/** The furthest stage the record's contents justify (user can still move it further manually). */
export function derivedStage(p: Pick<ProductRecord, 'photos' | 'listing' | 'etsyUrl'>): ProductStage {
  if (p.etsyUrl) return 'live';
  const hasPhotos = !!p.photos?.length;
  if (hasPhotos && p.listing) return 'listing';
  if (hasPhotos) return 'photos';
  return 'researched';
}

const later = (a: ProductStage, b: ProductStage) => (STAGES.indexOf(a) >= STAGES.indexOf(b) ? a : b);

export async function listProducts(): Promise<ProductRecord[]> {
  const all = await tx<ProductRecord[]>('readonly', (s) => s.getAll());
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getProduct(id: string): Promise<ProductRecord | undefined> {
  return tx<ProductRecord | undefined>('readonly', (s) => s.get(id));
}

/** Insert or merge-update. Stage only ever moves forward automatically. */
export async function saveProduct(input: Partial<ProductRecord> & { id?: string; name: string }): Promise<ProductRecord> {
  const existing = input.id ? await getProduct(input.id) : undefined;
  const now = Date.now();
  const merged: ProductRecord = {
    ...(existing || { createdAt: now, stage: 'researched' as ProductStage }),
    ...input,
    id: input.id || existing?.id || newId(),
    updatedAt: now,
  } as ProductRecord;
  merged.stage = later(input.stage || existing?.stage || 'researched', derivedStage(merged));
  await tx('readwrite', (s) => s.put(merged));
  return merged;
}

/** Set the stage explicitly (moving backwards allowed from the board). */
export async function setStage(id: string, stage: ProductStage): Promise<void> {
  const p = await getProduct(id);
  if (!p) return;
  await tx('readwrite', (s) => s.put({ ...p, stage, updatedAt: Date.now() }));
}

export async function deleteProduct(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id));
}

export async function addPhotos(id: string, photos: ProductPhoto[]): Promise<ProductRecord | undefined> {
  const p = await getProduct(id);
  if (!p) return undefined;
  return saveProduct({ ...p, photos: [...(p.photos || []), ...photos] });
}

// ── Backup ────────────────────────────────────────────────────────────────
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
      photos: await Promise.all((p.photos || []).map(async (ph) => ({ id: ph.id, name: ph.name, dataUrl: await blobToDataUrl(ph.blob) }))),
    }))
  );
  return new Blob([JSON.stringify({ app: 'ravidstudio', version: 1, exportedAt: new Date().toISOString(), products: out })], {
    type: 'application/json',
  });
}

export async function importBackup(file: File): Promise<number> {
  const j = JSON.parse(await file.text());
  if (j?.app !== 'ravidstudio' || !Array.isArray(j.products)) throw new Error('This is not a RavidStudio backup file.');
  let n = 0;
  for (const p of j.products) {
    if (!p?.id || !p?.name) continue;
    const photos: ProductPhoto[] = await Promise.all(
      (p.photos || []).map(async (ph: { id: string; name: string; dataUrl: string }) => ({
        id: ph.id,
        name: ph.name,
        blob: await (await fetch(ph.dataUrl)).blob(),
      }))
    );
    await tx('readwrite', (s) => s.put({ ...p, photos }));
    n++;
  }
  return n;
}
