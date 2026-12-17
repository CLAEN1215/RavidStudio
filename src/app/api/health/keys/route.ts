// POST /api/health/keys — "Test connection" for Settings. Tells the user exactly what works.
import { NextRequest, NextResponse } from 'next/server';
import { pingGemini, resolveGeminiKey, explainGeminiError } from '@/lib/ai/gemini-client';
import { pingEtsy, resolveEtsyKey } from '@/lib/market/etsy';
import { pingEbay, resolveEbayCreds } from '@/lib/market/ebay';
import { pingShared, sharedConfigured } from '@/lib/products/server';

export const maxDuration = 30;

interface KeyStatus {
  ok: boolean;
  message: string;
  source: 'settings' | 'server' | 'none';
}

async function checkShared(): Promise<KeyStatus> {
  if (!sharedConfigured()) {
    return { ok: false, source: 'none', message: 'Optional. Not connected, so each browser keeps its own Products board. See the README to share one board with the team.' };
  }
  try {
    const n = await pingShared();
    return { ok: true, source: 'server', message: `Shared Products board connected (${n} product${n === 1 ? '' : 's'}).` };
  } catch (err) {
    return { ok: false, source: 'server', message: err instanceof Error ? err.message : String(err) };
  }
}

async function checkGemini(override?: string): Promise<KeyStatus> {
  const key = resolveGeminiKey(override);
  const source = override?.trim() ? 'settings' : key ? 'server' : 'none';
  if (!key) return { ok: false, source, message: 'No Gemini key. Paste one from aistudio.google.com/app/apikey.' };
  try {
    const model = await pingGemini(key);
    return { ok: true, source, message: `Connected (model: ${model}).` };
  } catch (err) {
    return { ok: false, source, message: explainGeminiError(err).message };
  }
}

async function checkPhotoroom(override?: string): Promise<KeyStatus> {
  const key = (override || '').trim() || process.env.PHOTOROOM_API_KEY || '';
  const source = override?.trim() ? 'settings' : key ? 'server' : 'none';
  if (!key) return { ok: false, source, message: 'No Photoroom key. Studio will use the basic local cutout.' };
  if (key.startsWith('sandbox_')) {
    return { ok: true, source, message: 'Sandbox key: works for testing (up to 100/day) but every image gets a Photoroom watermark.' };
  }
  try {
    const res = await fetch('https://image-api.photoroom.com/v2/account', { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(10000) });
    if (res.status === 401 || res.status === 403) return { ok: false, source, message: 'Photoroom rejected this key. Copy it again from app.photoroom.com/api-dashboard.' };
    if (!res.ok) return { ok: false, source, message: `Photoroom account check failed (${res.status}).` };
    const data = (await res.json()) as { plan?: string; images?: { available?: number; subscription?: number } };
    const plan = data.plan || 'unknown';
    const left = data.images?.available;
    const isPlus = /plus|pro|enterprise|partner/i.test(plan);
    return {
      ok: true,
      source,
      message:
        `Connected — plan: ${plan}${left !== undefined ? `, ${left} images left` : ''}. ` +
        (isPlus
          ? 'Studio scenes with AI shadow + relight are enabled.'
          : 'This plan only includes background removal; upgrade to Plus for AI shadows/relighting on your store background.'),
    };
  } catch (err) {
    return { ok: false, source, message: `Could not reach Photoroom: ${err instanceof Error ? err.message : err}` };
  }
}

async function checkEtsy(override?: string): Promise<KeyStatus> {
  const key = resolveEtsyKey(override);
  const source = override?.trim() ? 'settings' : key ? 'server' : 'none';
  if (!key) return { ok: false, source, message: 'Optional. Free key from developers.etsy.com adds real Etsy competition, prices and tags.' };
  try {
    const count = await pingEtsy(key);
    return { ok: true, source, message: `Connected (test search found ${count.toLocaleString()} listings).` };
  } catch (err) {
    return { ok: false, source, message: err instanceof Error ? err.message : String(err) };
  }
}

async function checkEbay(id?: string, secret?: string): Promise<KeyStatus> {
  const creds = resolveEbayCreds(id, secret);
  const source = id?.trim() ? 'settings' : creds ? 'server' : 'none';
  if (!creds) return { ok: false, source, message: 'Optional. Free App ID + Cert ID from developer.ebay.com adds a second US price check.' };
  try {
    await pingEbay(creds.id, creds.secret);
    return { ok: true, source, message: 'Connected.' };
  } catch (err) {
    return { ok: false, source, message: err instanceof Error ? err.message : String(err) };
  }
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as {
    geminiApiKey?: string;
    photoroomApiKey?: string;
    etsyApiKey?: string;
    ebayClientId?: string;
    ebayClientSecret?: string;
  };
  const [gemini, photoroom, etsy, ebay, database] = await Promise.all([
    checkGemini(body.geminiApiKey),
    checkPhotoroom(body.photoroomApiKey),
    checkEtsy(body.etsyApiKey),
    checkEbay(body.ebayClientId, body.ebayClientSecret),
    checkShared(),
  ]);
  return NextResponse.json({ gemini, photoroom, etsy, ebay, database, login: !!process.env.APP_PASSWORD });
}
