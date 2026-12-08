// GET /api/image-proxy?url=<alicdn image> — lets the browser display/process 1688 photos
// (alicdn blocks cross-origin canvas use and hotlinking). Restricted to alicdn.com only.
import { NextRequest, NextResponse } from 'next/server';
import { fetchSupplierImage, isAlicdn } from '@/lib/sourcing/fetch-1688';

export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get('url') || '';
  if (!isAlicdn(url)) {
    return NextResponse.json({ error: 'Only alicdn.com images are allowed.' }, { status: 400 });
  }
  try {
    const buf = await fetchSupplierImage(url);
    const type = /\.png(\?|$)/i.test(url) ? 'image/png' : /\.webp(\?|$)/i.test(url) ? 'image/webp' : 'image/jpeg';
    return new NextResponse(new Uint8Array(buf), {
      headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' },
    });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Fetch failed' }, { status: 502 });
  }
}
