// /api/corner  GET -> the hidden corner's private room details, only for approved accounts.
// Everyone else gets the same 404 as any missing page, so the corner's existence is not revealed.
import { deriveSecret, getSession, json } from '../_lib/auth.js';
import { accessFor } from '../_lib/access.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  const access = await accessFor(session && session.email, env);
  if (!access.corner) return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  // The peer-to-peer room is encrypted with this key; only approved accounts ever receive it.
  // Changing "v1" (or SESSION_SECRET) moves everyone to a fresh room.
  const key = await deriveSecret('corner-room:v1', env);
  return json({
    room: 'r-' + key.slice(0, 16),
    key: key.slice(16),
    me: { email: session.email, name: session.name || session.email.split('@')[0], owner: access.owner },
  });
}
