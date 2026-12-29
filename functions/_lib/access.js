// Who may use what on MANO-LAB. The owner edits this from the access page (/console/),
// signed in with the owner Gmail. Stored in Cloudflare KV (binding ACCESS), so changes
// apply without a redeploy (KV can take up to a minute to reach every Cloudflare location).
//
// KV keys:
//   "people"        -> { "<email>": { perms: { corner, ai, doclens, slides, story }, blocked, note, addedAt, updatedAt } }
//   "settings"      -> { aiForEveryone: true }
//   "seen:<email>"  -> { name, picture, first, last }   (every Google sign-in, so the owner can approve people)
import { isOwner, ownerEmail } from './auth.js';

export const PERMISSIONS = {
  corner: { label: 'Hidden corner', help: 'Chat, games and watch parties with the other approved people' },
  ai: { label: 'Built-in AI', help: 'Transcription Studio and other apps using the server Gemini / Groq keys' },
  doclens: { label: 'DocLens', help: 'Private document reader' },
  slides: { label: 'SlideCraft', help: 'Private slide studio' },
  story: { label: 'Visual Story Studio', help: 'Private animation studio (in development)' },
};
export const PERMISSION_KEYS = Object.keys(PERMISSIONS);

// Menu links for private apps, sent only to accounts that may open them
export const APP_LINKS = {
  doclens: { label: 'DocLens', url: '/apps/dossier-reader/', icon: '📖' },
  slides: { label: 'SlideCraft', url: '/apps/slide-deck/', icon: '📽️' },
  story: { label: 'Visual Story Studio', url: '/apps/visual-story-generator/', icon: '🎬' },
};

const DEFAULT_SETTINGS = { aiForEveryone: true };

function emailList(value) {
  return String(value || '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : '';
}

async function readJSON(env, key, fallback) {
  if (!env.ACCESS) return fallback;
  try {
    const v = await env.ACCESS.get(key, 'json');
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

export async function loadPeople(env) {
  return readJSON(env, 'people', {});
}

export async function savePeople(env, people) {
  await env.ACCESS.put('people', JSON.stringify(people));
}

export async function loadSettings(env) {
  const stored = await readJSON(env, 'settings', null);
  if (stored) return { ...DEFAULT_SETTINGS, ...stored };
  // Before the owner saves any setting, follow the old env variable (AI_ALLOWED_EMAILS=* = AI for everyone)
  if (env.ACCESS) return { ...DEFAULT_SETTINGS };
  return { aiForEveryone: emailList(env.AI_ALLOWED_EMAILS).includes('*') };
}

export async function saveSettings(env, settings) {
  await env.ACCESS.put('settings', JSON.stringify({ ...DEFAULT_SETTINGS, ...settings }));
}

// Everything one account may use. Missing email = signed out = nothing.
export async function accessFor(email, env) {
  const none = { owner: false, blocked: false, corner: false, ai: false, doclens: false, slides: false, story: false };
  if (!email) return none;
  if (isOwner(email, env)) {
    return { owner: true, blocked: false, corner: true, ai: true, doclens: true, slides: true, story: true };
  }
  const [people, settings] = await Promise.all([loadPeople(env), loadSettings(env)]);
  const entry = people[email];
  if (entry && entry.blocked) return { ...none, blocked: true };
  const perms = (entry && entry.perms) || {};

  // Old env-variable lists still work as extra grants
  const envAI = emailList(env.AI_ALLOWED_EMAILS);
  const envCorner = emailList(env.LOUNGE_EMAILS);

  return {
    owner: false,
    blocked: false,
    corner: !!perms.corner || envCorner.includes(email),
    ai: perms.ai === false ? false : !!perms.ai || !!settings.aiForEveryone || envAI.includes(email),
    doclens: !!perms.doclens,
    slides: !!perms.slides,
    story: !!perms.story,
  };
}

// ---------- activity (what the owner sees on /console/) ----------
// seen:<email> -> { name, picture, first, last, active, signins, uses: { ai, corner, doclens, slides, story, studio } }
// events       -> newest first, up to MAX_EVENTS: { at, email, name, what }
// Free KV allows ~1000 writes a day, so repeated activity is written at most once per THROTTLE_MS per person.
const THROTTLE_MS = 15 * 60 * 1000;
const MAX_EVENTS = 300;
export const ACTIVITY_LABELS = {
  signin: 'signed in',
  ai: 'used the built-in AI (Transcription Studio)',
  corner: 'opened the hidden corner',
  doclens: 'opened DocLens',
  slides: 'opened SlideCraft',
  story: 'opened Visual Story Studio',
  console: 'opened Access control',
};

async function addEvent(env, event) {
  const list = await readJSON(env, 'events', []);
  list.unshift(event);
  await env.ACCESS.put('events', JSON.stringify(list.slice(0, MAX_EVENTS)));
}

export async function loadEvents(env) {
  return readJSON(env, 'events', []);
}

// Remember who signed in (name/picture), so the owner can see and approve them.
export async function recordSignIn(identity, env) {
  if (!env.ACCESS || !identity || !identity.email) return;
  const key = 'seen:' + identity.email;
  const now = Date.now();
  const prev = (await readJSON(env, key, null)) || {};
  const name = String(identity.name || prev.name || '').slice(0, 120);
  await env.ACCESS.put(
    key,
    JSON.stringify({
      ...prev,
      name,
      picture: String(identity.picture || prev.picture || '').slice(0, 500),
      first: prev.first || now,
      last: now,
      active: now,
      signins: (prev.signins || 0) + 1,
    })
  );
  if (!isOwner(identity.email, env)) await addEvent(env, { at: now, email: identity.email, name, what: 'signin' });
}

// Note that someone used something (throttled). Safe to call without awaiting via waitUntil.
export async function recordActivity(email, what, env, name) {
  if (!env.ACCESS || !email || isOwner(email, env)) return;
  if (!ACTIVITY_LABELS[what] && what !== 'visit') return;
  try {
    const key = 'seen:' + email;
    const now = Date.now();
    const prev = (await readJSON(env, key, null)) || { first: now, signins: 0 };
    const uses = { ...(prev.uses || {}) };
    if (what !== 'visit') {
      if (uses[what] && now - uses[what] < THROTTLE_MS) return;
      uses[what] = now;
    }
    const nm = prev.name || String(name || '').slice(0, 120);
    if (what === 'visit') {
      // just "last seen on the site": no event, written at most every THROTTLE_MS
      if (prev.active && now - prev.active < THROTTLE_MS) return;
      await env.ACCESS.put(key, JSON.stringify({ ...prev, name: nm, active: now, first: prev.first || now }));
      return;
    }
    await env.ACCESS.put(key, JSON.stringify({ ...prev, name: nm, uses, active: now, first: prev.first || now }));
    await addEvent(env, { at: now, email, name: nm, what });
  } catch (e) {
    console.warn('activity not recorded', e && e.message);
  }
}

export async function listSeen(env) {
  if (!env.ACCESS) return {};
  const out = {};
  let cursor;
  do {
    const page = await env.ACCESS.list({ prefix: 'seen:', cursor });
    const values = await Promise.all(page.keys.map((k) => readJSON(env, k.name, null)));
    page.keys.forEach((k, i) => {
      if (values[i]) out[k.name.slice(5)] = values[i];
    });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

export async function forgetSeen(env, email) {
  if (env.ACCESS) await env.ACCESS.delete('seen:' + email);
}

export { ownerEmail };
