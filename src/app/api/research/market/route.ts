/**
 * POST /api/research/market — live market check from every free source, in parallel:
 *   Etsy Open API (competition, prices, competitor tags, shop units sold)
 *   eBay Browse API (independent US price check)
 *   Gemini + Google Search (trend direction, seasonality, buyer insights, with sources)
 * Each source reports its own status, so a missing key or outage never breaks the others.
 */
import { NextRequest, NextResponse } from 'next/server';
import { etsyMarket, etsyQuickCheck, resolveEtsyKey, type EtsyMarket } from '@/lib/market/etsy';
import { ebayMarket, resolveEbayCreds, type EbayMarket } from '@/lib/market/ebay';
import { trendSnapshot, type TrendSnapshot } from '@/lib/market/trends';
import { resolveGeminiKey, explainGeminiError } from '@/lib/ai/gemini-client';

export const maxDuration = 60;

type Source<T> = { status: 'ok'; data: T } | { status: 'error'; message: string } | { status: 'skipped'; message: string };

export interface MarketResponse {
  query: string;
  etsy: Source<EtsyMarket>;
  ebay: Source<EbayMarket>;
  trends: Source<TrendSnapshot & { model: string }>;
  variants: Source<Array<{ index: number; query: string; totalListings: number; medianUsd: number | null }>>;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const query = String(body?.query || '').trim().slice(0, 120);
  if (!query) return NextResponse.json({ error: 'Enter what buyers would search for, e.g. "matcha tea set".' }, { status: 400 });

  const keys = body?.keys || {};
  const etsyKey = resolveEtsyKey(keys.etsy);
  const ebay = resolveEbayCreds(keys.ebayClientId, keys.ebayClientSecret);
  const gemini = resolveGeminiKey(keys.gemini);
  const variantQueries: Array<{ index: number; query: string }> = Array.isArray(body?.variantQueries)
    ? body.variantQueries.slice(0, 5).filter((v: { query?: string }) => typeof v?.query === 'string' && v.query.trim())
    : [];

  const noEtsy = { status: 'skipped' as const, message: 'Add a free Etsy API key in Settings to see real Etsy competition and prices.' };

  const [etsyR, ebayR, trendR, variantsR] = await Promise.allSettled([
    etsyKey ? etsyMarket(query, etsyKey) : Promise.reject(noEtsy),
    ebay ? ebayMarket(query, ebay.id, ebay.secret) : Promise.reject({ status: 'skipped', message: 'Add free eBay developer keys in Settings for a second US price check.' }),
    gemini ? trendSnapshot(query, gemini) : Promise.reject({ status: 'skipped', message: 'Add a Gemini key to research trends with Google Search.' }),
    etsyKey && variantQueries.length
      ? Promise.all(variantQueries.map(async (v) => ({ index: v.index, ...(await etsyQuickCheck(v.query, etsyKey)) })))
      : Promise.reject(etsyKey ? { status: 'skipped', message: 'No variants to check.' } : noEtsy),
  ]);

  function wrap<T>(r: PromiseSettledResult<T>, explain = errMsg): Source<T> {
    if (r.status === 'fulfilled') return { status: 'ok', data: r.value };
    const reason = r.reason as { status?: string; message?: string };
    if (reason && reason.status === 'skipped') return { status: 'skipped', message: String(reason.message) };
    return { status: 'error', message: explain(r.reason) };
  }

  const trends: MarketResponse['trends'] =
    trendR.status === 'fulfilled'
      ? { status: 'ok', data: { ...trendR.value.data, model: trendR.value.model } }
      : (wrap(trendR, (e) => explainGeminiError(e).message) as MarketResponse['trends']);

  const response: MarketResponse = {
    query,
    etsy: wrap(etsyR),
    ebay: wrap(ebayR),
    trends,
    variants: wrap(variantsR),
  };
  return NextResponse.json(response);
}
