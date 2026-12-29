// MANO-LAB hidden corner: the meeting room (Cloudflare Durable Object, WebSocket Hibernation API).
// It is reached only through the Pages Function /api/corner-live, which checks the signed-in
// account and passes the verified email/name in x-corner-* headers. This Worker has no public route.
//
// client -> room:  {"t":"send","a":"<action>","d":<data>,"to":"<peerId>"?}    ("to" = one person only)
// room -> client:  {"t":"welcome","id","peers":[{id,email,name}]}
//                  {"t":"join","peer":{id,email,name}}   {"t":"leave","id"}
//                  {"t":"msg","a","d","from":"<peerId>"}
// Keep-alive "ping" -> "pong" is answered without waking the room.
//
// Deploy: see README.md in this folder.
import { DurableObject } from 'cloudflare:workers';

const MAX_MESSAGE = 900 * 1024;
const MAX_PEOPLE = 50;

export class CornerRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  others(except) {
    return this.ctx.getWebSockets().filter((w) => w !== except);
  }

  info(ws) {
    try {
      return ws.deserializeAttachment();
    } catch {
      return null;
    }
  }

  broadcast(obj, except) {
    const text = JSON.stringify(obj);
    for (const w of this.others(except)) {
      try {
        w.send(text);
      } catch {}
    }
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    const email = String(request.headers.get('x-corner-email') || '').slice(0, 254);
    const name = String(request.headers.get('x-corner-name') || '').slice(0, 80);
    if (!email) return new Response('Not allowed', { status: 403 });
    if (this.ctx.getWebSockets().length >= MAX_PEOPLE) return new Response('The corner is full', { status: 429 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ id, email, name });

    const peers = this.others(server).map((w) => this.info(w)).filter(Boolean);
    server.send(JSON.stringify({ t: 'welcome', id, peers }));
    this.broadcast({ t: 'join', peer: { id, email, name } }, server);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE) return;
    let m;
    try {
      m = JSON.parse(message);
    } catch {
      return;
    }
    if (!m || m.t !== 'send' || typeof m.a !== 'string' || m.a.length > 16) return;
    const me = this.info(ws);
    if (!me) return;
    const text = JSON.stringify({ t: 'msg', a: m.a, d: m.d === undefined ? null : m.d, from: me.id });
    for (const w of this.others(ws)) {
      if (m.to) {
        const them = this.info(w);
        if (!them || them.id !== m.to) continue;
      }
      try {
        w.send(text);
      } catch {}
    }
  }

  gone(ws) {
    const me = this.info(ws);
    if (me) this.broadcast({ t: 'leave', id: me.id }, ws);
  }

  webSocketClose(ws, code) {
    this.gone(ws);
    try {
      ws.close(code === 1005 ? 1000 : code, 'bye');
    } catch {}
  }

  webSocketError(ws) {
    this.gone(ws);
  }
}

export default {
  fetch() {
    return new Response('Not found', { status: 404 });
  },
};
