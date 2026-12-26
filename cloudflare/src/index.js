import { DurableObject } from 'cloudflare:workers';

const origins = new Set([
  'https://wujunhao061231.github.io',
  'https://thunder-smash-bay.wujunhao367.chatgpt.site',
  'null'
]);

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return Response.json({ ok: true, version: 1 }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const room = /^\/v1\/room\/(\d{8})$/.exec(url.pathname);
    if (!room) {
      if (env.ASSETS && !url.pathname.startsWith('/v1/')) return env.ASSETS.fetch(request);
      return new Response('Not found', { status: 404 });
    }
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket required', { status: 426 });
    }
    const origin = request.headers.get('Origin');
    if (!origins.has(origin) && origin !== url.origin &&
        !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(origin)) {
      return new Response('Forbidden', { status: 403 });
    }
    return env.ROOMS.getByName(room[1]).fetch(request);
  }
};

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const permitted = (v, keys) => Object.keys(v).every(k => keys.includes(k));
const text = (s, max) => typeof s === 'string' && s.length <= max;
const fields = new Map([
  ['begin', ['sc','e','s','resume']],
  ['ping', ['time']], ['pong', ['time']],
  ['pos', ['pt','x','y','vx','vy','e','d','w']],
  ['swing', ['pt','n','k','wait']],
  ['shot', ['pt','n','k','x','y','to','px','py','e']],
  ['result', ['n','pt','why']], ['pause', ['on']], ['rematch', []]
]);
const shots = ['serve','clear','drop','smash','perfect','ultimate','counter','drive'];

function gamePacket(data, role) {
  if (!isObject(data) || !fields.has(data.t)) return false;
  if (data.t === 'begin' && role !== 'host') return false;
  const keys = fields.get(data.t);
  for (const k of Object.keys(data)) {
    if (k === 't') continue;
    if ((data.t === 'pos' && (k === 'q' || k === 'n')) || (data.t === 'pause' && k === 'q')) {
      if (!Number.isSafeInteger(data[k]) || data[k] < 0) return false;
      continue;
    }
    if (k !== 'g' && !keys.includes(k)) return false;
    const v = data[k];
    if (k === 'k') { if (!shots.includes(v)) return false; }
    else if (k === 'why') { if (v !== 'net' && v !== 'floor') return false; }
    else if (k === 'resume' || k === 'on' || k === 'd') { if (typeof v !== 'boolean') return false; }
    else if (data.t === 'begin' && (k === 'sc' || k === 'e')) {
      if (!Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)) return false;
    } else if (!Number.isFinite(v)) return false;
  }
  return keys.every(k => Object.hasOwn(data,k));
}

function signalPacket(d) {
  if (!isObject(d)) return false;
  if (d.type === 'offer' || d.type === 'answer') {
    return permitted(d, ['type','sdp']) && text(d.sdp, 16384) && d.sdp.length > 0;
  }
  const c = d.candidate;
  return permitted(d, ['candidate']) && isObject(c) &&
    permitted(c, ['candidate','sdpMid','sdpMLineIndex','usernameFragment']) &&
    text(c.candidate, 1536) && (c.sdpMid == null || text(c.sdpMid, 64)) &&
    (c.usernameFragment == null || text(c.usernameFragment, 256)) &&
    (c.sdpMLineIndex == null || Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex <= 65535);
}

const other = role => role === 'host' ? 'guest' : 'host';
const grace = 40000;
const maxFrame = 20480;

export class MatchRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.links = new Map();
    // Both sockets carry the room membership through hibernation. Nothing
    // is stored in the database and no game or signaling data is retained.
    for (const ws of ctx.getWebSockets()) {
      const state = ws.deserializeAttachment();
      if (state && !state.closed) this.track(ws, state);
    }
    for (const m of this.links.values()) {
      if (m.peerKey && !this[other(m.role)] && !m.until) this.offline(m);
    }
  }

  track(ws, state) {
    const m = { ws, ...state, tokens: 120, last: Date.now() };
    this.links.set(ws, m);
    if (m.role) this[m.role] = m;
    this.arm(m);
  }

  arm(m) {
    clearTimeout(m.timer);
    const { role, key, peerKey, until } = m;
    m.ws.serializeAttachment({ role, key, peerKey, until });
    // Only an incomplete handshake or a disconnected pair needs a timer.
    if (until) m.timer = setTimeout(() => {
      if (m.until === until) this.expire(m);
    }, Math.max(0, until - Date.now()));
  }

  expire(m) {
    if (!this.links.has(m.ws) || !m.until) return;
    if (!m.role) return this.reject(m, 'invalid');
    this.send(m, { t: 'left' });
    this.close(m);
  }

  fetch() {
    if (this.links.size >= 12) return new Response('Busy', { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    this.track(server, { role: '', key: '', peerKey: '', until: Date.now() + 8000 });
    return new Response(null, { status: 101, webSocket: client });
  }

  send(m, packet) {
    try { m.ws.send(JSON.stringify(packet)); }
    catch { this.drop(m.ws); }
  }

  close(m, code = 1000) {
    clearTimeout(m.timer);
    this.links.delete(m.ws);
    if (m.role && this[m.role] === m) delete this[m.role];
    try { m.ws.serializeAttachment({ closed: true }); } catch {}
    try { m.ws.close(code); } catch {}
  }

  reject(m, code) {
    this.send(m, { t: 'error', code });
    this.drop(m.ws, false, 1008);
  }

  join(m, data) {
    const { t, role, key } = data;
    if (t !== 'join' || (role !== 'host' && role !== 'guest') ||
        typeof key !== 'string' || !/^\d{18}$/.test(key) || !permitted(data, ['t','role','key'])) {
      return this.reject(m, 'invalid');
    }
    const old = this[role], peer = this[other(role)];
    if (role === 'guest' && !old && !peer) return this.reject(m, 'missing');
    if ((old && old.key !== key) || (peer?.peerKey && peer.peerKey !== key)) {
      return this.reject(m, role === 'host' ? 'taken' : 'full');
    }
    // A reconnect may reach us before a half-open transport reports close.
    if (old) this.close(old);
    m.role = role;
    m.key = key;
    m.peerKey = peer?.key || old?.peerKey || '';
    m.until = peer ? 0 : old?.until || 0;
    this[role] = m;
    this.arm(m);
    if (peer) {
      peer.peerKey = key;
      peer.until = 0;
      this.arm(peer);
    }
    this.send(m, { t: 'ready' });
    if (peer && this[role] === m) {
      this.send(peer, { t: 'pair' });
      if (this[peer.role] === peer) this.send(m, { t: 'pair' });
    }
  }

  webSocketMessage(ws, raw) {
    const m = this.links.get(ws);
    if (!m) return;
    const now = Date.now();
    if (m.until && now >= m.until) return this.expire(m);
    if (typeof raw !== 'string' || raw.length > (m.role ? maxFrame : 160)) return this.reject(m, 'invalid');
    // A small burst budget accommodates ICE gathering alongside ~30 Hz poses.
    m.tokens = Math.min(120, m.tokens + (now - m.last) * .072) - Math.ceil(raw.length / 768);
    m.last = now;
    if (m.tokens < 0) return this.reject(m, 'rate');
    let d;
    try { d = JSON.parse(raw); } catch { return this.reject(m, 'invalid'); }
    if (!isObject(d)) return this.reject(m, 'invalid');
    if (!m.role) {
      for (const seat of [this.host, this.guest]) if (seat?.until && now >= seat.until) this.expire(seat);
      return this.join(m, d);
    }
    if (d.t === 'keep') return this.send(m, { t: 'alive' });
    if (d.t === 'leave') return this.drop(ws, true);
    const peer = this[other(m.role)];
    if (!peer) return;
    switch (d.t) {
      case 'direct': return this.send(peer, d.v === 2 ? { t: 'direct', v: 2 } : { t: 'direct' });
      case 'relay': return this.send(peer, { t: d.t });
      case 'route':
        if (m.role === 'host' && typeof d.direct === 'boolean') return this.send(peer, { t: 'route', direct: d.direct });
        break;
      case 'probe': case 'echo':
        if (Number.isFinite(d.time) && d.time >= 0) return this.send(peer, { t: d.t, time: d.time });
        break;
      case 'signal':
        if (signalPacket(d.data)) return this.send(peer, { t: 'signal', data: d.data });
        break;
      case 'game':
        if (raw.length <= 1024 && gamePacket(d.data, m.role)) return this.send(peer, { t: 'game', data: d.data });
    }
    return this.reject(m, 'invalid');
  }

  offline(peer) {
    peer.until = Date.now() + grace;
    this.arm(peer);
    this.send(peer, { t: 'offline' });
  }

  drop(ws, leaving = false, code = 1000) {
    const m = this.links.get(ws);
    if (!m) return;
    this.close(m, code);
    const peer = m.role && this[other(m.role)];
    if (!peer) return;
    if (leaving) {
      this.send(peer, { t: 'left' });
      this.close(peer);
    } else this.offline(peer);
  }

  webSocketClose(ws) { this.drop(ws); }
  webSocketError(ws) { this.drop(ws); }
}
