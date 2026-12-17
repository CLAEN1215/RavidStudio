// POST /api/pipeline/[id]/photos — upload one finished studio photo (multipart: file, photoId, name)
import { NextRequest, NextResponse } from 'next/server';
import { addSharedPhoto, sharedConfigured, SharedStoreError } from '@/lib/products/server';

export const dynamic = 'force-dynamic';

const MAX_BYTES = 4 * 1024 * 1024; // stays under Vercel's 4.5 MB request limit

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!sharedConfigured()) return NextResponse.json({ error: 'Shared storage is not configured on this server.' }, { status: 501 });
  try {
    const { id } = await params;
    const form = await req.formData();
    const file = form.get('file');
    if (!(file instanceof Blob) || !file.type.startsWith('image/')) return NextResponse.json({ error: 'Send an image file.' }, { status: 400 });
    if (file.size > MAX_BYTES) return NextResponse.json({ error: 'Photo is larger than 4 MB.' }, { status: 413 });
    const rec = await addSharedPhoto(id, String(form.get('photoId') || ''), String(form.get('name') || 'photo'), file);
    return NextResponse.json(rec);
  } catch (err) {
    const e = err instanceof SharedStoreError ? err : new SharedStoreError(String(err));
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
}
