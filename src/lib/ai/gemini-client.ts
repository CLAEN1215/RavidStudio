/**
 * Shared Gemini client (server-side only).
 *
 * Why this exists: the app previously hardcoded `gemini-1.5-flash` (shut down) and
 * `gemini-2.5-flash` (deprecated Dec 2026, silently rerouted to a smaller model), and
 * swallowed every error — so AI features "didn't work" with no explanation.
 *
 * - Model comes from GEMINI_MODEL, else the `gemini-flash-latest` alias, with fallbacks
 *   tried automatically if a model id is retired (404 / NOT_FOUND).
 * - Errors are mapped to plain-English messages the UI can show.
 */
import { GoogleGenAI, type Part, type Schema, type Tool } from '@google/genai';

const FALLBACK_MODELS = ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];

export function resolveGeminiKey(override?: string | null): string | null {
  const key = (override || '').trim() || process.env.GEMINI_API_KEY || '';
  return key ? key : null;
}

function modelCandidates(): string[] {
  const configured = process.env.GEMINI_MODEL?.trim();
  return [...new Set([configured, ...FALLBACK_MODELS].filter(Boolean) as string[])];
}

export class GeminiError extends Error {
  constructor(message: string, public status: number = 502) {
    super(message);
  }
}

/** Turn SDK/HTTP errors into something a shop owner can act on. */
export function explainGeminiError(err: unknown): GeminiError {
  if (err instanceof GeminiError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (lower.includes('api_key_invalid') || lower.includes('api key not valid') || lower.includes('invalid api key')) {
    return new GeminiError('Gemini rejected the API key. Create a new key at aistudio.google.com/app/apikey and paste it in Settings.', 401);
  }
  if (lower.includes('permission') || lower.includes('403')) {
    return new GeminiError('This Gemini key has no access to the model (403). Make sure the Generative Language API is enabled for the key’s Google project.', 403);
  }
  if (lower.includes('quota') || lower.includes('resource_exhausted') || lower.includes('429')) {
    return new GeminiError('Gemini quota/rate limit reached (429). Wait a minute, or enable billing on the Google AI Studio project for higher limits.', 429);
  }
  if (lower.includes('503') || lower.includes('unavailable') || lower.includes('high demand') || lower.includes('overloaded')) {
    return new GeminiError('Google’s Gemini servers are overloaded right now (all backup models were busy too). This is temporary — try again in a few minutes.', 503);
  }
  if (lower.includes('location') && lower.includes('not supported')) {
    return new GeminiError('Gemini API is not available in the region this server runs in. Deploy to a US region (e.g. Vercel iad1).', 451);
  }
  return new GeminiError(`Gemini request failed: ${raw.slice(0, 300)}`);
}

/** Overloaded / temporarily down / per-model rate limit: another model (or a retry) may well work. */
function isTransient(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('500') ||
    msg.includes('internal') ||
    msg.includes('deadline') ||
    msg.includes('429') ||
    msg.includes('resource_exhausted')
  );
}

function isModelMissing(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('not_found') || msg.includes('404') || msg.includes('is not found') || msg.includes('not supported for generatecontent');
}

/** Parse model JSON output, tolerating code fences. */
function parseJson<T>(text: string): T {
  const clean = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    return JSON.parse(clean) as T;
  } catch {
    throw new GeminiError('Gemini returned an incomplete answer (output was cut off). Try again, or reduce the number of variants.');
  }
}

export interface GenerateJsonArgs {
  apiKey: string;
  parts: Part[];
  schema: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
  /** e.g. [{ googleSearch: {} }] — grounding with Google Search (Gemini 3+ supports it with JSON output) */
  tools?: Tool[];
}

export async function generateJson<T>({ apiKey, parts, schema, temperature = 0.3, maxOutputTokens = 16384, tools }: GenerateJsonArgs): Promise<{ data: T; model: string }> {
  const ai = new GoogleGenAI({ apiKey });
  let lastErr: unknown = null;
  // Try each model; if they were all busy, wait briefly and give the first one more chance.
  const models = modelCandidates();
  const attempts = [...models, models[0]];

  for (let i = 0; i < attempts.length; i++) {
    const model = attempts[i];
    if (i === models.length && isTransient(lastErr)) await new Promise((r) => setTimeout(r, 2500));
    else if (i === models.length) break;
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts }],
        config: {
          responseMimeType: 'application/json',
          responseSchema: schema as Schema,
          temperature,
          // Generous cap: thinking tokens count against this on current Flash models,
          // which is what truncated the old 2,500-token responses mid-JSON.
          maxOutputTokens,
          ...(tools ? { tools } : {}),
        },
      });
      const text = response.text ?? '';
      if (!text) throw new GeminiError('Gemini returned an empty response (possibly blocked by safety filters).');
      return { data: parseJson<T>(text), model };
    } catch (err) {
      lastErr = err;
      if (isModelMissing(err) || isTransient(err)) {
        console.warn(`[gemini] model ${model} failed (${err instanceof Error ? err.message.slice(0, 80) : err}), trying next`);
        continue;
      }
      throw explainGeminiError(err);
    }
  }
  throw explainGeminiError(lastErr ?? new Error('No Gemini model available'));
}

/** Cheap call used by the Settings "Test connection" button. */
export async function pingGemini(apiKey: string): Promise<string> {
  const { model } = await generateJson<{ ok: boolean }>({
    apiKey,
    parts: [{ text: 'Reply with {"ok": true}' }],
    schema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] },
    maxOutputTokens: 256,
  });
  return model;
}
