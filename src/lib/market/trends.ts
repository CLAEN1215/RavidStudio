/**
 * Market trend snapshot using Gemini with Google Search grounding (uses the existing Gemini key;
 * no separate API). Google Trends has no free official API, so this searches the live web instead.
 * Sources are requested inside the JSON because grounding metadata can come back empty with JSON output.
 */
import { generateJson } from '@/lib/ai/gemini-client';

export interface TrendSnapshot {
  direction: 'rising' | 'stable' | 'declining' | 'unclear';
  summary: string;
  peakMonths: string[];
  buyerInsights: string[];
  pricePointsSeen: string[];
  risks: string[];
  sources: Array<{ title: string; url: string }>;
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    direction: { type: 'STRING', enum: ['rising', 'stable', 'declining', 'unclear'] },
    summary: { type: 'STRING' },
    peakMonths: { type: 'ARRAY', items: { type: 'STRING' } },
    buyerInsights: { type: 'ARRAY', items: { type: 'STRING' } },
    pricePointsSeen: { type: 'ARRAY', items: { type: 'STRING' } },
    risks: { type: 'ARRAY', items: { type: 'STRING' } },
    sources: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: { title: { type: 'STRING' }, url: { type: 'STRING' } }, required: ['title', 'url'] },
    },
  },
  required: ['direction', 'summary', 'peakMonths', 'buyerInsights', 'pricePointsSeen', 'risks', 'sources'],
};

export async function trendSnapshot(productQuery: string, apiKey: string): Promise<{ data: TrendSnapshot; model: string }> {
  const today = new Date().toISOString().slice(0, 10);
  const prompt = `Today is ${today}. Use Google Search to research current US consumer demand for: "${productQuery}".
Look at recent (last 12 months) evidence: Etsy/Amazon bestseller pages, TikTok/Pinterest/Instagram trend coverage, gift guides, news, Google Trends write-ups.
Return:
- direction: is US interest rising, stable or declining (use "unclear" if evidence is thin — do not guess)
- summary: 2 sentences
- peakMonths: months when demand peaks (e.g. "November", "December" for gifting)
- buyerInsights: 3–5 concrete things US buyers want or complain about (colors, sizes, sets, gift-readiness)
- pricePointsSeen: 2–4 typical US retail prices you actually found, with where (e.g. "$45–60 on Etsy gift sets")
- risks: 0–3 (saturation, seasonality, fragile shipping, trademark terms)
- sources: the 3–6 web pages you relied on (real URLs from the search results only)`;
  return generateJson<TrendSnapshot>({
    apiKey,
    parts: [{ text: prompt }],
    schema: SCHEMA,
    temperature: 0.2,
    maxOutputTokens: 8192,
    tools: [{ googleSearch: {} }],
  });
}
