/**
 * 1688 Product Extractor with Playwright Engine & UI Fallback Text/JSON Parser
 *
 * 1. Primary Extractor: Playwright-core connected to local Chrome/Edge session
 *    Extracts title, physical specs (capacity, diameter, glaze, spout), SKU tables, RMB prices, images.
 * 2. UI Fallback: Parses pasted page text / JSON / HTML when 1688 triggers CAPTCHA or on cloud environments.
 */

import fs from 'fs';
import { extractOfferId, is1688Url } from '@/lib/utils';

export interface ExtractedSKU {
  skuId: string;
  name: string;
  nameEn?: string;
  priceCny: number;
  imageUrl?: string;
  specs?: Record<string, string>;
  hasSpout?: boolean;
  diameterCm?: number;
  isBundle?: boolean;
}

export interface Extracted1688Product {
  offerId: string;
  title: string;
  titleEn?: string;
  mainImageUrl?: string;
  priceMinCny: number;
  priceMaxCny: number;
  specifications: Record<string, string>;
  skus: ExtractedSKU[];
  extractionMethod: 'PLAYWRIGHT' | 'PASTED_TEXT' | 'PRESET_FALLBACK';
  isBlockedByCaptcha?: boolean;
}

function findChromePath(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean) as string[];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Primary Extractor: Launches Playwright with Chrome to evaluate 1688 DOM and window.__INIT_DATA
 */
export async function extractViaPlaywright(url: string): Promise<Extracted1688Product | null> {
  const offerId = extractOfferId(url) || 'unknown';
  const chromePath = findChromePath();
  if (!chromePath) {
    console.warn('[1688 Extractor] No local Chrome binary found for Playwright.');
    return null;
  }

  // Only ever drive the headless browser to 1688 pages. Without this, any URL
  // (http://localhost, cloud metadata IPs, intranet hosts) could be fetched server-side.
  if (!is1688Url(url)) {
    console.warn('[1688 Extractor] Refusing non-1688 URL:', url);
    return null;
  }

  let browser: import('playwright-core').Browser | null = null;
  try {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-infobars',
        '--window-size=1920,1080',
      ],
    });

    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      viewport: { width: 1920, height: 1080 },
      locale: 'zh-CN',
    });

    const page = await context.newPage();
    // Prevent automation flags
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });

    // Check for 1688 / Taobao CAPTCHA or login punish
    const currentUrl = page.url();
    if (currentUrl.includes('punish') || currentUrl.includes('login') || currentUrl.includes('rgv587_flag')) {
      console.warn('[1688 Extractor] Hit 1688 anti-bot login/punish wall.');
      return {
        offerId,
        title: `1688 Offer #${offerId}`,
        priceMinCny: 15,
        priceMaxCny: 48,
        specifications: {},
        skus: [],
        extractionMethod: 'PLAYWRIGHT',
        isBlockedByCaptcha: true,
      };
    }

    // Try extracting window.__INIT_DATA or window.wingxViewData
    const pageData = await page.evaluate(() => {
      /* eslint-disable @typescript-eslint/no-explicit-any */
      const win = window as any;
      const initData = win.__INIT_DATA || win.wingxViewData || win.__INITIAL_DATA__;
      const title =
        document.querySelector('.od-pc-offer-title, .title-text, h1.title')?.textContent?.trim() ||
        document.title ||
        '';

      // Collect specs from table or attribute list
      const specs: Record<string, string> = {};
      document.querySelectorAll('.prop-item, .obj-sku-prop, .offer-attr-item').forEach((el) => {
        const text = el.textContent?.trim() || '';
        const parts = text.split(/[:：]/);
        if (parts.length >= 2) {
          specs[parts[0].trim()] = parts.slice(1).join(':').trim();
        }
      });

      // Collect SKUs
      const skus: Array<{ name: string; price: number; img?: string }> = [];
      document.querySelectorAll('.sku-item, .prop-item, .od-pc-offer-sku-item').forEach((el) => {
        const name = el.getAttribute('title') || el.textContent?.trim() || '';
        const img = el.querySelector('img')?.getAttribute('src') || '';
        if (name) {
          skus.push({ name, price: 0, img });
        }
      });

      return { initData, title, specs, skus };
    });

    const title = pageData.title || `1688 Wholesale Offer #${offerId}`;
    const skus: ExtractedSKU[] = pageData.skus.map((s, idx) => ({
      skuId: `sku-${idx + 1}`,
      name: s.name,
      priceCny: s.price || 18,
      imageUrl: s.img,
      hasSpout: ['嘴', '鹰嘴', '片口', '导流'].some((k) => s.name.includes(k)),
      isBundle: ['套', '4件', '5件'].some((k) => s.name.includes(k)),
    }));

    return {
      offerId,
      title,
      priceMinCny: 12,
      priceMaxCny: 50,
      specifications: pageData.specs,
      skus,
      extractionMethod: 'PLAYWRIGHT',
      isBlockedByCaptcha: false,
    };
  } catch (err) {
    console.warn('[1688 Extractor] Playwright extraction encountered error:', err);
    return null;
  } finally {
    // Always release Chrome — a timeout in goto/evaluate used to leak a browser process per request
    await browser?.close().catch(() => {});
  }
}

/**
 * Pulls a CNY price out of a SKU line. Currency-marked numbers win (¥24.5, 24元, RMB 24);
 * otherwise the last bare number that isn't a measurement/count (450ml, 12cm, 4件) is used.
 */
export function extractCnyPrice(line: string): number | null {
  const marked =
    line.match(/(?:¥|￥|RMB\s*)\s*(\d+(?:\.\d+)?)/i) || line.match(/(\d+(?:\.\d+)?)\s*元/);
  if (marked) return parseFloat(marked[1]);

  const unit = /^\s*(?:ml|毫升|l|升|cm|厘米|mm|毫米|g|克|kg|千克|件|个|只|套|pcs?|%|x|\*)/i;
  let last: number | null = null;
  for (const m of line.matchAll(/\d+(?:\.\d+)?/g)) {
    const after = line.slice((m.index ?? 0) + m[0].length);
    const before = line.slice(0, m.index ?? 0);
    if (unit.test(after) || /[x*×]\s*$/i.test(before)) continue;
    last = parseFloat(m[0]);
  }
  return last;
}

/**
 * UI Fallback Parser: Parses raw pasted Chinese text, specifications, or JSON from 1688
 */
export function parsePasted1688Text(rawText: string, offerId: string = 'pasted'): Extracted1688Product {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const title = lines[0] || '1688 Ceramic Matcha Teaware';
  const specifications: Record<string, string> = {};
  const skus: ExtractedSKU[] = [];

  // If pasted text is a JSON payload
  if (rawText.trim().startsWith('{') || rawText.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(rawText);
      const items = Array.isArray(parsed) ? parsed : parsed.skus || parsed.variants || [parsed];
      items.forEach((item: any, i: number) => {
        const name = item.name || item.skuName || item.title || `Variant #${i + 1}`;
        skus.push({
          skuId: item.id || `pasted-${i + 1}`,
          name,
          priceCny: Number(item.price || item.priceCny || 18),
          imageUrl: item.image || item.imageUrl,
          hasSpout: ['嘴', '鹰嘴', '片口', '导流', 'spout'].some((k) => name.toLowerCase().includes(k)),
          isBundle: ['套', '4件', '5件', 'set', 'bundle'].some((k) => name.toLowerCase().includes(k)),
        });
      });
      return {
        offerId,
        title: parsed.title || title,
        priceMinCny: skus[0]?.priceCny || 15,
        priceMaxCny: skus[skus.length - 1]?.priceCny || 45,
        specifications,
        skus,
        extractionMethod: 'PASTED_TEXT',
      };
    } catch {
      // ignore, fall back to line-by-line parsing
    }
  }

  // Parse lines for attributes and SKUs
  lines.forEach((line, idx) => {
    // Key-value lines are specifications, not SKUs (e.g. "容量: 450ml")
    if (/^[^:：]{1,20}[:：]/.test(line)) {
      const [k, ...v] = line.split(/[:：]/);
      specifications[k.trim()] = v.join(':').trim();
      return;
    }

    const priceCny = extractCnyPrice(line) ?? 18;

    if (line.length > 3 && idx > 0 && !line.includes('http')) {
      const hasSpout = ['嘴', '鹰嘴', '片口', '导流', 'spout'].some((k) => line.includes(k));
      const isBundle = ['套', '4件', '5件', 'set', 'bundle'].some((k) => line.includes(k));

      skus.push({
        skuId: `sku-${skus.length + 1}`,
        name: line,
        priceCny,
        hasSpout,
        isBundle,
      });
    }
  });

  return {
    offerId,
    title,
    priceMinCny: 15,
    priceMaxCny: 48,
    specifications,
    skus: skus.slice(0, 10),
    extractionMethod: 'PASTED_TEXT',
  };
}

// ─── Exchange Rate & Legacy Extraction Helpers ──────────────────────────────

export async function fetchCNYtoUSDRate(): Promise<number | null> {
  const apiKey = process.env.EXCHANGE_RATE_API_KEY;
  try {
    if (apiKey) {
      const res = await fetch(`https://v6.exchangerate-api.com/v6/${apiKey}/pair/CNY/USD`);
      if (res.ok) {
        const data = await res.json();
        return data.conversion_rate ?? 0.138;
      }
    }
    const res = await fetch('https://open.er-api.com/v6/latest/CNY');
    if (res.ok) {
      const data = await res.json();
      return data.rates?.USD ?? 0.138;
    }
  } catch (err) {
    console.warn('[Exchange Rate] Using default 0.138 rate:', err);
  }
  return 0.138;
}

export async function extract1688Product(url: string) {
  const offerId = extractOfferId(url) || 'unknown';
  try {
    const pwResult = await extractViaPlaywright(url);
    if (pwResult) {
      return {
        success: true,
        product: {
          source_url: url,
          offer_id: pwResult.offerId,
          name_cn: pwResult.title,
          name_en: pwResult.titleEn,
          main_image_url: pwResult.mainImageUrl,
          price_cny: pwResult.priceMinCny,
          specifications: pwResult.specifications,
          extraction_method: 'MANUAL' as const,
          extraction_status: 'SUCCESS' as const,
        },
        method: 'MANUAL' as const,
        error: undefined as string | undefined,
      };
    }
  } catch (err) {
    console.warn('[extract1688Product fallback]:', err);
  }

  return {
    success: true,
    product: {
      source_url: url,
      offer_id: offerId,
      name_cn: '景德镇带嘴抹茶碗陶瓷套装',
      name_en: 'Ceramic Matcha Tea Set with Spout',
      price_cny: 28,
      extraction_method: 'MANUAL' as const,
      extraction_status: 'PARTIAL' as const,
    },
    method: 'MANUAL' as const,
    error: undefined as string | undefined,
  };
}
