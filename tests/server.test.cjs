'use strict';
// Authoritative WebSocket server: matchmaking, private rooms, reconnection, bot takeover, abuse limits, cleanup.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../server/server.cjs');

async function boot(opts = {}) {
  const app = createServer(Object.assign({ log: false, quickTimeoutMs: 400, soloWarmupMs: 0, botAfterMs: 300, abandonAfterMs: 900, lingerMs: 200 }, opts));
  const port = await app.listen(0, '127.0.0.1');
  return { app, url: `ws://127.0.0.1:${port}/ws`, http: `http://127.0.0.1:${port}` };
}

class Client {
  constructor(url) {
    this.msgs = []; this.waiters = [];
    this.ws = new WebSocket(url);
    this.closed = new Promise((r) => this.ws.on('close', (code) => r(code)));
    this.ws.on('message', (d) => { const m = JSON.parse(d); this.msgs.push(m); this.waiters = this.waiters.filter((w) => !w(m)); });
    this.open = new Promise((r, j) => { this.ws.on('open', r); this.ws.on('error', j); });
  }
  send(m) { this.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); }
  wait(pred, ms = 3000, what = 'message') {
    const found = this.msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for ' + what)), ms);
      this.waiters.push((m) => { if (pred(m)) { clearTimeout(t); resolve(m); return true; } return false; });
    });
  }
  async hello(resume) { await this.open; this.send({ t: 'hello', resume }); return (await this.wait((m) => m.t === 'welcome', 3000, 'welcome')).token; }
  close() { try { this.ws.close(); } catch (e) { /* closed */ } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('six quick-play humans become a full room of 4 and a second room with 2 NPCs', async () => {
  const { app, url } = await boot();
  const cs = Array.from({ length: 6 }, () => new Client(url));
  try {
    for (const [i, c] of cs.entries()) { await c.hello(); c.send({ t: 'queue', mode: 'quick', hero: i % 5, name: 'W' + i }); await c.wait((m) => m.t === 'room'); }
    const starts = await Promise.all(cs.map((c) => c.wait((m) => m.t === 'start', 4000, 'start')));
    const rooms = new Set(starts.map((s) => s.room));
    assert.equal(rooms.size, 2);
    const first = starts.slice(0, 4).map((s) => s.slot).sort();
    assert.deepEqual(first, [0, 1, 2, 3]);
    const snap = await cs[5].wait((m) => m.t === 'snap', 3000, 'snap');
    assert.equal(snap.s.players.filter((p) => p.human).length, 2);
    assert.equal(snap.s.players.length, 4);
    // redaction over the wire: other players' essence is never sent
    assert.ok(snap.s.players.filter((p) => p.id !== starts[5].slot).every((p) => p.essence === undefined));
  } finally { cs.forEach((c) => c.close()); await app.close(); }
});

test('private rooms are isolated and joinable only by code', async () => {
  const { app, url } = await boot();
  const host = new Client(url), friend = new Client(url), stranger = new Client(url);
  try {
    await host.hello(); host.send({ t: 'queue', mode: 'private', hero: 0, name: 'Host' });
    const room = await host.wait((m) => m.t === 'room' && m.code);
    assert.match(room.code, /^[A-Z2-9]{6}$/);
    await stranger.hello(); stranger.send({ t: 'queue', mode: 'quick', hero: 1, name: 'S' });
    const sRoom = await stranger.wait((m) => m.t === 'room');
    assert.notEqual(sRoom.code, room.code);
    await friend.hello(); friend.send({ t: 'queue', mode: 'private', hero: 2, name: 'Friend', code: room.code.toLowerCase() });
    const fRoom = await friend.wait((m) => m.t === 'room' && m.humans.length === 2);
    assert.equal(fRoom.code, room.code);
    const bad = new Client(url); await bad.hello(); bad.send({ t: 'queue', mode: 'private', hero: 0, name: 'X', code: 'ZZZZZZ' });
    assert.ok(/expired|started/.test((await bad.wait((m) => m.t === 'error')).error)); bad.close();
    friend.send({ t: 'start' }); // only the host may start
    await sleep(150);
    assert.ok(!friend.msgs.some((m) => m.t === 'start'));
    host.send({ t: 'start' });
    const [a, b] = await Promise.all([host.wait((m) => m.t === 'start'), friend.wait((m) => m.t === 'start')]);
    assert.equal(a.room, b.room);
  } finally { [host, friend, stranger].forEach((c) => c.close()); await app.close(); }
});

test('reconnecting with the resume token keeps the slot; a duplicate socket replaces the old one', async () => {
  const { app, url } = await boot({ botAfterMs: 5000 });
  const c1 = new Client(url);
  try {
    const token = await c1.hello();
    c1.send({ t: 'queue', mode: 'solo', hero: 3, name: 'Solo' });
    const st = await c1.wait((m) => m.t === 'start');
    const c2 = new Client(url);
    await c2.hello(token);
    assert.equal(await c1.closed, 4000, 'old socket closed as replaced');
    const st2 = await c2.wait((m) => m.t === 'start', 3000, 'resume start');
    assert.equal(st2.slot, st.slot);
    assert.equal(st2.room, st.room);
    c2.close();
    await sleep(200);
    const c3 = new Client(url);
    await c3.hello(token);
    const snap = await c3.wait((m) => m.t === 'snap', 3000, 'snap after reconnect');
    assert.equal(snap.s.you, st.slot);
    c3.close();
  } finally { c1.close(); await app.close(); }
});

test('a disconnected wizard gets a defensive bot, then is marked abandoned', async () => {
  const { app, url } = await boot();
  const c = new Client(url);
  try {
    await c.hello(); c.send({ t: 'queue', mode: 'solo', hero: 0, name: 'Gone' });
    const st = await c.wait((m) => m.t === 'start');
    const room = app.rooms.get(st.room);
    c.close(); await c.closed;
    await sleep(120);
    assert.equal(room.game.players[st.slot].control, 'human', 'grace period first');
    await sleep(400);
    assert.equal(room.game.players[st.slot].control, 'bot');
    await sleep(700);
    assert.equal(room.game.players[st.slot].abandoned, true);
  } finally { await app.close(); }
});

test('hostile input is sanitised; floods and oversized frames close the socket', async () => {
  const { app, url } = await boot({ maxMsgPerSec: 20 });
  const c = new Client(url);
  try {
    await c.hello(); c.send({ t: 'queue', mode: 'solo', hero: 99, name: '<script>alert(1)</script>'.repeat(3) });
    const st = await c.wait((m) => m.t === 'start');
    const room = app.rooms.get(st.room);
    const p = room.game.players[st.slot];
    assert.ok(p.hero >= 0 && p.hero <= 4);
    assert.ok(!/[<>]/.test(p.name) && p.name.length <= 16, `name sanitised: ${p.name}`);
    c.send('not json'); c.send({ t: 'input', i: { dx: 'NaN', dy: 1e99, aim: {}, fire: 'yes', element: -7 } });
    await sleep(150);
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
    const big = new Client(url); await big.hello();
    big.send({ t: 'input', pad: 'x'.repeat(10000) });
    assert.ok([1009, 1006].includes(await big.closed), 'oversized frame rejected');
    const flood = new Client(url); await flood.hello();
    for (let i = 0; i < 400; i++) flood.send({ t: 'ping', c: i });
    assert.equal(await flood.closed, 4008);
  } finally { c.close(); await app.close(); }
});

test('finished rooms are cleaned up and health reports live state', async () => {
  const { app, url, http } = await boot({ matchConfig: { duration: 1.2, elitesAt: 0.3, bossAt: 0.6, portalsAt: 0.8, panicAt: 1, countdown: 0 } });
  const c = new Client(url);
  try {
    await c.hello(); c.send({ t: 'queue', mode: 'solo', hero: 1, name: 'Fast' });
    const st = await c.wait((m) => m.t === 'start');
    const end = await c.wait((m) => m.t === 'end', 4000, 'end');
    assert.ok(Array.isArray(end.report.slots) && end.report.slots.length === 4);
    assert.ok(!('chainEvents' in end.report) || Array.isArray(end.report.chainEvents));
    await sleep(500);
    assert.ok(!app.rooms.has(st.room), 'room removed after linger');
    const h = await (await fetch(http + '/health')).json();
    assert.equal(h.ok, true);
    const api = await fetch(http + '/api/nothing');
    assert.equal(api.status, 404);
    const trav = await fetch(http + '/..%2f..%2fpackage.json');
    assert.ok([403, 404].includes(trav.status));
  } finally { c.close(); await app.close(); }
});
