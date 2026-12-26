import { DurableObject } from 'cloudflare:workers';

const origins = new Set([
  'https://wujunhao061231.github.io',
  'https://thunder-smash-bay.wujunhao367.chatgpt.site',
  'null'
]);

const maxRequest = 48 * 1024;
const byteLength = raw => /[^\x00-\x7f]/.test(raw) ? new TextEncoder().encode(raw).length : raw.length;
const json = (body, status = 200) => Response.json(body, { status });
const failed = status => json({ events: [] }, status);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = /^\/v1\/(room|exchange)\/(\d{8})$/.exec(url.pathname);
    const health = url.pathname === '/health';
    if (!route && !health) {
      if (env.ASSETS && !url.pathname.startsWith('/v1/')) return env.ASSETS.fetch(request);
      return new Response('Not found', { status: 404 });
    }
    const origin = request.headers.get('Origin');
    const allowed = origins.has(origin) || origin === url.origin ||
      /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(origin);
    const headers = { 'Cache-Control': 'no-store', 'Vary': 'Origin' };
    if (allowed) headers['Access-Control-Allow-Origin'] = origin;
    if (!allowed && (!health || request.method === 'OPTIONS')) {
      return new Response('Forbidden', { status: 403, headers });
    }
    if (route?.[1] === 'room') {
      if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('WebSocket required', { status: 426 });
      }
      return env.ROOMS.getByName(route[2]).fetch(request);
    }
    if (request.method === 'OPTIONS') {
      headers['Access-Control-Allow-Methods'] = health ? 'GET, OPTIONS' : 'POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'Content-Type';
      return new Response(null, { status: 204, headers });
    }
    if (health) return Response.json({ ok: true, version: 1 }, { headers });
    if (request.method !== 'POST') return new Response(null, { status: 405, headers });
    if (!/^text\/plain(?:\s*;[^,]*)?$/i.test(request.headers.get('Content-Type') || '')) {
      return new Response(null, { status: 415, headers });
    }
    if (Number(request.headers.get('Content-Length')) > maxRequest) {
      return new Response(null, { status: 413, headers });
    }
    const result = await env.ROOMS.getByName(route[2]).fetch(request);
    headers['Content-Type'] = 'application/json; charset=utf-8';
    return new Response(result.body, { status: result.status, headers });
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

// Also enforce the limit on chunked requests without a Content-Length.
async function readExchange(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let raw = '', bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxRequest) {
        reader.cancel().catch(() => {});
        return null;
      }
      raw += decoder.decode(value, { stream: true });
    }
    return JSON.parse(raw + decoder.decode());
  } catch { return null; }
}

const credential = v => typeof v === 'string' && /^\d{18}$/.test(v);
const position = d => d.t === 'game' && d.data?.t === 'pos';

// A polling peer has exactly the same seat and packet rules as a socket.
// Only replace a pose that has never been returned to the client.
class Mailbox {
  constructor(sid) {
    this.sid = sid;
    this.queue = [];
    this.id = this.sent = this.seq = this.bytes = 0;
  }

  enqueue(data) {
    const tail = this.queue.at(-1);
    const size = byteLength(JSON.stringify(data)) + 36;
    if (tail && tail.id > this.sent && position(data) && position(tail.data)) {
      this.bytes -= tail.size;
      this.queue.pop();
      this.id--;
    }
    if (this.queue.length >= 128 || this.bytes + size > 131072) throw new Error('Backlog');
    this.bytes += size;
    this.queue.push({ id: ++this.id, data, size });
    this.wake?.();
  }

  acknowledge(ack) {
    while (this.queue.length && this.queue[0].id <= ack) this.bytes -= this.queue.shift().size;
  }

  async poll() {
    this.wake?.();
    if (!this.queue.length && !this.closed) {
      await new Promise(resolve => {
        const timer = setTimeout(() => done(), 8000);
        const done = this.wake = () => {
          clearTimeout(timer);
          this.wake = null;
          resolve();
        };
      });
    }
    return this.read();
  }

  read() {
    const events = [];
    let size = 0;
    for (const item of this.queue) {
      if (events.length >= 48 || size + item.size > maxRequest) break;
      size += item.size;
      this.sent = item.id;
      events.push({ id: item.id, data: item.data });
    }
    return json(this.closed ? { events, closed: true } : { events });
  }
}

export class MatchRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.links = new Map();
    this.retired = new Map();
    this.budget = 300;
    this.budgetAt = Date.now();
    this.joinBudget = 24;
    this.joinAt = Date.now();
    // Socket attachments carry membership through hibernation. HTTP
    // delivery queues only exist in memory. No room data is written to disk.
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
    if (!(m.ws instanceof Mailbox)) m.ws.serializeAttachment({ role, key, peerKey, until });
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

  // HTTP seats are transient. A timer keeps the object awake while one
  // exists. Pure WebSocket games can still hibernate between messages.
  touch(box) {
    clearTimeout(box.idle);
    box.idle = setTimeout(() => this.drop(box), 25000);
  }

  retire(m) {
    const box = m.ws;
    clearTimeout(box.idle);
    box.closed = true;
    box.wake?.();
    if (!m.role) return;
    // Block delayed join retries from taking back a replacement connection.
    // A departing opponent's final notice survives a gap between polls.
    const last = box.queue.at(-1);
    const record = { key: m.key, role: m.role, left: last?.data.t === 'left' ? last.id : 0 };
    const sid = box.sid;
    this.retired.set(sid, record);
    if (this.retired.size > 32) this.retired.delete(this.retired.keys().next().value);
    setTimeout(() => {
      if (this.retired.get(sid) === record) this.retired.delete(sid);
    }, grace);
  }

  async exchange(request) {
    const now = Date.now();
    this.budget = Math.min(300, this.budget + (now - this.budgetAt) * .2);
    this.budgetAt = now;
    if (this.budget < 1) return failed(429);
    this.budget--;
    const body = await readExchange(request);
    if (!isObject(body)) return failed(400);
    const { op, role, key, sid, ack = 0, seq, packets } = body;
    if (!['host','guest'].includes(role) || !credential(key) || !credential(sid) ||
        !Number.isSafeInteger(ack) || ack < 0) return failed(400);
    const ended = this.retired.get(sid);
    if (ended) {
      if (op === 'poll' && ended.key === key && ended.role === role && ended.left > ack) {
        return json({ events: [{ id: ended.left, data: { t: 'left' } }], closed: true });
      }
      return failed(410);
    }
    const m = this[role], box = m?.ws;
    const valid = box instanceof Mailbox && box.sid === sid && m.key === key;
    if (op === 'join') {
      const at = Date.now();
      this.joinBudget = Math.min(24, this.joinBudget + (at - this.joinAt) * .004);
      this.joinAt = at;
      if (this.joinBudget < 1) return failed(429);
      this.joinBudget--;
      if (valid) {
        this.touch(box);
        return box.read();
      }
      if (box?.sid === sid || this[other(role)]?.ws.sid === sid) return failed(410);
      const fresh = new Mailbox(sid);
      this.track(fresh, { role: '', key: '', peerKey: '', until: at + 8000 });
      this.webSocketMessage(fresh, JSON.stringify({ t: 'join', role, key }));
      if (!fresh.closed) this.touch(fresh);
      return fresh.read();
    }
    if (!valid) return failed(410);
    if (op === 'leave') {
      this.drop(box, true);
      return json({ events: [], closed: true });
    }
    if (ack > box.sent) return failed(409);
    if (op === 'poll') {
      this.touch(box);
      box.acknowledge(ack);
      return box.poll();
    }
    if (op !== 'push' || !Number.isSafeInteger(seq) || seq < 1 ||
        !Array.isArray(packets) || !packets.length || packets.length > 24 || !packets.every(isObject)) return failed(400);
    if (seq > box.seq + 1) return failed(409);
    this.touch(box);
    box.acknowledge(ack);
    if (seq === box.seq + 1) {
      let frames;
      try { frames = packets.map(packet => JSON.stringify(packet)); }
      catch { return failed(400); }
      box.seq = seq;
      for (const raw of frames) {
        this.webSocketMessage(box, raw);
        if (box.closed) return box.read();
      }
    }
    return json({ events: [] });
  }

  fetch(request) {
    if (request.method === 'POST') return this.exchange(request);
    if (this.links.size >= 12) return new Response('Busy', { status: 429 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    this.track(server, { role: '', key: '', peerKey: '', until: Date.now() + 8000 });
    return new Response(null, { status: 101, webSocket: client });
  }

  send(m, packet) {
    try { if (m.ws instanceof Mailbox) m.ws.enqueue(packet); else m.ws.send(JSON.stringify(packet)); }
    catch { this.drop(m.ws); }
  }

  close(m, code = 1000) {
    clearTimeout(m.timer);
    this.links.delete(m.ws);
    if (m.role && this[m.role] === m) delete this[m.role];
    if (m.ws instanceof Mailbox) return this.retire(m);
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
    const cap = m.role ? maxFrame : 160;
    if (typeof raw !== 'string' || raw.length > cap || byteLength(raw) > cap) return this.reject(m, 'invalid');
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
