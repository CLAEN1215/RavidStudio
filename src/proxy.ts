import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

/**
 * Basic-auth gate for the whole app (pages + API).
 *
 * Every API route uses the Supabase service-role key and accepts paid API keys,
 * so a public deployment without a gate lets anyone read/delete data and burn quota.
 * Set APP_PASSWORD (and optionally APP_USER, default "admin") in the deployment env
 * to enable. When APP_PASSWORD is unset the gate is off (local dev).
 */
export function proxy(request: NextRequest) {
  const password = process.env.APP_PASSWORD;
  if (!password) return NextResponse.next();

  const user = process.env.APP_USER || 'admin';
  const header = request.headers.get('authorization') || '';
  if (header.startsWith('Basic ')) {
    try {
      const [u, ...rest] = atob(header.slice(6)).split(':');
      if (u === user && rest.join(':') === password) return NextResponse.next();
    } catch {
      // fall through to 401
    }
  }

  return new NextResponse('Authentication required', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="RavidStudio", charset="UTF-8"' },
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
