// Runs only for the paths listed in /_routes.json (everything else is served straight from the CDN).
//  1. Hides files that belong to the local Python engine or the repo, not the public website.
//  2. Makes the private apps truly private: checked on the server, not just hidden in the page.
import { getSession, isOwner } from './_lib/auth.js';

const BLOCKED_FILES = new Set([
  '/server.py', '/config.py', '/audio_processor.py', '/batch_orchestrator.py', '/transcription_engine.py',
  '/document_generator.py', '/artisan_organizer.py', '/omniscribe_cli.py', '/requirements.txt',
  '/start_lab.bat', '/start_omniscribe.bat', '/.env.example', '/.gitignore', '/CLAUDE.md', '/README.md',
]);
const BLOCKED_PREFIXES = ['/static/', '/functions/'];

// path prefix -> who may open it (owner always may)
const PRIVATE_APPS = [
  { prefix: '/apps/dossier-reader', allowListVar: null },
  { prefix: '/apps/slide-deck', allowListVar: null },
  { prefix: '/apps/visual-story-generator', allowListVar: null },
  { prefix: '/apps/lounge', allowListVar: 'LOUNGE_EMAILS' },
];

function listed(env, varName, email) {
  if (!varName) return false;
  return String(env[varName] || '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .includes(email);
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const path = new URL(request.url).pathname;

  if (BLOCKED_FILES.has(path) || BLOCKED_PREFIXES.some((p) => path.startsWith(p))) {
    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }

  const app = PRIVATE_APPS.find((a) => path === a.prefix || path.startsWith(a.prefix + '/'));
  if (app) {
    const session = await getSession(request, env);
    const email = session && session.email;
    const allowed = isOwner(email, env) || listed(env, app.allowListVar, email);
    if (!allowed) {
      const target = new URL('/', request.url);
      target.searchParams.set('signin', '1');
      target.searchParams.set('next', app.prefix + '/');
      return Response.redirect(target.toString(), 302);
    }
    const res = await next();
    const out = new Response(res.body, res);
    out.headers.set('cache-control', 'private, no-store');
    return out;
  }

  return next();
}
