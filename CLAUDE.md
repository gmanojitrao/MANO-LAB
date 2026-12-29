# MANO-LAB

Static-first collection of micro-apps, live at https://mano-lab.pages.dev.
- `index.html`: lab home page. `apps/<name>/`: one self-contained app per folder.
- `src/scripts/auth.js`: shared Google sign-in used by the apps (`../../src/scripts/auth.js`).
  It also reroutes Gemini calls made with the placeholder key `MANO_PROXY` to `/api/gemini`.
- `functions/`: Cloudflare Pages Functions (server side, run on Cloudflare):
  - `api/session.js`: verifies the Google ID token, sets a signed HttpOnly session cookie.
  - `api/gemini/[[path]].js`: Gemini proxy; adds the server-side key for allowed users.
  - `_middleware.js`: private areas (checked on the server; anyone not allowed gets the normal
    404 page) + hides repo/Python files from the website.
  - `_lib/access.js`: who may use what. Stored in Cloudflare KV (binding `ACCESS`, namespace
    `mano-lab-access`); the owner edits it at `/console/` (API `api/admin.js`). Permissions:
    `corner`, `ai`, `doclens`, `slides`, `story`, plus `blocked`; setting `aiForEveryone`.
  - `api/corner-live.js`: WebSocket into the hidden corner's room. The room is a separate Worker,
    `workers/corner-relay/` (Durable Object `CornerRoom`, deployed with `npx wrangler deploy` from
    that folder, bound to Pages as `CORNER`). The corner page is `apps/field-notes/` (chat, watch
    party, games, drawing through the room; voice is WebRTC set up through the room). Entry: the
    MANO-LAB logo on the home page (`data-mano-door`), "The Corner" in the profile menu, or `/corner`,
    all only for approved accounts. Local `wrangler pages dev` cannot pass WebSockets to the room.
  - `_routes.json` (repo root) lists the only paths that invoke Functions; keep it in sync
    with `_middleware.js`.
- Flagship app: `apps/audio-transcription/` = Transcription Studio (replaces the old OmniScribe
  and OmniTranscribe Global; `apps/global-transcribe/` now only redirects here). Scripts:
  `audio.js` (decode, clean, split at pauses, MP3), `ai.js` (Gemini + Groq, own keys or proxy,
  model fallback, rate-limit backoff), `quality.js` (automatic checks), `pipeline.js`
  (Whisper draft -> Gemini transcript -> review/score -> redo weak parts -> translate -> speaker
  names + summary), `exporters.js` (docx/pdf/txt/md/srt/zip), `app.js` (UI, IndexedDB library).
  The separate `artisan-audio-transcription` GitHub repo is only an old copy.
- `functions/api/groq/[[path]].js`: Groq proxy (Whisper + chat) using `GROQ_API_KEYS`.
- Python files at the root (`server.py`, `start_lab.bat`, etc.) are an optional local
  FastAPI engine on http://127.0.0.1:8000. They are not part of the website.

## Deploying
- Cloudflare Pages project `mano-lab` is connected to this GitHub repo (`main` branch),
  with no build step. **Pushing to `main` deploys to production automatically.**
  Other branches get preview deployments.
- So "deploy" means: commit, then `git push origin main`. No wrangler needed.
- `.env` (git-ignored, never commit it or print it) holds `CLOUDFLARE_API_TOKEN`, used only
  to check deployment status through the Cloudflare API (account `6498d109c576427ad1e52fc1b42350be`).

## Cloudflare secrets (Pages project settings -> Variables and Secrets, Production)
- `SESSION_SECRET` (required, 32+ random chars): signs session cookies.
- `GEMINI_API_KEYS` (comma separated): server-side Gemini keys. Never in the code.
- `GROQ_API_KEYS` (comma separated): server-side Groq keys (Whisper large-v3 cross-check).
- Optional: `OWNER_EMAIL`, `GOOGLE_CLIENT_ID`. Old `AI_ALLOWED_EMAILS` / `LOUNGE_EMAILS` still
  add grants, but access is normally managed at `/console/`.

## Local testing
- `npx wrangler pages dev . --port 8788 --kv ACCESS` runs the site with Functions and a local
  access store; local secrets go in `.dev.vars` (git-ignored).

## Rules
- Never commit API keys or secrets; server-side keys live only in Cloudflare secrets.
- Keep each app self-contained in its folder; no build tooling.
- Pin CDN library versions (no `@latest`).
- Ask before pushing to `main`, since that publishes to the live site.
