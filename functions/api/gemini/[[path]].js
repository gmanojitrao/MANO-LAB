// /api/gemini/v1beta/models/<model>:generateContent
// Forwards Gemini requests using keys stored as a Cloudflare secret (GEMINI_API_KEYS),
// so the keys never reach the browser. Only signed-in, allowed users can use it.
import { apiError, getSession, isSameOrigin } from '../../_lib/auth.js';
import { accessFor, recordActivity } from '../../_lib/access.js';

const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const ALLOWED_PATH = /^v1beta\/models\/gemini-[a-z0-9.\-]+:(generateContent|countTokens)$/;
const MAX_BODY_BYTES = 40 * 1024 * 1024; // inline audio chunks are far smaller than this

function serverKeys(env) {
  return String(env.GEMINI_API_KEYS || env.GEMINI_API_KEY || '')
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

export async function onRequestPost({ request, env, params, waitUntil }) {
  if (!isSameOrigin(request)) return apiError('Cross-origin request refused', 403);

  const session = await getSession(request, env);
  if (!session) return apiError('Sign in with Google to use the built-in AI keys, or add your own key in Settings.', 401);
  if (!(await accessFor(session.email, env)).ai) return apiError('Your account is not allowed to use the built-in AI keys. Add your own key in Settings.', 403);
  if (waitUntil) waitUntil(recordActivity(session.email, 'ai', env, session.name));

  const path = Array.isArray(params.path) ? params.path.join('/') : String(params.path || '');
  if (!ALLOWED_PATH.test(path)) return apiError('Unsupported Gemini endpoint', 404);

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) return apiError('Request too large', 413);
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return apiError('Request too large', 413);

  const keys = serverKeys(env);
  if (keys.length === 0) return apiError('Built-in AI keys are not configured on the server.', 503);

  // Spread load across keys; on a rate limit move on to the next key.
  const start = Math.floor(Math.random() * keys.length);
  let last;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[(start + i) % keys.length];
    last = await fetch(`${GEMINI_ORIGIN}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body,
    });
    const retryable = last.status === 429 || last.status === 503;
    if (!retryable || i === keys.length - 1) break;
    await last.body?.cancel();
  }

  return new Response(last.body, {
    status: last.status,
    headers: {
      'content-type': last.headers.get('content-type') || 'application/json',
      'cache-control': 'no-store',
    },
  });
}
