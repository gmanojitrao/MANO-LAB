# mano-corner-relay

The hidden corner's meeting room: a Cloudflare Durable Object that passes chat, game, watch-party
and drawing messages between the people in the corner (and voice-call setup messages).
It has no public address; the Pages Function `functions/api/corner-live.js` checks the signed-in
account and connects approved people to it through the Pages binding `CORNER`.

Deploy (from this folder, with CLOUDFLARE_API_TOKEN set from the repo's .env):

    npx wrangler@4.176.0 deploy

The Pages project `mano-lab` binds it as `CORNER` (class `CornerRoom`, script `mano-corner-relay`).
