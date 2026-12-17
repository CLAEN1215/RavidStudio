// GET /api/pipeline — shared Products board (Supabase). { shared: false } when the server has no database configured.
import { NextResponse } from 'next/server';
import { listShared, sharedConfigured, SharedStoreError } from '@/lib/products/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  if (!sharedConfigured()) return NextResponse.json({ shared: false });
  try {
    return NextResponse.json({ shared: true, products: await listShared() });
  } catch (err) {
    const e = err instanceof SharedStoreError ? err : new SharedStoreError(String(err));
    return NextResponse.json({ shared: true, error: e.message }, { status: e.status });
  }
}
