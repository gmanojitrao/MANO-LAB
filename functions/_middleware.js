// Runs only for the paths listed in /_routes.json (everything else is served straight from the CDN).
//  1. Hides files that belong to the local Python engine or the repo, not the public website.
//  2. Private areas are checked on the server. Anyone not allowed gets the normal "page not found",
//     exactly like a page that does not exist, so nothing reveals that the area is there.
import { getSession } from './_lib/auth.js';
import { accessFor, recordActivity } from './_lib/access.js';

const BLOCKED_FILES = new Set([
  '/server.py', '/config.py', '/audio_processor.py', '/batch_orchestrator.py', '/transcription_engine.py',
  '/document_generator.py', '/artisan_organizer.py', '/omniscribe_cli.py', '/requirements.txt',
  '/start_lab.bat', '/start_omniscribe.bat', '/.env.example', '/.gitignore', '/CLAUDE.md', '/README.md',
]);
const BLOCKED_PREFIXES = ['/static/', '/functions/', '/workers/', '/apps/lounge'];

// path prefix -> permission needed (see functions/_lib/access.js). The owner has every permission.
const PRIVATE_AREAS = [
  { prefix: '/console', need: 'owner' },
  { prefix: '/apps/field-notes', need: 'corner' },
  { prefix: '/apps/dossier-reader', need: 'doclens' },
  { prefix: '/apps/slide-deck', need: 'slides' },
  { prefix: '/apps/visual-story-generator', need: 'story' },
];

async function notFound(context) {
  const { request, env } = context;
  try {
    if (env.ASSETS) {
      const page = await env.ASSETS.fetch(new Request(new URL('/404.html', request.url)));
      const res = page.status >= 300 && page.status < 400 && page.headers.get('location')
        ? await env.ASSETS.fetch(new Request(new URL(page.headers.get('location'), request.url)))
        : page;
      if (res.ok) {
        return new Response(res.body, {
          status: 404,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        });
      }
    }
  } catch {}
  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const path = new URL(request.url).pathname;

  if (BLOCKED_FILES.has(path) || BLOCKED_PREFIXES.some((p) => path.startsWith(p))) {
    return notFound(context);
  }

  // Short address to type on a phone: /corner -> the hidden corner (approved accounts only)
  if (path === '/corner' || path === '/corner/') {
    const session = await getSession(request, env);
    const access = await accessFor(session && session.email, env);
    if (!access.corner) return notFound(context);
    return new Response(null, { status: 302, headers: { location: '/apps/field-notes/', 'cache-control': 'no-store' } });
  }

  const area = PRIVATE_AREAS.find((a) => path === a.prefix || path.startsWith(a.prefix + '/'));
  if (area) {
    const session = await getSession(request, env);
    const access = await accessFor(session && session.email, env);
    if (!access[area.need]) return notFound(context);
    const isPage = path.endsWith('/') || path.endsWith('.html');
    if (isPage && context.waitUntil) {
      const what = area.need === 'owner' ? 'console' : area.need;
      if (what !== 'console') context.waitUntil(recordActivity(session.email, what, env, session.name));
    }
    const res = await next();
    const out = new Response(res.body, res);
    out.headers.set('cache-control', 'private, no-store');
    out.headers.set('x-robots-tag', 'noindex, nofollow');
    return out;
  }

  return next();
}
