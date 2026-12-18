// /api/session
//   GET    -> who is signed in (server truth) and what they may use
//   POST   -> { credential: <Google ID token> } : verify with Google, set session cookie
//   DELETE -> sign out (clear cookie)
import {
  apiError,
  canUseAI,
  clearSessionCookie,
  createSessionCookie,
  getSession,
  isOwner,
  isSameOrigin,
  json,
  sessionSecret,
  verifyGoogleIdToken,
} from '../_lib/auth.js';

function describe(email, env) {
  const allowed = canUseAI(email, env);
  const gemini = allowed && !!String(env.GEMINI_API_KEYS || env.GEMINI_API_KEY || '').trim();
  const groq = allowed && !!String(env.GROQ_API_KEYS || env.GROQ_API_KEY || '').trim();
  return {
    signedIn: !!email,
    email: email || null,
    owner: isOwner(email, env),
    ai: gemini,
    providers: { gemini, groq },
  };
}

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  return json(describe(session && session.email, env));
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
  return json(describe(identity.email, env), 200, { 'set-cookie': cookie });
}

export async function onRequestDelete({ request }) {
  if (!isSameOrigin(request)) return apiError('Cross-origin request refused', 403);
  return json({ signedIn: false }, 200, { 'set-cookie': clearSessionCookie() });
}
