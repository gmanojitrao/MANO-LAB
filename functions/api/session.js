// /api/session
//   GET    -> who is signed in (server truth) and what they may use
//   POST   -> { credential: <Google ID token> } : verify with Google, set session cookie
//   DELETE -> sign out (clear cookie)
import {
  apiError,
  clearSessionCookie,
  createSessionCookie,
  getSession,
  isOwner,
  isSameOrigin,
  json,
  sessionSecret,
  verifyGoogleIdToken,
} from '../_lib/auth.js';
import { APP_LINKS, accessFor, recordActivity, recordSignIn } from '../_lib/access.js';

// Only what this account may use is sent; nothing about features it cannot open.
async function describe(email, env) {
  const a = await accessFor(email, env);
  const gemini = a.ai && !!String(env.GEMINI_API_KEYS || env.GEMINI_API_KEY || '').trim();
  const groq = a.ai && !!String(env.GROQ_API_KEYS || env.GROQ_API_KEY || '').trim();
  const out = {
    signedIn: !!email,
    email: email || null,
    owner: isOwner(email, env),
    ai: gemini,
    providers: { gemini, groq },
  };
  if (a.corner) {
    out.corner = true;
    out.door = '/apps/field-notes/'; // where the hidden door leads (sent only to approved accounts)
  }
  const apps = ['doclens', 'slides', 'story'].filter((k) => a[k]);
  if (apps.length) {
    out.apps = apps;
    out.appLinks = apps.map((k) => ({ key: k, ...APP_LINKS[k] }));
  }
  return out;
}

export async function onRequestGet({ request, env, waitUntil }) {
  const session = await getSession(request, env);
  if (session && waitUntil) waitUntil(recordActivity(session.email, 'visit', env, session.name));
  return json(await describe(session && session.email, env));
}

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) return apiError('Cross-origin request refused', 403);
  if (!sessionSecret(env)) return apiError('Server sign-in is not configured yet (SESSION_SECRET missing)', 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return apiError('Expected JSON body', 400);
  }

  let identity;
  try {
    identity = await verifyGoogleIdToken(body && body.credential, env);
  } catch (e) {
    return apiError(`Google sign-in could not be verified: ${e.message}`, 401);
  }

  const cookie = await createSessionCookie(identity, env);
  try {
    await recordSignIn(identity, env);
  } catch (e) {
    console.warn('Could not record sign-in', e && e.message);
  }
  return json(await describe(identity.email, env), 200, { 'set-cookie': cookie });
}

export async function onRequestDelete({ request }) {
  if (!isSameOrigin(request)) return apiError('Cross-origin request refused', 403);
  return json({ signedIn: false }, 200, { 'set-cookie': clearSessionCookie() });
}
