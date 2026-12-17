// GET / PUT / DELETE /api/pipeline/[id] — one product on the shared Products board
import { NextRequest, NextResponse } from 'next/server';
import { deleteShared, getShared, putShared, sharedConfigured, SharedStoreError, type StoredProduct } from '@/lib/products/server';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ id: string }>;
}

function fail(err: unknown) {
  const e = err instanceof SharedStoreError ? err : new SharedStoreError(String(err));
  return NextResponse.json({ error: e.message }, { status: e.status });
}

const notShared = () => NextResponse.json({ error: 'Shared storage is not configured on this server.' }, { status: 501 });

export async function GET(_req: NextRequest, { params }: RouteParams) {
  if (!sharedConfigured()) return notShared();
  try {
    const { id } = await params;
    const p = await getShared(id);
    return p ? NextResponse.json(p) : NextResponse.json({ error: 'Not found' }, { status: 404 });
  } catch (err) {
    return fail(err);
  }
}

export async function PUT(req: NextRequest, { params }: RouteParams) {
  if (!sharedConfigured()) return notShared();
  try {
    const { id } = await params;
    const body = (await req.json().catch(() => null)) as StoredProduct | null;
    if (!body || body.id !== id) return NextResponse.json({ error: 'Product id mismatch.' }, { status: 400 });
    return NextResponse.json(await putShared(body));
  } catch (err) {
    return fail(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteParams) {
  if (!sharedConfigured()) return notShared();
  try {
    const { id } = await params;
    await deleteShared(id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return fail(err);
  }
}
