'use client';

import type { MarketResponse } from '@/app/api/research/market/route';

export type { MarketResponse };

type AnySource = { status: 'ok'; data: unknown } | { status: 'error'; message: string } | { status: 'skipped'; message: string };

function SourceNote({ s }: { s: AnySource }) {
  if (s.status === 'ok') return null;
  return (
    <p className={`text-xs ${s.status === 'error' ? 'text-red-600' : 'text-gray-500'}`}>
      {s.status === 'error' ? 'Error: ' : ''}
      {s.message}
    </p>
  );
}

const money = (n: number | undefined | null) => (n === undefined || n === null ? '—' : `$${n.toFixed(2)}`);

const DIRECTION: Record<string, string> = {
  rising: 'bg-emerald-100 text-emerald-800',
  stable: 'bg-blue-100 text-blue-800',
  declining: 'bg-red-100 text-red-800',
  unclear: 'bg-gray-100 text-gray-700',
};

export function MarketPanel({
  market,
  loading,
  query,
  onQueryChange,
  onRecheck,
}: {
  market: MarketResponse | null;
  loading: boolean;
  query: string;
  onQueryChange: (q: string) => void;
  onRecheck: () => void;
}) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold text-gray-900 mr-2">Market check</h2>
        <input
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="What US buyers search, e.g. matcha tea set"
          className="flex-1 min-w-[200px] border border-gray-300 rounded-lg px-3 py-1.5 text-sm"
        />
        <button
          onClick={onRecheck}
          disabled={loading || !query.trim()}
          className="px-3 py-1.5 rounded-lg bg-gray-900 text-white text-sm disabled:opacity-50"
        >
          {loading ? 'Checking…' : 'Re-check market'}
        </button>
      </div>
      <p className="text-[11px] text-gray-500">Free sources: Etsy Open API, eBay Browse API, Gemini with Google Search.</p>

      {loading && !market && <p className="text-sm text-gray-500">Checking Etsy, eBay and Google…</p>}

      {market && (
        <div className="grid gap-4 lg:grid-cols-3">
          {/* Etsy */}
          <div className="rounded-lg border border-orange-200 bg-orange-50/40 p-3 space-y-2">
            <h3 className="font-medium text-orange-900">Etsy competition</h3>
            <SourceNote s={market.etsy} />
            {market.etsy.status === 'ok' && (
              <>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <div className="text-[11px] text-gray-500">Competing listings</div>
                    <div className="font-semibold">{market.etsy.data.totalListings.toLocaleString()}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-gray-500">Median price</div>
                    <div className="font-semibold">{money(market.etsy.data.price?.median)}</div>
                  </div>
                  <div className="col-span-2">
                    <div className="text-[11px] text-gray-500">Typical range (middle 50%)</div>
                    <div>
                      {money(market.etsy.data.price?.p25)} – {money(market.etsy.data.price?.p75)}
                    </div>
                  </div>
                </div>
                {market.etsy.data.competitors.length > 0 && (
                  <div>
                    <div className="text-[11px] text-gray-500 mb-1">Top competitors</div>
                    <ul className="space-y-1 max-h-56 overflow-auto">
                      {market.etsy.data.competitors.map((c) => (
                        <li key={c.listingId} className="text-xs">
                          <a href={c.url} target="_blank" rel="noreferrer" className="text-blue-700 hover:underline line-clamp-1">
                            {c.title}
                          </a>
                          <span className="text-gray-600">
                            {money(c.priceUsd)} · ♥ {c.favorites}
                            {c.shopName ? ` · ${c.shopName}` : ''}
                            {c.shopUnitsSold !== undefined ? ` · ${c.shopUnitsSold.toLocaleString()} shop sales` : ''}
                            {c.shopRating ? ` · ★${c.shopRating.toFixed(1)}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {market.etsy.data.topTags.length > 0 && (
                  <div>
                    <div className="text-[11px] text-gray-500 mb-1">Tags competitors use most</div>
                    <div className="flex flex-wrap gap-1">
                      {market.etsy.data.topTags.slice(0, 18).map((t) => (
                        <span key={t.tag} className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-orange-200">
                          {t.tag} <span className="text-gray-400">×{t.count}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* eBay */}
          <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-3 space-y-2">
            <h3 className="font-medium text-blue-900">eBay price check</h3>
            <SourceNote s={market.ebay} />
            {market.ebay.status === 'ok' && (
              <>
                <div className="grid grid-cols-2 gap-2 text-sm">
                  <div>
                    <div className="text-[11px] text-gray-500">New, fixed-price listings</div>
                    <div className="font-semibold">{market.ebay.data.totalListings.toLocaleString()}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-gray-500">Median price</div>
                    <div className="font-semibold">{money(market.ebay.data.price?.median)}</div>
                  </div>
                  <div className="col-span-2">
                    <div className="text-[11px] text-gray-500">Typical range</div>
                    <div>
                      {money(market.ebay.data.price?.p25)} – {money(market.ebay.data.price?.p75)}
                    </div>
                  </div>
                </div>
                <ul className="space-y-1">
                  {market.ebay.data.samples.map((s) => (
                    <li key={s.url} className="text-xs">
                      <a href={s.url} target="_blank" rel="noreferrer" className="text-blue-700 hover:underline line-clamp-1">
                        {s.title}
                      </a>
                      <span className="text-gray-600">{money(s.priceUsd)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>

          {/* Trends */}
          <div className="rounded-lg border border-purple-200 bg-purple-50/40 p-3 space-y-2">
            <h3 className="font-medium text-purple-900">Trend & buyer research</h3>
            <SourceNote s={market.trends} />
            {market.trends.status === 'ok' && (
              <>
                <div className="flex items-center gap-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${DIRECTION[market.trends.data.direction] || DIRECTION.unclear}`}>
                    {market.trends.data.direction}
                  </span>
                  {market.trends.data.peakMonths.length > 0 && (
                    <span className="text-xs text-gray-600">Peaks: {market.trends.data.peakMonths.join(', ')}</span>
                  )}
                </div>
                <p className="text-sm text-gray-800">{market.trends.data.summary}</p>
                {market.trends.data.buyerInsights.length > 0 && (
                  <ul className="list-disc pl-4 text-xs text-gray-700 space-y-0.5">
                    {market.trends.data.buyerInsights.map((b, i) => (
                      <li key={i}>{b}</li>
                    ))}
                  </ul>
                )}
                {market.trends.data.pricePointsSeen.length > 0 && (
                  <p className="text-xs text-gray-600">Prices seen online: {market.trends.data.pricePointsSeen.join(', ')}</p>
                )}
                {market.trends.data.risks.length > 0 && (
                  <p className="text-xs text-amber-800">Risks: {market.trends.data.risks.join('; ')}</p>
                )}
                {market.trends.data.sources.length > 0 && (
                  <div className="text-[11px] text-gray-500">
                    Sources:{' '}
                    {market.trends.data.sources.slice(0, 5).map((s, i) => (
                      <a key={i} href={s.url} target="_blank" rel="noreferrer" className="text-blue-700 hover:underline mr-2">
                        {s.title || new URL(s.url).hostname}
                      </a>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
