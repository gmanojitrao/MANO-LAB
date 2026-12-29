// /api/admin : the owner's access control (owner Gmail only; everyone else gets 404).
//   GET                                   -> { people, seen, settings, permissions, owner }
//   POST { action: 'set', email, perms, blocked, note }
//   POST { action: 'remove', email }       -> forget their permissions (they become a normal visitor)
//   POST { action: 'forget-seen', email }  -> remove from the "signed in recently" list
//   POST { action: 'settings', settings: { aiForEveryone } }
import { apiError, getSession, isOwner, isSameOrigin, json } from '../_lib/auth.js';
import {
  ACTIVITY_LABELS,
  PERMISSIONS,
  PERMISSION_KEYS,
  loadEvents,
  forgetSeen,
  listSeen,
  loadPeople,
  loadSettings,
  normalizeEmail,
  ownerEmail,
  savePeople,
  saveSettings,
} from '../_lib/access.js';

const notFound = () => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });

async function ownerOnly(request, env) {
  const session = await getSession(request, env);
  return session && isOwner(session.email, env) ? session : null;
}

export async function onRequestGet({ request, env }) {
  if (!(await ownerOnly(request, env))) return notFound();
  if (!env.ACCESS) return apiError('The access store (KV binding ACCESS) is not connected', 503);
  const [people, seen, settings, events] = await Promise.all([loadPeople(env), listSeen(env), loadSettings(env), loadEvents(env)]);
  return json({ owner: ownerEmail(env), people, seen, settings, events, activityLabels: ACTIVITY_LABELS, permissions: PERMISSIONS });
}

export async function onRequestPost({ request, env }) {
  if (!(await ownerOnly(request, env))) return notFound();
  if (!isSameOrigin(request)) return apiError('Cross-origin request refused', 403);
  if (!env.ACCESS) return apiError('The access store (KV binding ACCESS) is not connected', 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return apiError('Expected JSON body', 400);
  }
  const action = body && body.action;

  if (action === 'settings') {
    const s = (body && body.settings) || {};
    const settings = { ...(await loadSettings(env)) };
    if (typeof s.aiForEveryone === 'boolean') settings.aiForEveryone = s.aiForEveryone;
    await saveSettings(env, settings);
    return json({ ok: true, settings });
  }

  const email = normalizeEmail(body && body.email);
  if (!email) return apiError('Please enter a valid email address', 400);
  if (email === ownerEmail(env)) return apiError('The owner always has full access', 400);

  if (action === 'forget-seen') {
    await forgetSeen(env, email);
    return json({ ok: true });
  }

  const people = await loadPeople(env);
  if (action === 'remove') {
    delete people[email];
    await savePeople(env, people);
    return json({ ok: true, people });
  }

  if (action === 'set') {
    const now = Date.now();
    const prev = people[email] || { addedAt: now };
    const perms = {};
    for (const k of PERMISSION_KEYS) {
      const v = body.perms && body.perms[k];
      // ai: true = allowed, false = refused even when AI is on for everyone, missing = follow the setting
      if (k === 'ai') {
        if (v === true || v === false) perms.ai = v;
      } else if (v) perms[k] = true;
    }
    people[email] = {
      perms,
      blocked: !!body.blocked,
      note: String(body.note || '').slice(0, 200),
      addedAt: prev.addedAt || now,
      updatedAt: now,
    };
    await savePeople(env, people);
    return json({ ok: true, people });
  }

  return apiError('Unknown action', 400);
}
