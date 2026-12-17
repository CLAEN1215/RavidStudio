'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import JSZip from 'jszip';
import {
  Camera,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  KanbanSquare,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  STAGES,
  STAGE_LABEL,
  deleteProduct,
  exportBackup,
  importBackup,
  listProducts,
  localLeftovers,
  moveLocalToShared,
  photoBlob,
  saveProduct,
  setStage,
  storageMode,
  type ProductRecord,
  type ProductStage,
  type StorageMode,
} from '@/lib/products/store';
import { STUDIO_HANDOFF_KEY } from '@/lib/studio/types';

const proxied = (url?: string) => (url ? `/api/image-proxy?url=${encodeURIComponent(url)}` : '');
const usd = (n?: number) => (n === undefined || n === null ? '—' : `$${n.toFixed(2)}`);

const STAGE_STYLE: Record<ProductStage, string> = {
  researched: 'border-gray-200 bg-gray-50',
  photos: 'border-blue-200 bg-blue-50/50',
  listing: 'border-amber-200 bg-amber-50/50',
  live: 'border-emerald-200 bg-emerald-50/50',
};

/** Object URLs for stored photo Blobs, revoked when the photos change. */
function usePhotoUrls(p: ProductRecord | null) {
  const [urls, setUrls] = useState<Record<string, string>>({});
  useEffect(() => {
    const map: Record<string, string> = {};
    const created: string[] = [];
    for (const ph of p?.photos || []) {
      if (ph.url) map[ph.id] = ph.url;
      else if (ph.blob) created.push((map[ph.id] = URL.createObjectURL(ph.blob)));
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUrls(map);
    return () => created.forEach((u) => URL.revokeObjectURL(u));
  }, [p]);
  return urls;
}

function Checklist({ p }: { p: ProductRecord }) {
  const items: Array<[string, boolean]> = [
    ['Profit', !!p.economics],
    ['Listing', !!p.listing],
    ['Photos', !!p.photos?.length],
    ['Live', !!p.etsyUrl],
  ];
  return (
    <div className="flex flex-wrap gap-1">
      {items.map(([label, ok]) => (
        <span
          key={label}
          className={`text-[10px] px-1.5 py-0.5 rounded-full border ${ok ? 'bg-emerald-100 border-emerald-200 text-emerald-800' : 'bg-white border-gray-200 text-gray-400'}`}
        >
          {ok ? '✓ ' : ''}
          {label}
        </span>
      ))}
    </div>
  );
}

export default function ProductsPage() {
  const router = useRouter();
  const [products, setProducts] = useState<ProductRecord[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const importRef = useRef<HTMLInputElement>(null);

  const [mode, setMode] = useState<StorageMode | null>(null);
  const [leftovers, setLeftovers] = useState(0);

  const reload = useCallback(async () => {
    try {
      setMode(await storageMode());
      setProducts(await listProducts());
      setLeftovers(await localLeftovers());
    } catch (e) {
      setError(`Could not load the Products board: ${e instanceof Error ? e.message : e}`);
      setProducts([]);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    reload();
  }, [reload]);

  const open = useMemo(() => products?.find((p) => p.id === openId) || null, [products, openId]);
  const photoUrls = usePhotoUrls(open);

  const update = async (patch: Partial<ProductRecord>) => {
    if (!open) return;
    await saveProduct({ ...open, ...patch });
    await reload();
  };

  const move = async (p: ProductRecord, dir: -1 | 1) => {
    const i = STAGES.indexOf(p.stage) + dir;
    if (i < 0 || i >= STAGES.length) return;
    await setStage(p.id, STAGES[i]);
    await reload();
  };

  const doCopy = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopied(id);
    setTimeout(() => setCopied(null), 1500);
  };

  const downloadPhotos = async (p: ProductRecord) => {
    if (!p.photos?.length) return;
    setBusy(true);
    try {
      const zip = new JSZip();
      const blobs = await Promise.all(p.photos.map((ph) => photoBlob(ph)));
      p.photos.forEach((ph, i) => {
        const ext = blobs[i].type.includes('png') ? 'png' : 'jpg';
        zip.file(`${String(i + 1).padStart(2, '0')}-${ph.name.replace(/[\\/:*?"<>|]/g, '').slice(0, 50)}.${ext}`, blobs[i]);
      });
      const blob = await zip.generateAsync({ type: 'blob' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${p.name.replace(/[\\/:*?"<>|]/g, '').slice(0, 60) || 'product'}-photos.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) {
      setError(`Could not download the photos: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  const moveToShared = async () => {
    setBusy(true);
    setError(null);
    try {
      const n = await moveLocalToShared();
      setLeftovers(0);
      await reload();
      alert(`Moved ${n} product${n === 1 ? '' : 's'} to the shared board.`);
    } catch (e) {
      setError(`Could not move products: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  const toStudio = (p: ProductRecord) => {
    const images = [...new Set([p.thumbUrl, ...(p.supplierImages || [])].filter((u): u is string => !!u))].slice(0, 8).map((url) => ({ url }));
    const keep = [p.name, p.color && `${p.color} color`, p.productType].filter(Boolean).join(', ');
    sessionStorage.setItem(STUDIO_HANDOFF_KEY, JSON.stringify({ title: p.name, keep, images, productId: p.id }));
    router.push('/studio');
  };

  const removePhoto = async (photoId: string) => {
    if (!open) return;
    await update({ photos: (open.photos || []).filter((ph) => ph.id !== photoId) });
  };

  const handleExport = async () => {
    setBusy(true);
    try {
      const blob = await exportBackup();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `ravidstudio-products-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } finally {
      setBusy(false);
    }
  };

  const handleImport = async (file?: File) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const n = await importBackup(file);
      await reload();
      alert(`Imported ${n} product${n === 1 ? '' : 's'}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      if (importRef.current) importRef.current.value = '';
    }
  };

  const totals = useMemo(() => {
    const live = (products || []).filter((p) => p.stage === 'live');
    const avgMargin = live.length ? live.reduce((s, p) => s + (p.economics?.marginPct || 0), 0) / live.length : null;
    return { count: products?.length || 0, live: live.length, avgMargin };
  }, [products]);

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-5">
      <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 tracking-tight flex items-center gap-2">
            <KanbanSquare className="w-6 h-6 text-emerald-600" /> Products
          </h1>
          <p className="text-xs sm:text-sm text-gray-600 mt-1">
            Every product you decide to sell, from research to live on Etsy. {totals.count} saved · {totals.live} live
            {totals.avgMargin !== null ? ` · avg margin ${totals.avgMargin.toFixed(0)}%` : ''}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/research" className="px-3 py-2 text-xs font-bold bg-emerald-600 text-white rounded-xl flex items-center gap-1.5 hover:bg-emerald-700">
            <Search className="w-3.5 h-3.5" /> Research a new product
          </Link>
          <button onClick={handleExport} disabled={busy || !totals.count} className="px-3 py-2 text-xs font-semibold border border-gray-300 rounded-xl flex items-center gap-1.5 disabled:opacity-50">
            <Download className="w-3.5 h-3.5" /> Back up
          </button>
          <button onClick={() => importRef.current?.click()} disabled={busy} className="px-3 py-2 text-xs font-semibold border border-gray-300 rounded-xl flex items-center gap-1.5 disabled:opacity-50">
            <Upload className="w-3.5 h-3.5" /> Restore
          </button>
          <input ref={importRef} type="file" accept="application/json,.json" className="hidden" onChange={(e) => handleImport(e.target.files?.[0])} />
        </div>
      </div>

      {error && <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-900">{error}</div>}

      {mode === 'shared' ? (
        <p className="text-[11px] text-emerald-800">Shared board: everyone who logs in to RavidStudio sees and edits the same products.</p>
      ) : mode === 'local' ? (
        <p className="text-[11px] text-gray-500">
          Saved in this browser only. Use <b>Back up</b> to keep a copy or move it to another computer. To share one board with the team, connect
          the database (see the setup guide in the README).
        </p>
      ) : null}
      {leftovers > 0 && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
          <span>
            {leftovers} product{leftovers === 1 ? ' is' : 's are'} still saved only in this browser (from before the shared board was switched on).
          </span>
          <button onClick={moveToShared} disabled={busy} className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-semibold disabled:opacity-50">
            Move to shared board
          </button>
        </div>
      )}

      {products === null ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : products.length === 0 ? (
        <div className="bg-white rounded-2xl border border-dashed border-gray-300 p-10 text-center space-y-2">
          <p className="font-semibold text-gray-800">No products yet</p>
          <p className="text-sm text-gray-500">
            Research a 1688 link, then click <b>Save to Products</b>. It will appear here and follow the product through photos, listing and launch.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {STAGES.map((stage) => {
            const col = products.filter((p) => p.stage === stage);
            return (
              <div key={stage} className={`rounded-2xl border p-3 space-y-3 ${STAGE_STYLE[stage]}`}>
                <h2 className="text-xs font-bold uppercase tracking-wider text-gray-700 flex justify-between">
                  {STAGE_LABEL[stage]} <span className="text-gray-400">{col.length}</span>
                </h2>
                {col.map((p) => (
                  <div key={p.id} className="bg-white rounded-xl border border-gray-200 p-2.5 shadow-sm space-y-2">
                    <button onClick={() => setOpenId(p.id)} className="w-full text-left flex gap-2">
                      {p.thumbUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={proxied(p.thumbUrl)} alt="" className="w-14 h-14 rounded-lg object-cover bg-gray-100 flex-shrink-0" />
                      ) : (
                        <div className="w-14 h-14 rounded-lg bg-gray-100 flex-shrink-0" />
                      )}
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-gray-900 line-clamp-2">{p.name}</p>
                        <p className="text-[11px] text-gray-600 mt-0.5">
                          {p.retailUsd ? `${usd(p.retailUsd)} · ` : ''}
                          {p.economics ? (
                            <span className={p.economics.netProfitUsd < 0 ? 'text-red-600' : 'text-emerald-700'}>
                              profit {usd(p.economics.netProfitUsd)} ({p.economics.marginPct}%)
                            </span>
                          ) : (
                            'no numbers'
                          )}
                        </p>
                      </div>
                    </button>
                    <Checklist p={p} />
                    <div className="flex justify-between text-[11px]">
                      <button onClick={() => move(p, -1)} disabled={stage === STAGES[0]} className="text-gray-500 hover:text-gray-900 disabled:invisible">
                        ← Back
                      </button>
                      <button onClick={() => move(p, 1)} disabled={stage === STAGES[STAGES.length - 1]} className="font-semibold text-emerald-700 hover:text-emerald-900 disabled:invisible">
                        {stage === 'listing' ? 'Mark live →' : 'Next →'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {/* Detail drawer */}
      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={() => setOpenId(null)}>
          <div className="w-full max-w-2xl h-full overflow-y-auto bg-white shadow-xl p-5 space-y-5" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-gray-900">{open.name}</h2>
                {open.supplierTitle && <p className="text-xs text-gray-500">{open.supplierTitle}</p>}
                {open.variantName && open.variantName !== open.name && <p className="text-xs text-gray-500">Variant: {open.variantName}</p>}
              </div>
              <button onClick={() => setOpenId(null)} className="p-1.5 rounded-lg hover:bg-gray-100">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={open.stage}
                onChange={async (e) => {
                  await setStage(open.id, e.target.value as ProductStage);
                  await reload();
                }}
                className="text-xs border border-gray-300 rounded-lg px-2 py-1.5"
              >
                {STAGES.map((s) => (
                  <option key={s} value={s}>
                    {STAGE_LABEL[s]}
                  </option>
                ))}
              </select>
              {open.sourceUrl && (
                <a href={open.sourceUrl} target="_blank" rel="noreferrer" className="text-xs text-blue-700 hover:underline flex items-center gap-1">
                  1688 listing <ExternalLink className="w-3 h-3" />
                </a>
              )}
              {open.sourceUrl && (
                <Link href={`/research?url=${encodeURIComponent(open.sourceUrl)}`} className="text-xs text-blue-700 hover:underline">
                  Re-run research
                </Link>
              )}
            </div>

            {/* Numbers */}
            <section className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
              {[
                ['1688 price', open.priceCny !== undefined ? `¥${open.priceCny}` : '—'],
                ['Landed cost', usd(open.economics?.landedCostUsd)],
                ['Sell price', usd(open.retailUsd)],
                ['Profit / sale', open.economics ? `${usd(open.economics.netProfitUsd)} (${open.economics.marginPct}%)` : '—'],
              ].map(([k, v]) => (
                <div key={k} className="p-2 rounded-lg bg-gray-50 border border-gray-100">
                  <div className="text-[11px] text-gray-500">{k}</div>
                  <div className="font-semibold">{v}</div>
                </div>
              ))}
              {open.market && (
                <div className="col-span-full text-xs text-gray-600">
                  Market{open.market.query ? ` (“${open.market.query}”)` : ''}:{' '}
                  {open.market.etsyListings !== undefined ? `${open.market.etsyListings.toLocaleString()} Etsy competitors` : 'no Etsy data'}
                  {open.market.etsyMedianUsd ? `, median ${usd(open.market.etsyMedianUsd)}` : ''}
                  {open.market.trend ? `, trend ${open.market.trend}` : ''}
                </div>
              )}
            </section>

            {/* Listing */}
            <section className="space-y-2">
              <h3 className="text-sm font-bold text-gray-800">Etsy listing</h3>
              {open.listing ? (
                <div className="space-y-3 text-sm">
                  <div>
                    <div className="flex justify-between text-[11px] text-gray-500">
                      Title ({open.listing.title.length}/140)
                      <button onClick={() => doCopy(open.listing!.title, 'title')} className="flex items-center gap-1 hover:text-gray-900">
                        <Copy className="w-3 h-3" /> {copied === 'title' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="p-2 rounded-lg bg-gray-50 border border-gray-100">{open.listing.title}</p>
                  </div>
                  <div>
                    <div className="flex justify-between text-[11px] text-gray-500">
                      Tags ({open.listing.tags.length}/13)
                      <button onClick={() => doCopy(open.listing!.tags.join(', '), 'tags')} className="flex items-center gap-1 hover:text-gray-900">
                        <Copy className="w-3 h-3" /> {copied === 'tags' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {open.listing.tags.map((t) => (
                        <span key={t} className="text-xs px-2 py-0.5 rounded-full bg-gray-100 border border-gray-200">
                          {t}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="flex justify-between text-[11px] text-gray-500">
                      Description
                      <button onClick={() => doCopy(open.listing!.description, 'desc')} className="flex items-center gap-1 hover:text-gray-900">
                        <Copy className="w-3 h-3" /> {copied === 'desc' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="p-2 rounded-lg bg-gray-50 border border-gray-100 whitespace-pre-wrap text-xs max-h-60 overflow-y-auto">{open.listing.description}</p>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-gray-500">No listing yet. Generate it on the Research page, then save to this product.</p>
              )}
            </section>

            {/* Photos */}
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-gray-800">Store photos ({open.photos?.length || 0})</h3>
                <div className="flex gap-2">
                  <button onClick={() => toStudio(open)} className="px-2.5 py-1.5 text-xs font-semibold border border-gray-300 rounded-lg flex items-center gap-1 hover:bg-gray-50">
                    <Camera className="w-3.5 h-3.5" /> Make photos in Studio
                  </button>
                  {!!open.photos?.length && (
                    <button onClick={() => downloadPhotos(open)} disabled={busy} className="px-2.5 py-1.5 text-xs font-semibold bg-gray-900 text-white rounded-lg flex items-center gap-1 disabled:opacity-50">
                      <FileArchive className="w-3.5 h-3.5" /> ZIP
                    </button>
                  )}
                </div>
              </div>
              {open.photos?.length ? (
                <div className="grid grid-cols-3 gap-2">
                  {open.photos.map((ph, i) => (
                    <div key={ph.id} className="relative group">
                      {photoUrls[ph.id] && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={photoUrls[ph.id]} alt={ph.name} className="w-full aspect-square object-cover rounded-lg border border-gray-200" />
                      )}
                      <span className="absolute top-1 left-1 text-[10px] px-1.5 rounded bg-black/60 text-white">{i === 0 ? 'Main' : i + 1}</span>
                      <button
                        onClick={() => removePhoto(ph.id)}
                        title="Remove photo"
                        className="absolute top-1 right-1 p-1 rounded bg-white/90 text-red-600 opacity-0 group-hover:opacity-100"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-gray-500">No photos yet. Click “Make photos in Studio”; when they’re done, click “Save to product” there.</p>
              )}
            </section>

            {/* Launch */}
            <section className="space-y-2">
              <h3 className="text-sm font-bold text-gray-800">Launch</h3>
              <input
                defaultValue={open.etsyUrl || ''}
                key={`etsy-${open.id}`}
                onBlur={(e) => e.target.value.trim() !== (open.etsyUrl || '') && update({ etsyUrl: e.target.value.trim() || undefined })}
                placeholder="Paste the Etsy listing link once it's live"
                className="w-full text-xs border border-gray-300 rounded-lg px-3 py-2"
              />
              <textarea
                defaultValue={open.notes || ''}
                key={`notes-${open.id}`}
                onBlur={(e) => e.target.value !== (open.notes || '') && update({ notes: e.target.value })}
                rows={3}
                placeholder="Notes: supplier chat, sample quality, shipping quotes…"
                className="w-full text-xs border border-gray-300 rounded-lg px-3 py-2"
              />
            </section>

            <button
              onClick={async () => {
                if (!confirm(`Delete "${open.name}" and its saved photos from this browser? This cannot be undone.`)) return;
                await deleteProduct(open.id);
                setOpenId(null);
                await reload();
              }}
              className="text-xs text-red-600 hover:text-red-800 flex items-center gap-1"
            >
              <Trash2 className="w-3.5 h-3.5" /> Delete product
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
