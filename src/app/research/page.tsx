'use client';

/* eslint-disable @next/next/no-img-element -- supplier images come through /api/image-proxy */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  Search,
  Loader2,
  AlertCircle,
  Trophy,
  Sparkles,
  Copy,
  Check,
  Camera,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Sliders,
  ExternalLink,
  KanbanSquare,
} from 'lucide-react';
import Link from 'next/link';
import { saveProduct } from '@/lib/products/store';
import type { LaunchResponse, LaunchVariant } from '@/app/api/research/launch/route';
import type { MarketResponse } from '@/app/api/research/market/route';
import { MarketPanel } from '@/components/research/MarketPanel';
import { ImportBookmarklet, IMPORT_MESSAGE, IMPORT_ACK } from '@/components/research/ImportBookmarklet';
import type { Imported1688Page } from '@/lib/sourcing/fetch-1688';
import { computeEconomics, rankScore, DEFAULT_ASSUMPTIONS, type CostAssumptions } from '@/lib/sourcing/economics';
import { STUDIO_HANDOFF_KEY } from '@/lib/studio/types';

const ASSUMPTIONS_KEY = 'ravid_cost_assumptions';

interface ListingCopy {
  title: string;
  tags: string[];
  description: string;
  materials: string[];
  altText: string;
}

const proxied = (url?: string) => (url ? `/api/image-proxy?url=${encodeURIComponent(url)}` : '');
const usd = (n: number) => `$${n.toFixed(2)}`;

function getSavedKeys(): { gemini?: string; etsy?: string; ebayClientId?: string; ebayClientSecret?: string } {
  try {
    const s = JSON.parse(localStorage.getItem('studio_options') || '{}');
    return {
      gemini: s.geminiApiKey || undefined,
      etsy: s.etsyApiKey || undefined,
      ebayClientId: s.ebayClientId || undefined,
      ebayClientSecret: s.ebayClientSecret || undefined,
    };
  } catch {
    return {};
  }
}

const FX_KEY = 'ravid_use_live_fx';

const ASSUMPTION_FIELDS: Array<[keyof CostAssumptions, string]> = [
  ['cnyPerUsd', '¥ per $1'],
  ['domesticShippingCny', 'China domestic ship (¥/unit)'],
  ['agentFeePct', 'Agent fee %'],
  ['intlShippingBaseUsd', 'Intl ship base ($/parcel)'],
  ['intlShippingPerKgUsd', 'Intl ship ($/kg)'],
  ['packagingUsd', 'Packaging ($)'],
  ['tariffPct', 'US tariff % (verify!)'],
  ['offsiteAdsPct', 'Offsite ads %'],
  ['refundReservePct', 'Breakage/refund reserve %'],
  ['shippingChargedUsd', 'Shipping charged to buyer ($)'],
];

export default function ResearchPage() {
  const router = useRouter();
  const [url, setUrl] = useState('');
  const [pasted, setPasted] = useState('');
  const [showPaste, setShowPaste] = useState(false);
  const [showCosts, setShowCosts] = useState(false);
  const [assumptions, setAssumptions] = useState<CostAssumptions>(DEFAULT_ASSUMPTIONS);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string; code?: string } | null>(null);
  const [data, setData] = useState<LaunchResponse | null>(null);
  const [edits, setEdits] = useState<Record<number, { priceCny?: number; retailUsd?: number }>>({});
  const [selected, setSelected] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [copy, setCopy] = useState<ListingCopy | null>(null);
  const [copyLoading, setCopyLoading] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [hasGemini, setHasGemini] = useState(false);
  const [useLiveFx, setUseLiveFx] = useState(true);
  const [market, setMarket] = useState<MarketResponse | null>(null);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketQuery, setMarketQuery] = useState('');
  const [importWaiting, setImportWaiting] = useState(false);
  // Products board: which variant's listing copy we have, and which variants are saved (variant index → product id)
  const [copyIndex, setCopyIndex] = useState<number | null>(null);
  const [savedIds, setSavedIds] = useState<Record<number, string>>({});
  const savedIdsRef = useRef<Record<number, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    // Hydrate saved preferences after mount (localStorage is browser-only)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHasGemini(!!getSavedKeys().gemini);
    const prefill = new URLSearchParams(window.location.search).get('url');
    if (prefill) setUrl(prefill);
    setUseLiveFx(localStorage.getItem(FX_KEY) !== 'false');
    try {
      const saved = localStorage.getItem(ASSUMPTIONS_KEY);
      if (saved) setAssumptions({ ...DEFAULT_ASSUMPTIONS, ...JSON.parse(saved) });
    } catch {
      // ignore
    }
  }, []);

  const updateAssumption = (k: keyof CostAssumptions, v: number) => {
    const next = { ...assumptions, [k]: v };
    setAssumptions(next);
    localStorage.setItem(ASSUMPTIONS_KEY, JSON.stringify(next));
  };

  // Live rate from the server overrides the saved ¥/$ unless the user turned it off
  const effectiveAssumptions = useMemo(
    () => (useLiveFx && data?.liveFx ? { ...assumptions, cnyPerUsd: data.liveFx.cnyPerUsd } : assumptions),
    [assumptions, useLiveFx, data]
  );

  // Recompute profit + ranking live whenever the user corrects a price or an assumption
  const variants: LaunchVariant[] = useMemo(() => {
    if (!data) return [];
    return data.variants
      .map((v) => {
        const e = edits[v.index] || {};
        const priceCny = e.priceCny ?? v.priceCny;
        const retailUsd = e.retailUsd ?? v.retailUsd;
        const economics = computeEconomics(priceCny, v.weightKg, retailUsd, effectiveAssumptions);
        return {
          ...v,
          priceCny,
          retailUsd,
          priceIsEstimate: v.priceIsEstimate && e.priceCny === undefined,
          economics,
          score: rankScore(economics, v.demandScore),
        };
      })
      .sort((a, b) => b.score - a.score);
  }, [data, edits, effectiveAssumptions]);

  const current = variants.find((v) => v.index === selected) || variants[0];

  const runMarket = async (query: string, rankedVariants: LaunchVariant[]): Promise<MarketResponse | null> => {
    if (!query.trim()) return null;
    setMarketLoading(true);
    try {
      const k = getSavedKeys();
      const res = await fetch('/api/research/market', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query,
          variantQueries: rankedVariants
            .slice(0, 5)
            .filter((v) => v.searchQuery)
            .map((v) => ({ index: v.index, query: v.searchQuery })),
          keys: { gemini: k.gemini, etsy: k.etsy, ebayClientId: k.ebayClientId, ebayClientSecret: k.ebayClientSecret },
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || 'Market check failed');
      setMarket(j);
      return j;
    } catch (e) {
      setMarket(null);
      setError({ message: e instanceof Error ? e.message : String(e) });
      return null;
    } finally {
      setMarketLoading(false);
    }
  };

  const generateCopy = async (v: LaunchVariant, d: LaunchResponse, m: MarketResponse | null = market) => {
    setCopyLoading(true);
    setCopyError(null);
    const etsy = m?.etsy.status === 'ok' ? m.etsy.data : null;
    try {
      const res = await fetch('/api/listing/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          productTitle: d.listing.title,
          variantName: v.nameEn,
          color: v.color,
          productType: d.productType,
          attributes: d.listing.attributes,
          imageUrl: v.imageUrl,
          geminiApiKey: getSavedKeys().gemini,
          competitorTags: etsy?.topTags,
          marketPriceBand: etsy?.price ? `$${etsy.price.p25}–$${etsy.price.p75} (median $${etsy.price.median})` : undefined,
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || 'Listing generation failed');
      setCopy(j);
      setCopyIndex(v.index);
      // Already on the Products board? Keep its listing in sync.
      const savedId = savedIdsRef.current[v.index];
      if (savedId) {
        await saveProduct({
          id: savedId,
          name: v.nameEn,
          listing: { title: j.title, tags: j.tags, description: j.description, materials: j.materials, altText: j.altText },
        });
      }
    } catch (e) {
      setCopyError(e instanceof Error ? e.message : String(e));
    } finally {
      setCopyLoading(false);
    }
  };

  const analyze = async (importedPage?: Imported1688Page) => {
    // Data pasted from the bookmark's clipboard fallback
    let imported = importedPage;
    if (!imported && pasted.trim().startsWith('{')) {
      try {
        const j = JSON.parse(pasted);
        if (j?.type === IMPORT_MESSAGE && j.page?.url) imported = j.page;
      } catch {
        // not JSON: treat as normal pasted text
      }
    }
    if (imported) {
      // Stay under the 4.5 MB request limit: the raw HTML is only a backup source
      if (imported.html && JSON.stringify(imported).length > 4_000_000) imported = { ...imported, html: undefined };
      setUrl(imported.url);
    } else if (!url.trim() && !pasted.trim()) {
      setError({ message: 'Paste a 1688 product link first.' });
      return;
    }
    setLoading(true);
    setError(null);
    setData(null);
    setEdits({});
    setCopy(null);
    setCopyIndex(null);
    setCopyError(null);
    setMarket(null);
    setSavedIds({});
    savedIdsRef.current = {};
    try {
      const res = await fetch('/api/research/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: imported ? undefined : url.trim() || undefined,
          pastedText: imported ? undefined : pasted.trim() || undefined,
          imported,
          geminiApiKey: getSavedKeys().gemini,
          assumptions,
          useLiveFx,
        }),
      });
      const text = await res.text();
      let j: LaunchResponse & { error?: string; hint?: string; code?: string };
      try {
        j = JSON.parse(text);
      } catch {
        throw new Error(res.status === 504 ? 'The analysis timed out. Try again.' : `Server error ${res.status}`);
      }
      if (!res.ok) {
        setError({ message: j.error || 'Analysis failed', hint: j.hint, code: j.code });
        if (j.hint && j.code !== 'BLOCKED' && j.code !== 'NETWORK') setShowPaste(true);
        return;
      }
      setData(j);
      const winner = j.variants[0];
      setSelected(winner?.index ?? null);
      setMarketQuery(j.searchQuery);
      setLoading(false);
      // Market check first, so the listing writer can use real competitor tags
      const m = await runMarket(j.searchQuery, j.variants);
      if (winner && j.aiModel) generateCopy(winner, j, m);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e) });
    } finally {
      setLoading(false);
    }
  };

  // "Send to RavidStudio" bookmark: the 1688 tab posts its page data to /research?import=1
  const analyzeRef = useRef(analyze);
  useEffect(() => {
    analyzeRef.current = analyze;
  });
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has('import')) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setImportWaiting(true);
    const onMsg = (e: MessageEvent) => {
      let host = '';
      try {
        host = new URL(e.origin).hostname;
      } catch {
        return;
      }
      if (host !== '1688.com' && !host.endsWith('.1688.com')) return;
      if (e.data?.type !== IMPORT_MESSAGE || typeof e.data.page?.url !== 'string') return;
      (e.source as Window | null)?.postMessage({ type: IMPORT_ACK }, e.origin);
      window.removeEventListener('message', onMsg);
      window.history.replaceState(null, '', '/research');
      setImportWaiting(false);
      analyzeRef.current(e.data.page as Imported1688Page);
    };
    window.addEventListener('message', onMsg);
    const fallback = setTimeout(() => setShowPaste(true), 6000);
    return () => {
      window.removeEventListener('message', onMsg);
      clearTimeout(fallback);
    };
  }, []);

  const marketByIndex = useMemo(() => {
    const map = new Map<number, { totalListings: number; medianUsd: number | null }>();
    if (market?.variants.status === 'ok') for (const v of market.variants.data) map.set(v.index, v);
    return map;
  }, [market]);

  const doCopy = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopied(id);
    setTimeout(() => setCopied(null), 1500);
  };

  /** Save (or update) the chosen variant on the Products board with today's numbers, market data and listing. */
  const saveToProducts = async (v: LaunchVariant): Promise<string | null> => {
    if (!data) return null;
    setSaving(true);
    try {
      const etsy = market?.etsy.status === 'ok' ? market.etsy.data : null;
      const etsyVariant = marketByIndex.get(v.index);
      const rec = await saveProduct({
        id: savedIdsRef.current[v.index],
        name: v.nameEn,
        supplierTitle: data.listing.title,
        variantName: v.name,
        color: v.color,
        productType: data.productType,
        sourceUrl: data.listing.sourceUrl || (url.trim() || undefined),
        thumbUrl: v.imageUrl || data.listing.images[0],
        supplierImages: data.listing.images,
        priceCny: v.priceCny,
        weightKg: v.weightKg,
        retailUsd: v.retailUsd,
        economics: {
          landedCostUsd: v.economics.landedCostUsd,
          netProfitUsd: v.economics.netProfitUsd,
          marginPct: v.economics.marginPct,
          breakEvenPriceUsd: v.economics.breakEvenPriceUsd,
        },
        market: market
          ? {
              query: market.query,
              etsyListings: etsyVariant?.totalListings ?? etsy?.totalListings,
              etsyMedianUsd: etsyVariant?.medianUsd ?? etsy?.price?.median ?? null,
              trend: market.trends.status === 'ok' ? market.trends.data.direction : undefined,
            }
          : undefined,
        listing:
          copy && copyIndex === v.index
            ? { title: copy.title, tags: copy.tags, description: copy.description, materials: copy.materials, altText: copy.altText }
            : undefined,
      });
      savedIdsRef.current = { ...savedIdsRef.current, [v.index]: rec.id };
      setSavedIds(savedIdsRef.current);
      return rec.id;
    } catch (e) {
      setError({ message: `Could not save to Products: ${e instanceof Error ? e.message : e}` });
      return null;
    } finally {
      setSaving(false);
    }
  };

  const sendToStudio = async () => {
    if (!data || !current) return;
    // Making photos means we're selling it: put it on the board so the photos have a home
    const productId = await saveToProducts(current);
    const urls = [current.imageUrl, ...data.listing.images].filter((u): u is string => !!u);
    const images = [...new Set(urls)].slice(0, 8).map((u) => ({ url: u }));
    const keep = [current.nameEn, current.color && `${current.color} color`, data.productType].filter(Boolean).join(', ');
    sessionStorage.setItem(STUDIO_HANDOFF_KEY, JSON.stringify({ title: current.nameEn, keep, images, productId }));
    router.push('/studio');
  };

  const visible = showAll ? variants : variants.slice(0, 8);

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-5">
      {/* Header */}
      <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 tracking-tight">Product Launcher</h1>
          <p className="text-xs sm:text-sm text-gray-600 mt-1">
            Paste a 1688 link → we rank every variant by profit and US demand → get the Etsy listing → make store photos.
          </p>
        </div>
        <span
          className={`text-xs font-bold px-3 py-1.5 rounded-xl border flex items-center gap-1.5 ${
            hasGemini ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          {hasGemini ? 'Gemini key saved' : 'No Gemini key in Settings (server key used if set)'}
        </span>
      </div>

      {/* Input */}
      <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm space-y-3">
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !loading && analyze()}
            placeholder="https://detail.1688.com/offer/123456789.html"
            className="flex-1 px-4 py-3 text-sm rounded-xl border border-gray-300 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 font-mono"
          />
          <button
            onClick={() => analyze()}
            disabled={loading}
            className="px-6 py-3 text-sm font-bold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl flex items-center justify-center gap-2"
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            {loading ? 'Analyzing…' : 'Find best variant'}
          </button>
        </div>
        <div className="flex flex-wrap gap-4 text-xs">
          <button onClick={() => setShowPaste(!showPaste)} className="font-semibold text-gray-600 hover:text-gray-900 flex items-center gap-1">
            {showPaste ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />} Paste listing text instead
          </button>
          <button onClick={() => setShowCosts(!showCosts)} className="font-semibold text-gray-600 hover:text-gray-900 flex items-center gap-1">
            <Sliders className="w-3.5 h-3.5" /> Cost assumptions
          </button>
        </div>
        <ImportBookmarklet />
        {importWaiting && (
          <p className="text-xs p-2 rounded-lg bg-blue-50 border border-blue-200 text-blue-900 flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Waiting for the product from your 1688 tab… If nothing happens in a few seconds, press Ctrl+V in the box below and click Find best
            variant.
          </p>
        )}
        {showPaste && (
          <textarea
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            rows={6}
            placeholder={'Product title on the first line, then one variant per line with its price, e.g.\n抹茶碗 樱花粉 ¥24.5\n抹茶套装 7件套 ¥52'}
            className="w-full px-3.5 py-2.5 text-xs rounded-xl border border-gray-300 font-mono"
          />
        )}
        {showCosts && (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 p-3 bg-gray-50 rounded-xl border border-gray-100">
            {ASSUMPTION_FIELDS.map(([k, label]) => (
              <label key={k} className="text-[11px] text-gray-600 space-y-1">
                <span className="block font-semibold">{label}</span>
                <input
                  type="number"
                  step="0.1"
                  value={assumptions[k]}
                  onChange={(e) => updateAssumption(k, Number(e.target.value))}
                  className="w-full px-2 py-1.5 rounded-lg border border-gray-200 bg-white text-xs"
                />
              </label>
            ))}
            <label className="col-span-full flex items-center gap-2 text-[11px] text-gray-700">
              <input
                type="checkbox"
                checked={useLiveFx}
                onChange={(e) => {
                  setUseLiveFx(e.target.checked);
                  localStorage.setItem(FX_KEY, String(e.target.checked));
                }}
              />
              Use today’s live exchange rate (free feed){data?.liveFx ? ` — currently ¥${data.liveFx.cnyPerUsd} per $1` : ''}. Untick to use your agent’s rate above.
            </label>
            <p className="col-span-full text-[11px] text-gray-500">
              Etsy fees are built in (6.5% transaction, 3% + $0.25 processing, $0.20 listing). Replace shipping/tariff with your forwarder’s real numbers. Saved in this browser.
            </p>
          </div>
        )}
      </div>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-2xl text-sm text-red-900 flex gap-2">
          <AlertCircle className="w-5 h-5 flex-shrink-0" />
          <div>
            <p className="font-semibold">{error.message}</p>
            {error.hint && <p className="text-xs mt-1 text-red-800">{error.hint}</p>}
            {(error.code === 'BLOCKED' || error.code === 'NETWORK') && (
              <div className="mt-3 text-gray-800">
                <ImportBookmarklet defaultOpen />
              </div>
            )}
          </div>
        </div>
      )}

      {loading && (
        <div className="p-6 bg-white border border-gray-200 rounded-2xl text-sm text-gray-600 flex items-center gap-3">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
          Reading the 1688 listing, looking at every variant photo, and calculating profit… (15–40 s)
        </div>
      )}

      {data && current && (
        <>
          {/* Product summary */}
          <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm flex flex-col md:flex-row gap-4">
            {data.listing.images[0] && (
              <img src={proxied(data.listing.images[0])} alt="" className="w-28 h-28 object-cover rounded-xl border border-gray-100 flex-shrink-0" />
            )}
            <div className="space-y-1.5 min-w-0">
              <p className="text-xs text-gray-500 truncate">{data.listing.title}</p>
              <p className="text-base font-bold text-gray-900">{data.productType || 'Product'}</p>
              {data.summary && <p className="text-sm text-gray-700">{data.summary}</p>}
              {data.targetBuyer && <p className="text-xs text-gray-500">Buyer: {data.targetBuyer}</p>}
              <p className="text-xs text-gray-500">
                1688 price ¥{data.listing.priceMinCny ?? '?'}–{data.listing.priceMaxCny ?? '?'} · {data.listing.variants.length} variants
                {data.listing.soldCount !== null && ` · ${data.listing.soldCount} sold on 1688`}
                {data.aiModel && ` · analysed by ${data.aiModel}`}
                {data.listing.sourceUrl && (
                  <a href={data.listing.sourceUrl} target="_blank" rel="noopener noreferrer" className="ml-2 text-emerald-700 inline-flex items-center gap-0.5">
                    open on 1688 <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </p>
            </div>
          </div>

          <MarketPanel
            market={market}
            loading={marketLoading}
            query={marketQuery}
            onQueryChange={setMarketQuery}
            onRecheck={() => runMarket(marketQuery, variants)}
          />

          {data.warnings.map((w) => (
            <div key={w} className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 flex gap-2">
              <AlertCircle className="w-4 h-4 flex-shrink-0" /> {w}
            </div>
          ))}

          {/* Ranked variants */}
          <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
            <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
              <h2 className="text-sm font-bold text-gray-900 flex items-center gap-2">
                <Trophy className="w-4 h-4 text-amber-500" /> Variants ranked (profit + US demand)
              </h2>
              <span className="text-[11px] text-gray-500">Tap a row to choose it · edit ¥ / $ to correct</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-gray-50 text-gray-500 text-[11px] uppercase">
                  <tr>
                    <th className="text-left px-3 py-2">#</th>
                    <th className="text-left px-3 py-2">Variant</th>
                    <th className="text-right px-3 py-2">1688 ¥</th>
                    <th className="text-right px-3 py-2">Landed $</th>
                    <th className="text-right px-3 py-2">Sell $</th>
                    <th className="text-right px-3 py-2">Profit</th>
                    <th className="text-right px-3 py-2">Margin</th>
                    <th className="text-right px-3 py-2">Demand</th>
                    <th className="text-right px-3 py-2" title="Competing Etsy listings for this variant's search (median price)">Etsy comp.</th>
                    <th className="text-right px-3 py-2">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((v, i) => {
                    const isSel = v.index === current.index;
                    const loss = v.economics.netProfitUsd <= 0;
                    return (
                      <tr
                        key={v.index}
                        onClick={() => {
                          if (v.index !== current.index) {
                            setSelected(v.index);
                            setCopy(null);
                          }
                        }}
                        className={`border-t border-gray-100 cursor-pointer ${isSel ? 'bg-emerald-50' : 'hover:bg-gray-50'}`}
                      >
                        <td className="px-3 py-2 font-bold text-gray-700">{i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : i + 1}</td>
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-2 min-w-[220px]">
                            {v.imageUrl && <img src={proxied(v.imageUrl)} alt="" className="w-10 h-10 rounded-lg object-cover border border-gray-100" loading="lazy" />}
                            <div className="min-w-0">
                              <p className="font-semibold text-gray-900 truncate">{v.nameEn}</p>
                              <p className="text-[10px] text-gray-400 truncate">{v.name}</p>
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="number"
                            step="0.5"
                            value={v.priceCny}
                            onChange={(e) => setEdits((p) => ({ ...p, [v.index]: { ...p[v.index], priceCny: Number(e.target.value) } }))}
                            className="w-16 px-1.5 py-1 text-right rounded border border-gray-200"
                          />
                          {v.priceIsEstimate && <span className="block text-[9px] text-amber-600">est.</span>}
                        </td>
                        <td className="px-3 py-2 text-right text-gray-600">{usd(v.economics.landedCostUsd)}</td>
                        <td className="px-3 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="number"
                            step="1"
                            value={v.retailUsd}
                            onChange={(e) => setEdits((p) => ({ ...p, [v.index]: { ...p[v.index], retailUsd: Number(e.target.value) } }))}
                            className="w-16 px-1.5 py-1 text-right rounded border border-gray-200"
                          />
                        </td>
                        <td className={`px-3 py-2 text-right font-bold ${loss ? 'text-red-600' : 'text-emerald-700'}`}>{usd(v.economics.netProfitUsd)}</td>
                        <td className={`px-3 py-2 text-right ${loss ? 'text-red-600' : 'text-gray-700'}`}>{v.economics.marginPct}%</td>
                        <td className="px-3 py-2 text-right text-gray-700">{v.demandScore ?? '—'}</td>
                        <td className="px-3 py-2 text-right text-gray-600" title={v.searchQuery}>
                          {marketByIndex.get(v.index) ? (
                            <>
                              {marketByIndex.get(v.index)!.totalListings.toLocaleString()}
                              {marketByIndex.get(v.index)!.medianUsd !== null && (
                                <span className="block text-[10px] text-gray-400">med ${marketByIndex.get(v.index)!.medianUsd}</span>
                              )}
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-bold text-gray-900">{v.score}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {variants.length > 8 && (
              <button onClick={() => setShowAll(!showAll)} className="w-full py-2 text-xs font-semibold text-gray-600 hover:bg-gray-50 border-t border-gray-100">
                {showAll ? 'Show top 8' : `Show all ${variants.length} variants`}
              </button>
            )}
          </div>

          {/* Chosen variant: why + listing + photos */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm space-y-3">
              {current.imageUrl && <img src={proxied(current.imageUrl)} alt="" className="w-full aspect-square object-cover rounded-xl border border-gray-100" />}
              <p className="font-bold text-gray-900">{current.nameEn}</p>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="p-2 bg-gray-50 rounded-lg">Profit/unit<br /><b>{usd(current.economics.netProfitUsd)}</b></div>
                <div className="p-2 bg-gray-50 rounded-lg">Break-even<br /><b>{usd(current.economics.breakEvenPriceUsd)}</b></div>
                <div className="p-2 bg-gray-50 rounded-lg">Etsy fees<br /><b>{usd(current.economics.etsyFeesUsd)}</b></div>
                <div className="p-2 bg-gray-50 rounded-lg">ROI<br /><b>{current.economics.roiPct}%</b></div>
              </div>
              {(() => {
                const median =
                  marketByIndex.get(current.index)?.medianUsd ??
                  (market?.etsy.status === 'ok' ? market.etsy.data.price?.median ?? null : null);
                if (!median) return null;
                const at = computeEconomics(current.priceCny, current.weightKg, median, effectiveAssumptions);
                return (
                  <button
                    onClick={() => setEdits((p) => ({ ...p, [current.index]: { ...p[current.index], retailUsd: median } }))}
                    className="w-full text-left text-xs p-2 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                  >
                    Set price to Etsy median <b>${median}</b> → profit {usd(at.netProfitUsd)} ({at.marginPct}%)
                  </button>
                );
              })()}
              {current.reasons.length > 0 && (
                <ul className="text-xs text-gray-700 list-disc pl-4 space-y-1">
                  {current.reasons.map((r) => <li key={r}>{r}</li>)}
                </ul>
              )}
              {current.risks.length > 0 && (
                <ul className="text-xs text-amber-800 list-disc pl-4 space-y-1">
                  {current.risks.map((r) => <li key={r}>{r}</li>)}
                </ul>
              )}
              <div className="flex gap-2">
                <button
                  onClick={() => saveToProducts(current)}
                  disabled={saving}
                  className={`flex-1 py-2.5 text-sm font-bold rounded-xl border flex items-center justify-center gap-2 disabled:opacity-60 ${
                    savedIds[current.index]
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                      : 'border-gray-300 bg-white text-gray-900 hover:bg-gray-50'
                  }`}
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <KanbanSquare className="w-4 h-4" />}
                  {savedIds[current.index] ? 'Saved · update' : 'Save to Products'}
                </button>
                <button
                  onClick={sendToStudio}
                  disabled={saving}
                  className="flex-1 py-2.5 text-sm font-bold bg-gray-900 hover:bg-gray-800 text-white rounded-xl flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  <Camera className="w-4 h-4" /> Make store photos
                </button>
              </div>
              {savedIds[current.index] && (
                <Link href="/products" className="block text-center text-xs font-semibold text-emerald-700 hover:underline">
                  Open the Products board →
                </Link>
              )}
            </div>

            <div className="lg:col-span-2 bg-white rounded-2xl border border-gray-200 p-5 shadow-sm space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-gray-900">Etsy listing</h2>
                <button
                  onClick={() => generateCopy(current, data)}
                  disabled={copyLoading}
                  className="text-xs font-semibold px-3 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-50 flex items-center gap-1.5 disabled:opacity-60"
                >
                  {copyLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  {copy ? 'Regenerate' : 'Write listing'}
                </button>
              </div>
              {copyError && <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">{copyError}</p>}
              {copyLoading && !copy && <p className="text-xs text-gray-500">Writing title, tags and description…</p>}
              {copy && (
                <>
                  <Field label={`Title (${copy.title.length}/140)`} onCopy={() => doCopy(copy.title, 'title')} copied={copied === 'title'}>
                    <p className="text-sm text-gray-900">{copy.title}</p>
                  </Field>
                  <Field label={`Tags (${copy.tags.length}/13)`} onCopy={() => doCopy(copy.tags.join(', '), 'tags')} copied={copied === 'tags'}>
                    <div className="flex flex-wrap gap-1.5">
                      {copy.tags.map((t) => (
                        <span key={t} className="text-[11px] px-2 py-1 bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-lg">
                          {t}
                        </span>
                      ))}
                    </div>
                  </Field>
                  <Field label="Description" onCopy={() => doCopy(copy.description, 'desc')} copied={copied === 'desc'}>
                    <pre className="text-xs text-gray-800 whitespace-pre-wrap font-sans leading-relaxed">{copy.description}</pre>
                  </Field>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Materials" onCopy={() => doCopy(copy.materials.join(', '), 'mat')} copied={copied === 'mat'}>
                      <p className="text-xs text-gray-800">{copy.materials.join(', ')}</p>
                    </Field>
                    <Field label="Photo alt text" onCopy={() => doCopy(copy.altText, 'alt')} copied={copied === 'alt'}>
                      <p className="text-xs text-gray-800">{copy.altText}</p>
                    </Field>
                  </div>
                </>
              )}
              {!copy && !copyLoading && !copyError && <p className="text-xs text-gray-500">Click “Write listing” to generate the title, 13 tags and description for this variant.</p>}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Field({ label, children, onCopy, copied }: { label: string; children: React.ReactNode; onCopy: () => void; copied: boolean }) {
  return (
    <div className="p-3 bg-gray-50 rounded-xl border border-gray-100 space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-bold text-gray-500 uppercase">{label}</span>
        <button onClick={onCopy} className="text-[11px] font-semibold text-gray-600 hover:text-gray-900 flex items-center gap-1">
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />} {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {children}
    </div>
  );
}
