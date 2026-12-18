// Server-side identity for MANO-LAB (Cloudflare Pages Functions).
// A Google ID token is verified once at /api/session; the server then issues its own
// signed, HttpOnly session cookie. Nothing here can be faked from the browser.

const DEFAULT_OWNER_EMAIL = 'gmanojitr@gmail.com';
const DEFAULT_GOOGLE_CLIENT_ID = '641612906961-0udfabvsrp1g8vto9uq9qvntd6jaa3er.apps.googleusercontent.com';
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

export const SESSION_COOKIE = '__Host-mano_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function ownerEmail(env) {
  return (env.OWNER_EMAIL || DEFAULT_OWNER_EMAIL).trim().toLowerCase();
}

function emailList(value) {
  return String(value || '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isOwner(email, env) {
  return !!email && email === ownerEmail(env);
}

// Who may use the server-side Gemini keys: the owner, plus AI_ALLOWED_EMAILS
// (comma separated; "*" allows any signed-in Google account).
export function canUseAI(email, env) {
  if (!email) return false;
  if (isOwner(email, env)) return true;
  const allowed = emailList(env.AI_ALLOWED_EMAILS);
  return allowed.includes('*') || allowed.includes(email);
}

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export function apiError(message, status) {
  return json({ error: { code: status, message } }, status);
}

// Same-origin check for state-changing requests (defence in depth on top of SameSite cookies).
export function isSameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true; // same-origin fetches without Origin (older browsers); cookie is SameSite=Lax anyway
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

// ---------- base64url helpers ----------
function b64urlToBytes(s) {
  let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = '';
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- Google ID token verification ----------
let certCache = { keys: null, expires: 0 };

async function googleKeys(forceRefresh = false) {
  if (!forceRefresh && certCache.keys && Date.now() < certCache.expires) return certCache.keys;
  const res = await fetch(GOOGLE_CERTS_URL, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!res.ok) throw new Error('Could not load Google signing keys');
  const body = await res.json();
  certCache = { keys: body.keys || [], expires: Date.now() + 60 * 60 * 1000 };
  return certCache.keys;
}

export async function verifyGoogleIdToken(token, env) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const [h, p, s] = parts;
  const header = JSON.parse(dec.decode(b64urlToBytes(h)));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Unsupported token');

  let jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Unknown signing key');

  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(s), enc.encode(`${h}.${p}`));
  if (!valid) throw new Error('Bad signature');

  const claims = JSON.parse(dec.decode(b64urlToBytes(p)));
  const now = Math.floor(Date.now() / 1000);
  const clientId = env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
  if (!GOOGLE_ISSUERS.includes(claims.iss)) throw new Error('Wrong issuer');
  if (claims.aud !== clientId) throw new Error('Wrong audience');
  if (typeof claims.exp !== 'number' || claims.exp + 60 < now) throw new Error('Token expired');
  if (!claims.email || claims.email_verified !== true) throw new Error('Email not verified');

  return {
    email: String(claims.email).toLowerCase(),
    name: claims.name || '',
    picture: claims.picture || '',
    sub: claims.sub,
  };
}

// ---------- signed session cookie ----------
async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export function sessionSecret(env) {
  const secret = env.SESSION_SECRET || '';
  return secret.length >= 32 ? secret : null;
}

export async function createSessionCookie(identity, env) {
  const secret = sessionSecret(env);
  if (!secret) throw new Error('SESSION_SECRET is not configured');
  const payload = bytesToB64url(
    enc.encode(JSON.stringify({ e: identity.email, n: identity.name, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS }))
  );
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(payload));
  const value = `${payload}.${bytesToB64url(sig)}`;
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${SESSION_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

function readCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

// Returns { email, name } for a valid session, otherwise null.
export async function getSession(request, env) {
  const secret = sessionSecret(env);
  const raw = readCookie(request, SESSION_COOKIE);
  if (!secret || !raw) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), b64urlToBytes(sig), enc.encode(payload));
    if (!ok) return null;
    const data = JSON.parse(dec.decode(b64urlToBytes(payload)));
    if (!data.e || typeof data.exp !== 'number' || data.exp < Math.floor(Date.now() / 1000)) return null;
    return { email: data.e, name: data.n || '' };
  } catch {
    return null;
  }
}
