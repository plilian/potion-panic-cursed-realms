/*
 * Potion Panic: Cursed Realms: authoritative multiplayer server.
 *  - Serves web/ statically (security headers, no directory traversal).
 *  - WebSocket /ws: matchmaking (quick / solo / private / prize), 30 Hz simulation,
 *    filtered per-player snapshots, reconnection, AFK + defensive bot takeover, abandonment.
 *  - The server clock is authoritative; matches never pause.
 * Run: node server/server.cjs   (env: PORT, MAX_ROOMS, QUICK_TIMEOUT_MS, ...)
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream');
const { WebSocketServer } = require('ws');
const Arena = require('../web/engine.js');
const Names = require('../web/names.js');
const defaultHooks = require('./hooks.cjs');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.map': 'application/json', '.ogg': 'audio/ogg',
};

function envNum(name, def) { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : def; }

/**
 * Text about to be logged, with secrets removed: the private RPC URL and attestor key from the environment, plus
 * the credentials, path and query of any other URL (RPC providers put API keys there, and viem errors print
 * "URL: <rpc url>"). Every log line of the server and the chain layer goes through this.
 */
function redact(v) {
  if (v instanceof Error) v = v.message;
  if (typeof v !== 'string') return v;
  let s = v;
  for (const k of ['SEPOLIA_RPC_URL', 'ATTESTOR_PRIVATE_KEY']) {
    const secret = process.env[k];
    if (secret && secret.length >= 8) s = s.split(secret).join(`<${k}>`);
  }
  return s.replace(/\b(https?|wss?):\/\/(?:[^\s/?#@"'<>]*@)?([^\s/?#@"'<>]+)([^\s"'<>]*)/gi,
    (all, proto, host, rest) => (rest && rest !== '/' ? `${proto}://${host}/<redacted>` : `${proto}://${host}${rest}`));
}

/**
 * Which peers may set X-Forwarded-For (TRUST_PROXY): "1" = a proxy on this machine (loopback), "any" = any peer
 * (for platforms where the app port is reachable only through the platform's proxy), or a comma list of address
 * prefixes such as "172.17.,10.". Unset: the header is ignored (anyone could forge it).
 */
function proxyTrust(v) {
  const loopback = (a) => /^(::1$|127\.|::ffff:127\.)/.test(a);
  if (v === true || v === '1' || v === 'true') return loopback;
  if (v === 'any' || v === '*') return () => true;
  if (typeof v === 'string' && v.trim() && v.trim() !== '0') {
    const prefixes = v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    return (a) => { const b = a.toLowerCase().replace(/^::ffff:/, ''); return prefixes.some((p) => b.startsWith(p) || a.startsWith(p)); };
  }
  return () => false;
}

function createServer(options = {}) {
  const cfg = Object.assign({
    port: envNum('PORT', 8080),
    host: process.env.HOST || '0.0.0.0',
    trustProxy: process.env.TRUST_PROXY || '', // see proxyTrust()
    root: path.join(__dirname, '..', 'web'),
    maxRooms: envNum('MAX_ROOMS', 200),
    quickTimeoutMs: envNum('QUICK_TIMEOUT_MS', 30000), // the queue is the camp: the match opens when it ends
    soloWarmupMs: envNum('SOLO_WARMUP_MS', 30000), // solo realms open when the camp queue timer ends
    // a Verified Match camp is longer: the player confirms the join in the wallet meanwhile
    verifiedWarmupMs: envNum('VERIFIED_WARMUP_MS', 40000),
    // when a join or the deposits land after the camp timer, the camp still runs this long after the
    // confirmation, so the player sees it went through before the fight starts
    joinedCampMs: envNum('JOINED_CAMP_MS', 10000),
    soloTrainingHoldMs: envNum('SOLO_TRAINING_HOLD_MS', 0), // extra wait for unfinished training: none, the match starts on time
    prizeTimeoutMs: envNum('PRIZE_TIMEOUT_MS', 20000),
    privateTimeoutMs: envNum('PRIVATE_TIMEOUT_MS', 600000),
    privateIdleMs: envNum('PRIVATE_IDLE_MS', 180000), // an invite room nobody is connected to closes after this (a phone host may switch apps to share the code)
    maxPrivatePerIp: envNum('MAX_PRIVATE_PER_IP', 3), // open invite rooms one address may create
    pingMs: 30000, // WebSocket ping; a socket that did not answer the previous ping is closed
    maxSendBuffer: 1 << 20, // a socket with more unsent data than this is closed (the client stopped reading)
    snapSkipBuffer: 256 * 1024, // above this backlog, snapshots are skipped instead of queued
    botAfterMs: envNum('BOT_AFTER_MS', 10000),
    abandonAfterMs: envNum('ABANDON_AFTER_MS', 60000),
    afkAfterMs: envNum('AFK_AFTER_MS', 25000),
    afkBotAfterMs: envNum('AFK_BOT_AFTER_MS', 45000),
    lingerMs: envNum('ROOM_LINGER_MS', 60000),
    maxConnPerIp: envNum('MAX_CONN_PER_IP', 12),
    maxMsgPerSec: envNum('MAX_MSG_PER_SEC', 90),
    tickHz: 30,
    snapEvery: 2, // 15 Hz snapshots
    matchConfig: process.env.MATCH_CONFIG ? JSON.parse(process.env.MATCH_CONFIG) : null,
    csp: process.env.CSP || "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' ws: wss: https:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
    log: true,
  }, options);
  const hooks = Object.assign({}, defaultHooks, options.hooks || {});
  const rooms = new Map();
  const sessions = new Map();
  const ipCount = new Map();
  let nextRoom = 1;
  const startedAt = Date.now();
  const log = (...a) => { if (cfg.log) console.log(new Date().toISOString(), ...a.map(redact)); };
  const trustedProxy = proxyTrust(cfg.trustProxy);

  // ------------------------------------------------------------ static --
  const root = path.resolve(cfg.root);
  function securityHeaders(extra) {
    return Object.assign({
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
      'content-security-policy': cfg.csp, 'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      // cross-origin isolation lets the Zama SDK prove encrypted inputs on several threads (single-threaded without it)
      'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'require-corp',
    }, extra);
  }
  function json(res, status, data) {
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(status, securityHeaders({ 'content-type': 'application/json', 'cache-control': 'no-store' }));
    res.end(JSON.stringify(data));
  }
  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname === '/health') {
        return json(res, 200, {
          ok: true, uptimeS: Math.round((Date.now() - startedAt) / 1000), rooms: rooms.size, sessions: sessions.size,
          active: [...rooms.values()].filter((r) => r.state === 'active').length, maxRooms: cfg.maxRooms,
        });
      }
      if (u.pathname.startsWith('/api/')) {
        // API routes belong to the hooks (sync true, or a Promise resolving to true, means handled).
        // Anything unhandled is a 404; /api/ is never served from disk.
        const notFound = () => { if (!res.headersSent) json(res, 404, { error: 'Not found' }); };
        let r = false;
        try { r = hooks.onHttpRequest ? hooks.onHttpRequest(req, res, u, { json, securityHeaders, clientIp }) : false; } catch (e) { log('hook error onHttpRequest', e && e.message); }
        if (r && typeof r.then === 'function') {
          r.then((ok) => { if (ok !== true) notFound(); }, (e) => { log('hook error onHttpRequest', e && e.message); if (!res.headersSent) json(res, 500, { error: 'Server error' }); });
        } else if (r !== true) notFound();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
      let name = decodeURIComponent(u.pathname);
      if (name === '/' || name === '') name = '/index.html';
      const file = path.resolve(root, '.' + name);
      if (!file.startsWith(root + path.sep)) return json(res, 403, { error: 'Forbidden' });
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) return json(res, 404, { error: 'Not found' });
        if (res.headersSent) return;
        const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, securityHeaders({ 'content-type': type, 'content-length': st.size, 'cache-control': 'no-cache', 'last-modified': st.mtime.toUTCString() }));
        if (req.method === 'HEAD') return res.end();
        // pipeline closes the file when the client aborts and swallows read errors (the response is just cut)
        pipeline(fs.createReadStream(file), res, () => {});
      });
    } catch (e) {
      json(res, 400, { error: 'Bad request' });
    }
  });

  // ------------------------------------------------------------- rooms --
  function makeCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    for (let i = 0; i < 6; i++) s += alphabet[crypto.randomInt(alphabet.length)];
    return s;
  }
  function newRoom(mode, extra = {}) {
    if (rooms.size >= cfg.maxRooms) return null;
    const room = {
      id: nextRoom++, mode, code: mode === 'private' ? makeCode() : null, state: 'forming', members: [], hostToken: null,
      created: Date.now(), deadline: Date.now() + (mode === 'quick' ? cfg.quickTimeoutMs : mode === 'solo' ? cfg.soloWarmupMs : mode === 'prize' ? cfg.prizeTimeoutMs : cfg.privateTimeoutMs),
      game: null, tick: 0, endedAt: 0, report: null, engineMode: 'practice', meta: {},
    };
    Object.assign(room, extra);
    room.begin = () => { if (room.state === 'funding' || room.state === 'forming') startRoom(room); };
    room.cancel = (reason) => cancelRoom(room, reason);
    room.applyHexResult = (actionId, code) => (room.game ? Arena.applyHexResult(room.game, actionId, code) : false);
    room.applyHexByte = (actionId, b) => (room.game ? Arena.applyHexByte(room.game, actionId, b) : false);
    room.broadcast = (msg) => room.members.forEach((m) => send(sessions.get(m.token), msg));
    room.sendTo = (slot, msg) => { const m = room.members.find((x) => x.slot === slot); if (m) send(sessions.get(m.token), msg); };
    rooms.set(room.id, room);
    room.engineMode = hooks.engineModeFor(room) === 'verified' ? 'verified' : 'practice';
    safeHook('onRoomCreated', room);
    return room;
  }
  function safeHook(name, ...args) {
    try {
      const r = hooks[name] && hooks[name](...args);
      // a failing async hook is logged here; left unhandled, the rejection would stop the process
      if (r && typeof r.then === 'function') r.then(null, (e) => log('hook error', name, e && e.message));
      return r;
    } catch (e) { log('hook error', name, e && e.message); return undefined; }
  }
  /** The room as one member sees it: `you` is that member's own slot. */
  function roomInfo(room, you) {
    return {
      t: 'room', room: room.id, mode: room.mode, code: room.code, state: room.state, deadline: room.deadline, you, joined: !!room.joined,
      humans: room.members.map((m) => ({ name: m.name, hero: m.hero, slot: m.slot, host: m.token === room.hostToken, wallet: m.wallet ? m.wallet.slice(0, 6) + '…' + m.wallet.slice(-4) : null })),
    };
  }
  function broadcastRoom(room) {
    for (const m of room.members) send(m.token ? sessions.get(m.token) : null, roomInfo(room, m.slot));
  }
  function addMember(room, s) {
    const slot = room.members.length;
    room.members.push({ token: s.token, slot, name: s.name, hero: s.hero, played: s.played || 0, wallet: s.wallet || null, conn: 'connected', disconnectedAt: 0, lastActive: Date.now(), lastInputSig: '' });
    if (!room.hostToken) room.hostToken = s.token;
    s.room = room.id; s.slot = slot; s.state = 'queued';
    broadcastRoom(room);
    if (room.members.length >= Arena.SLOTS) readyRoom(room);
  }
  function readyRoom(room) {
    if (room.state !== 'forming') return;
    if (room.mode === 'prize') {
      const humans = room.members.filter((m) => m.wallet).length;
      if (humans < 2) { cancelRoom(room, 'Prize matches need at least two wallet-verified wizards.'); return; }
      room.state = 'funding';
      broadcastRoom(room);
      const r = safeHook('onPrizeRosterFormed', room);
      const waitFrom = Date.now();
      if (r === true) startRoom(room);
      else if (r === 'pending' || (r && typeof r.then === 'function')) {
        if (r && r.then) r.then((ok) => (ok ? beginAfterConfirm(room, waitFrom) : room.cancel('Funding was not completed.')), () => room.cancel('Funding failed.'));
      } else cancelRoom(room, 'Prize matches require the verified Sepolia layer, which is not enabled on this server.');
      return;
    }
    // free verified realm: the match opens only once the player's join is on chain (the camp keeps running)
    if (room.engineMode === 'verified' && room.mode === 'solo' && hooks.awaitVerifiedJoin) {
      room.state = 'funding';
      broadcastRoom(room);
      const waitFrom = Date.now();
      Promise.resolve(safeHook('awaitVerifiedJoin', room)).then(
        (ok) => (ok ? beginAfterConfirm(room, waitFrom) : room.cancel('The realm join was not confirmed on Sepolia in time, so the verified match was cancelled. Free realms have no entry fee.')),
        () => room.cancel('Joining the verified realm failed. Free realms have no entry fee.'));
      return;
    }
    startRoom(room);
  }
  /** The join (or every deposit) is on Sepolia. Confirmed during the camp: the match opens now. Confirmed only
   *  after the camp timer: the room says so and the camp runs joinedCampMs more, then the match opens. */
  function beginAfterConfirm(room, waitFrom) {
    if (room.state !== 'funding') return;
    room.joined = true;
    if (Date.now() - waitFrom < 6000 || cfg.joinedCampMs <= 0) { room.begin(); return; } // already on chain at the first check(s)
    room.deadline = Date.now() + cfg.joinedCampMs;
    broadcastRoom(room);
    setTimeout(() => room.begin(), cfg.joinedCampMs);
  }
  function startRoom(room) {
    if (room.state === 'active' || room.state === 'ended' || room.state === 'cancelled') return;
    room.state = 'active';
    room.started = Date.now();
    const players = room.members.map((m) => ({ name: m.name, hero: m.hero, human: true, wallet: m.wallet }));
    // NPC difficulty is set by the least experienced person in the room
    const played = Math.min(...room.members.map((m) => m.played || 0));
    room.game = Arena.create(players, { seed: crypto.randomInt(1, 2 ** 31 - 1), mode: room.engineMode, config: cfg.matchConfig || undefined, played });
    for (const m of room.members) {
      const s = sessions.get(m.token);
      if (s) s.state = 'playing';
      sendStart(room, m);
      // a member who disconnected while queued starts under defensive control
      if (!s || !s.ws) { m.conn = 'reconnecting'; m.disconnectedAt = m.disconnectedAt || Date.now(); }
    }
    log('room', room.id, room.mode, 'started with', room.members.length, 'humans', room.engineMode);
    safeHook('onMatchStart', room);
  }
  function sendStart(room, m) {
    m.evSince = undefined; // the client starts its event list over: the next snapshot carries the whole buffer
    send(sessions.get(m.token), { t: 'start', room: room.id, code: room.code, mode: room.mode, engineMode: room.engineMode, slot: m.slot, cfg: room.game.cfg });
  }
  function cancelRoom(room, reason) {
    if (room.state === 'active' || room.state === 'ended') return;
    room.state = 'cancelled';
    for (const m of room.members) {
      const s = sessions.get(m.token);
      if (s && s.room === room.id) {
        s.room = null; s.slot = -1; s.state = 'idle';
        // a member who is away right now hears about it when the page reconnects, instead of silently queueing again
        if (!send(s, { t: 'cancelled', reason })) s.notice = { t: 'cancelled', reason };
      }
    }
    rooms.delete(room.id);
  }
  function leaveRoom(s, reason = 'left') {
    const room = rooms.get(s.room);
    s.room = null; s.slot = -1; s.state = 'idle';
    if (!room) return;
    const m = room.members.find((x) => x.token === s.token);
    if (room.state === 'forming' || room.state === 'funding') {
      room.members = room.members.filter((x) => x.token !== s.token);
      room.members.forEach((x, i) => { x.slot = i; const ss = sessions.get(x.token); if (ss) ss.slot = i; });
      if (room.hostToken === s.token) room.hostToken = room.members[0] ? room.members[0].token : null;
      if (!room.members.length) rooms.delete(room.id);
      else broadcastRoom(room);
      if (room.state === 'funding') room.cancel('A wizard left before funding completed.');
    } else if (room.state === 'active' && m) {
      // Intentional leave during a match = abandonment (defensive bot, flagged).
      m.conn = 'abandoned'; m.token = null;
      Arena.setControl(room.game, m.slot, 'bot', 'abandoned');
    } else if (m) {
      m.token = null;
    }
  }

  function findOrCreate(mode, s, code, opts = {}) {
    // A solo room may ask to be a free verified realm; only honoured for wallet-authenticated sessions.
    if (mode === 'solo') {
      if (!(opts.verified && s.wallet)) return newRoom('solo');
      const room = newRoom('solo', { meta: { verified: true } });
      if (room) room.deadline = room.created + cfg.verifiedWarmupMs;
      return room;
    }
    if (mode === 'private') {
      if (code) {
        const room = [...rooms.values()].find((r) => r.mode === 'private' && r.code === String(code).toUpperCase() && r.state === 'forming');
        if (!room) return { error: 'That invite has expired or the match already started.' };
        if (room.members.length >= Arena.SLOTS) return { error: 'That realm is full.' };
        return room;
      }
      // invite rooms wait for friends, so one address may only hold a few open at a time
      const open = [...rooms.values()].filter((r) => r.mode === 'private' && r.state === 'forming' && r.creatorIp === s.ip).length;
      if (open >= cfg.maxPrivatePerIp) return { error: 'Too many open invite rooms from your network. Start or close one first.' };
      return newRoom('private', { creatorIp: s.ip });
    }
    if (mode === 'prize') {
      if (!s.wallet) return { error: 'Prize matches require a connected, signed-in Sepolia wallet.' };
      const room = [...rooms.values()].find((r) => r.mode === 'prize' && r.state === 'forming' && r.members.length < Arena.SLOTS && !r.members.some((m) => m.wallet === s.wallet));
      return room || newRoom('prize');
    }
    const room = [...rooms.values()].find((r) => r.mode === 'quick' && r.state === 'forming' && r.members.length < Arena.SLOTS && Date.now() < r.deadline);
    return room || newRoom('quick');
  }

  // ------------------------------------------------------------- sockets --
  function send(s, msg) {
    if (!s || !s.ws || s.ws.readyState !== 1) return false;
    // a client that stopped reading would make the server queue its messages without limit
    if (s.ws.bufferedAmount > cfg.maxSendBuffer) { s.ws.terminate(); return false; }
    try { s.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); return true; } catch (e) { return false; }
  }
  // behind a reverse proxy (TRUST_PROXY, see proxyTrust), every player arrives from the proxy's address: the
  // per-address limits then use the address the proxy forwards. Otherwise the header is ignored (it could be forged).
  function clientIp(req) {
    const a = (req.socket && req.socket.remoteAddress) || 'x';
    if (trustedProxy(a)) {
      const f = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim().slice(0, 64);
      if (f) return f;
    }
    return a;
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  server.on('upgrade', (req, socket, head) => {
    // an exception in this listener would stop the process, and a reset socket here has no other error listener
    socket.on('error', () => {});
    try {
      let pathname;
      try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) { socket.destroy(); return; }
      if (pathname !== '/ws') { socket.destroy(); return; }
      const ip = clientIp(req);
      if ((ipCount.get(ip) || 0) >= cfg.maxConnPerIp) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); socket.destroy(); return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, ip));
    } catch (e) {
      log('upgrade error', e && e.message);
      socket.destroy();
    }
  });
  // heartbeat: a socket that did not answer the previous ping (dead link, sleeping laptop) is closed
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch (e) { /* already closing */ }
    }
  }, cfg.pingMs);
  heartbeat.unref && heartbeat.unref();

  function onConnection(ws, ip) {
    ipCount.set(ip, (ipCount.get(ip) || 0) + 1);
    let s = null;
    let bucket = cfg.maxMsgPerSec, lastRefill = Date.now(), strikes = 0;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const helloTimer = setTimeout(() => { if (!s) ws.close(4001, 'hello required'); }, 5000);
    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      ws.isAlive = true;
      bucket = Math.min(cfg.maxMsgPerSec, bucket + ((now - lastRefill) / 1000) * cfg.maxMsgPerSec);
      lastRefill = now;
      // strikes only count a sustained flood: once the bucket is half full again (a burst after a network stall
      // has passed), they are forgiven
      if (bucket >= cfg.maxMsgPerSec / 2) strikes = 0;
      if (bucket < 1) { if (++strikes > cfg.maxMsgPerSec * 3) ws.close(4008, 'rate limit'); return; }
      bucket -= 1;
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch (e) { return; }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
      try {
        if (!s) {
          if (msg.t !== 'hello') return;
          clearTimeout(helloTimer);
          s = attach(ws, ip, msg);
          return;
        }
        handle(s, msg);
      } catch (e) {
        log('message error', msg.t.slice(0, 24), e && e.message);
        // a hello that failed half way leaves no session on this socket: close it so the page reconnects
        if (!s) { try { ws.close(1011, 'server error'); } catch (err) { /* already closed */ } }
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      ipCount.set(ip, Math.max(0, (ipCount.get(ip) || 1) - 1));
      if (s && s.ws === ws) {
        s.ws = null;
        s.disconnectedAt = Date.now();
        const room = rooms.get(s.room);
        if (room) {
          const m = room.members.find((x) => x.token === s.token);
          if (room.state === 'active' && m && m.conn !== 'abandoned') { m.conn = 'reconnecting'; m.disconnectedAt = Date.now(); }
          else if (room.state === 'forming' && room.mode !== 'private') leaveRoom(s, 'disconnect');
        }
      }
    });
    ws.on('error', () => {});
  }

  /** Names shown to other players pass the same word filter as the browser; anything else becomes the hero's name. */
  function sanitizeName(n, fallback) {
    const r = Names.checkName(n);
    return r.ok ? r.name : fallback;
  }

  function attach(ws, ip, msg) {
    let s = typeof msg.resume === 'string' ? sessions.get(msg.resume) : null;
    if (s) {
      if (s.ws && s.ws !== ws) { try { s.ws.close(4000, 'replaced by a newer connection'); } catch (e) { /* ignore */ } }
      s.ws = ws; s.ip = ip;
      const room = rooms.get(s.room);
      send(s, { t: 'welcome', token: s.token, resumed: true, wallet: s.wallet });
      if (s.notice) { send(s, s.notice); s.notice = null; } // e.g. the invite room closed while this page was away
      if (room && room.state === 'active') {
        const m = room.members.find((x) => x.token === s.token);
        if (m) {
          m.conn = 'reconnected'; m.reconnectedAt = Date.now(); m.lastActive = Date.now();
          Arena.setControl(room.game, m.slot, 'human', 'reconnected');
          sendStart(room, m);
          // the client starts its event list over after 'start', so it gets the whole event buffer once
          const v = Arena.view(room.game, m.slot, -1);
          m.evSince = send(s, { t: 'snap', s: v }) ? v.evTo : undefined;
        }
      } else if (room && (room.state === 'forming' || room.state === 'funding')) {
        const m = room.members.find((x) => x.token === s.token);
        send(s, roomInfo(room, m ? m.slot : s.slot));
      } else if (room && room.state === 'ended' && room.report) {
        send(s, { t: 'end', report: publicReport(room, s.slot) });
      }
      return s;
    }
    s = { token: crypto.randomBytes(24).toString('base64url'), ws, ip, room: null, slot: -1, state: 'idle', name: 'Wizard', hero: 0, wallet: null, created: Date.now() };
    sessions.set(s.token, s);
    send(s, { t: 'welcome', token: s.token, resumed: false });
    return s;
  }

  function handle(s, msg) {
    switch (msg.t) {
      case 'queue': {
        const mode = ['quick', 'solo', 'private', 'prize'].includes(msg.mode) ? msg.mode : 'quick';
        s.hero = Number.isInteger(msg.hero) ? Math.max(0, Math.min(4, msg.hero)) : 0;
        // matches played (as the browser counts them): only sets the NPC difficulty, never anything on chain
        s.played = Number.isInteger(msg.played) ? Math.max(0, Math.min(9999, msg.played)) : 0;
        // a signed-in wallet always plays under the username saved on its profile
        s.name = (s.wallet && safeHook('accountName', s.wallet)) || sanitizeName(msg.name, Arena.HEROES[s.hero].name);
        if (s.room) {
          const cur = rooms.get(s.room);
          if (cur && cur.state === 'active') {
            const me = cur.game.players[s.slot];
            if (me && me.alive && !me.extracted) return send(s, { t: 'error', error: 'Finish (or leave) your current match first.' });
          }
          leaveRoom(s, 'requeue');
        }
        const room = findOrCreate(mode, s, msg.code, { verified: msg.verified === true });
        if (!room) return send(s, { t: 'error', error: 'The realm servers are full right now. Practice mode is still available.' });
        if (room.error) return send(s, { t: 'error', error: room.error });
        addMember(room, s);
        // a free verified realm is signed now, so the one wallet confirmation happens in the camp, not mid-fight
        if (mode === 'solo' && room.engineMode === 'verified') safeHook('onVerifiedQueue', room);
        if (mode === 'solo' && cfg.soloWarmupMs <= 0) readyRoom(room);
        return;
      }
      case 'start': {
        const room = rooms.get(s.room);
        if (room && room.mode === 'private' && room.hostToken === s.token && room.state === 'forming') readyRoom(room);
        return;
      }
      case 'campDone': { // a solo player finished (or skipped) the camp training: their realm may open
        const room = rooms.get(s.room);
        if (room && room.mode === 'solo' && room.state === 'forming') {
          room.meta.campDone = true;
          if (Date.now() >= room.deadline) readyRoom(room);
        }
        return;
      }
      case 'leave': leaveRoom(s, 'leave'); send(s, { t: 'left' }); return;
      case 'input': {
        const room = rooms.get(s.room);
        if (!room || room.state !== 'active') return;
        const m = room.members.find((x) => x.token === s.token);
        if (!m || m.conn === 'abandoned') return;
        const inp = Arena.sanitizeInput(msg.i);
        s.input = inp; s.inputAt = Date.now();
        const sig = `${Math.round(inp.dx * 4)},${Math.round(inp.dy * 4)},${inp.fire},${inp.ability},${inp.dash},${inp.flask},${inp.interact},${inp.heal},${inp.ult},${Math.round((inp.aim || 0) * 4)}`;
        if (sig !== m.lastInputSig) { m.lastInputSig = sig; m.lastActive = Date.now(); }
        if (m.conn === 'afk' && Date.now() - m.lastActive < 100) { m.conn = 'connected'; Arena.setControl(room.game, m.slot, 'human', 'connected'); }
        return;
      }
      case 'auth': {
        Promise.resolve(safeHook('authenticate', s, msg)).then((wallet) => {
          if (typeof wallet === 'string' && /^0x[0-9a-fA-F]{40}$/.test(wallet)) { s.wallet = wallet; send(s, { t: 'auth', ok: true, wallet }); }
          else send(s, { t: 'auth', ok: false });
        }, () => send(s, { t: 'auth', ok: false }));
        return;
      }
      case 'chain': safeHook('onClientMessage', s, msg, (obj) => send(s, obj)); return;
      case 'ping': send(s, { t: 'pong', c: msg.c, s: Date.now() }); return;
    }
  }

  function publicReport(room, slot) {
    const r = room.report;
    return {
      mode: r.mode, engineMode: room.engineMode, endedAt: r.endedAt, arenaWinner: r.arenaWinner, provisionalWinner: r.provisionalWinner,
      bossKilledBy: r.bossKilledBy, you: slot,
      slots: r.slots.map((x) => ({
        slot: x.slot, human: x.human, name: x.name, hero: x.hero, extracted: x.extracted, abandoned: x.abandoned, alive: x.alive,
        kills: x.kills.length, killedBy: x.killedBy, chests: x.chestsOpened.length,
        essence: x.slot === slot || room.engineMode === 'practice' && x.extracted && r.arenaWinner === x.slot ? x.essenceKnown : undefined,
      })),
    };
  }

  // -------------------------------------------------------------- loop --
  const loop = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      if (room.state === 'forming' && room.mode === 'private') {
        // members keep their seat across a page reload, but a room nobody is connected to closes after privateIdleMs
        const live = room.members.some((m) => { const s = m.token ? sessions.get(m.token) : null; return !!(s && s.ws); });
        if (live) room.idleSince = 0;
        else if (!room.idleSince) room.idleSince = now;
        if (!room.members.length) rooms.delete(room.id);
        else if (now >= room.deadline) cancelRoom(room, 'Invite expired.');
        else if (room.idleSince && now - room.idleSince >= cfg.privateIdleMs) cancelRoom(room, 'The invite room closed because nobody was connected.');
        continue;
      }
      if (room.state === 'forming') {
        // a solo realm also waits for its player to finish or skip the camp training (at most 150 s more)
        const trainingHold = room.mode === 'solo' && !room.meta.campDone && now < room.deadline + cfg.soloTrainingHoldMs;
        if (now >= room.deadline && room.members.length && !trainingHold) readyRoom(room);
        else if (!room.members.length) rooms.delete(room.id);
        continue;
      }
      if (room.state === 'funding') {
        if (now - room.deadline > 5 * 60000) room.cancel('Funding timed out.');
        continue;
      }
      if (room.state === 'active') {
        const g = room.game;
        const inputs = {};
        for (const m of room.members) {
          const s = m.token ? sessions.get(m.token) : null;
          const p = g.players[m.slot];
          if (m.conn === 'abandoned') continue;
          if (s && s.ws) {
            if (m.conn === 'reconnected' && now - (m.reconnectedAt || 0) > 3000) { m.conn = 'connected'; p.conn = 'connected'; }
            const idle = now - m.lastActive;
            if (idle > cfg.afkBotAfterMs && m.conn !== 'bot') { m.conn = 'bot'; Arena.setControl(g, m.slot, 'bot', 'afk'); }
            else if (idle > cfg.afkAfterMs && m.conn === 'connected') { m.conn = 'afk'; p.conn = 'afk'; }
            if (m.conn === 'bot' && idle < 100) { m.conn = 'connected'; Arena.setControl(g, m.slot, 'human', 'connected'); }
            inputs[m.slot] = s.inputAt && now - s.inputAt < 500 ? s.input : {};
          } else {
            const away = now - (m.disconnectedAt || now);
            if (away > cfg.abandonAfterMs) { m.conn = 'abandoned'; m.wasAbandoned = true; Arena.setControl(g, m.slot, 'bot', 'abandoned'); }
            else if (away > cfg.botAfterMs) { if (m.conn !== 'bot') { m.conn = 'bot'; Arena.setControl(g, m.slot, 'bot', 'bot'); } }
            else { m.conn = 'reconnecting'; p.conn = 'reconnecting'; inputs[m.slot] = {}; }
          }
        }
        const events = Arena.step(g, inputs, 1 / cfg.tickHz);
        room.tick++;
        if (events.length) safeHook('onEngineEvents', room, events);
        if (room.tick % cfg.snapEvery === 0 || g.ended) {
          for (const m of room.members) {
            const s = m.token ? sessions.get(m.token) : null;
            // a slow link skips snapshots (the next one replaces them) instead of piling them up
            // each snapshot carries only the events this seat has not been sent yet (m.evSince); a skipped
            // or failed one leaves the cursor, so the next snapshot carries those events too
            if (s && s.ws && s.room === room.id && s.ws.bufferedAmount <= cfg.snapSkipBuffer) {
              const v = Arena.view(g, m.slot, m.evSince == null ? -1 : m.evSince);
              if (send(s, { t: 'snap', s: v })) m.evSince = v.evTo;
            }
          }
        }
        if (g.ended) {
          room.state = 'ended'; room.endedAt = now;
          const rep = Arena.report(g);
          for (const sl of rep.slots) {
            const m = room.members.find((x) => x.slot === sl.slot);
            sl.conn = m ? m.conn : 'npc';
            sl.abandoned = !!(m && (m.conn === 'abandoned' || m.wasAbandoned));
          }
          room.report = rep;
          log('room', room.id, 'ended; extracted mask', rep.extractedMask, 'winner', rep.provisionalWinner);
          safeHook('onMatchEnd', room, rep);
          for (const m of room.members) {
            const s = m.token ? sessions.get(m.token) : null;
            if (s && s.room === room.id) { s.state = 'ended'; send(s, { t: 'end', report: publicReport(room, m.slot) }); }
          }
        }
        continue;
      }
      if ((room.state === 'ended' && now - room.endedAt > cfg.lingerMs) || room.state === 'cancelled') {
        for (const m of room.members) { const s = m.token ? sessions.get(m.token) : null; if (s && s.room === room.id) { s.room = null; s.slot = -1; s.state = 'idle'; } }
        rooms.delete(room.id);
      }
    }
    // session GC: idle, disconnected sessions not in a room
    if (Math.random() < 0.01) {
      for (const [tok, s] of sessions) if (!s.ws && !s.room && now - (s.disconnectedAt || s.created) > 10 * 60000) sessions.delete(tok);
    }
  }, 1000 / cfg.tickHz);
  loop.unref && loop.unref();

  return {
    server, rooms, sessions, cfg, hooks, clientIp, redact,
    setHooks(h) { Object.assign(hooks, h); },
    listen(port = cfg.port, host = cfg.host) {
      return new Promise((resolve) => server.listen(port, host, () => { log(`Potion Panic server on http://localhost:${server.address().port}`); resolve(server.address().port); }));
    },
    close() {
      clearInterval(loop);
      clearInterval(heartbeat);
      for (const c of wss.clients) c.terminate();
      return new Promise((r) => server.close(() => r()));
    },
  };
}

/** Start the production server: default config from env, optional chain hooks, listen on PORT. */
function main() {
  const app = createServer();
  // Optional chain integration module (owned by the Zama layer): server/chain-hooks.cjs
  try {
    const chainHooks = require('./chain-hooks.cjs');
    if (chainHooks && typeof chainHooks.install === 'function') chainHooks.install(app);
  } catch (e) {
    // Only "chain-hooks.cjs is absent" is silent; a missing dependency inside it is reported.
    const absent = e.code === 'MODULE_NOT_FOUND' && /chain-hooks\.cjs/.test(String(e.message).split('\n')[0]);
    if (!absent) console.error('chain hooks failed to load:', redact(e.message));
  }
  app.listen();
  return app;
}

module.exports = { createServer, main, redact };

if (require.main === module) main();
