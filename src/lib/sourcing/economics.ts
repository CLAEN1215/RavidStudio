/**
 * Deterministic unit economics for a 1688 → Etsy US product.
 * Pure functions: safe to import in both server routes and client components, so the
 * research page can recompute instantly when the user corrects a price or assumption.
 *
 * Every number here is an ASSUMPTION the user can edit on the Research page. Defaults are
 * conservative starting points, not quotes — replace them with your forwarder's real rates.
 */

export interface CostAssumptions {
  cnyPerUsd: number; // exchange rate (¥ per $1)
  domesticShippingCny: number; // supplier → your agent/warehouse in China, per unit
  agentFeePct: number; // sourcing agent commission on product cost
  intlShippingBaseUsd: number; // per parcel handling
  intlShippingPerKgUsd: number; // air freight per kg, China → US
  packagingUsd: number; // your gift box / foam / insert card
  tariffPct: number; // US import duty on product value (China-origin). Check current rate.
  etsyListingFeeUsd: number; // $0.20 per listing/renewal
  etsyTransactionPct: number; // 6.5% of item price + shipping
  etsyProcessingPct: number; // 3% (US)
  etsyProcessingFixedUsd: number; // $0.25 (US)
  offsiteAdsPct: number; // 0 if not enrolled; 12–15% on attributed sales
  refundReservePct: number; // breakage / returns reserve
  shippingChargedUsd: number; // what the buyer pays for shipping (0 = free shipping)
}

export const DEFAULT_ASSUMPTIONS: CostAssumptions = {
  cnyPerUsd: 7.1,
  domesticShippingCny: 5,
  agentFeePct: 5,
  intlShippingBaseUsd: 3,
  intlShippingPerKgUsd: 9,
  packagingUsd: 1.5,
  tariffPct: 30,
  etsyListingFeeUsd: 0.2,
  etsyTransactionPct: 6.5,
  etsyProcessingPct: 3,
  etsyProcessingFixedUsd: 0.25,
  offsiteAdsPct: 0,
  refundReservePct: 3,
  shippingChargedUsd: 0,
};

export interface UnitEconomics {
  productCostUsd: number;
  landedCostUsd: number; // product + agent + domestic + intl + tariff + packaging
  etsyFeesUsd: number;
  reserveUsd: number;
  netProfitUsd: number;
  marginPct: number; // of revenue (price + shipping charged)
  roiPct: number; // profit / landed cost
  breakEvenPriceUsd: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function computeEconomics(priceCny: number, weightKg: number, retailUsd: number, a: CostAssumptions = DEFAULT_ASSUMPTIONS): UnitEconomics {
  const productCostUsd = priceCny / a.cnyPerUsd;
  const agentFee = productCostUsd * (a.agentFeePct / 100);
  const domestic = a.domesticShippingCny / a.cnyPerUsd;
  const intl = a.intlShippingBaseUsd + a.intlShippingPerKgUsd * Math.max(0.1, weightKg);
  const tariff = productCostUsd * (a.tariffPct / 100);
  const landed = productCostUsd + agentFee + domestic + intl + tariff + a.packagingUsd;

  const revenue = retailUsd + a.shippingChargedUsd;
  const variablePct = (a.etsyTransactionPct + a.etsyProcessingPct + a.offsiteAdsPct + a.refundReservePct) / 100;
  const etsyFees =
    revenue * ((a.etsyTransactionPct + a.etsyProcessingPct + a.offsiteAdsPct) / 100) + a.etsyProcessingFixedUsd + a.etsyListingFeeUsd;
  const reserve = revenue * (a.refundReservePct / 100);
  const net = revenue - landed - etsyFees - reserve;

  const fixed = landed + a.etsyProcessingFixedUsd + a.etsyListingFeeUsd;
  const breakEvenRevenue = fixed / Math.max(0.01, 1 - variablePct);

  return {
    productCostUsd: r2(productCostUsd),
    landedCostUsd: r2(landed),
    etsyFeesUsd: r2(etsyFees),
    reserveUsd: r2(reserve),
    netProfitUsd: r2(net),
    marginPct: revenue > 0 ? Math.round((net / revenue) * 1000) / 10 : 0,
    roiPct: landed > 0 ? Math.round((net / landed) * 1000) / 10 : 0,
    breakEvenPriceUsd: r2(Math.max(0, breakEvenRevenue - a.shippingChargedUsd)),
  };
}

/**
 * Final ranking score (0–100): profit matters most, demand/appeal from Gemini second.
 * Loss-making variants are capped so they can never be recommended.
 */
export function rankScore(econ: UnitEconomics, demandScore: number | null): number {
  const profitPts = Math.max(0, Math.min(1, econ.netProfitUsd / 25)) * 35; // $25+/unit = full marks
  const marginPts = Math.max(0, Math.min(1, econ.marginPct / 45)) * 20; // 45%+ margin = full marks
  const demandPts = ((demandScore ?? 50) / 100) * 45;
  const score = Math.round(profitPts + marginPts + demandPts);
  if (econ.netProfitUsd <= 0) return Math.min(score, 20);
  if (econ.marginPct < 15) return Math.min(score, 45);
  return score;
}
