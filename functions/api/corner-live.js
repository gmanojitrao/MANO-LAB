// /api/corner-live : WebSocket into the hidden corner's meeting room (workers/corner-relay).
// Only approved accounts get in; everyone else gets the same 404 as a missing page.
// The room learns who you are from the server-checked session, so names and emails can't be faked.
import { getSession, isSameOrigin } from '../_lib/auth.js';
import { accessFor } from '../_lib/access.js';

const notFound = () => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  const access = await accessFor(session && session.email, env);
  if (!access.corner) return notFound();
  if (!isSameOrigin(request)) return new Response('Cross-origin connection refused', { status: 403 });
  if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
  if (!env.CORNER) return new Response('The corner room is not connected yet', { status: 503 });

  const headers = new Headers();
  headers.set('Upgrade', 'websocket');
  for (const h of ['Sec-WebSocket-Key', 'Sec-WebSocket-Version', 'Sec-WebSocket-Extensions', 'Sec-WebSocket-Protocol']) {
    const v = request.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set('x-corner-email', session.email);
  headers.set('x-corner-name', session.name || session.email.split('@')[0]);
  // Preview copies of the site get their own room, so tests never mix with the live corner
  const live = !env.CF_PAGES_BRANCH || env.CF_PAGES_BRANCH === 'main';
  const room = env.CORNER.get(env.CORNER.idFromName(live ? 'corner-v1' : 'preview-' + env.CF_PAGES_BRANCH));
  return room.fetch(new Request('https://corner.room/connect', { headers }));
}
