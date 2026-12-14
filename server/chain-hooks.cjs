/*
 * Zama / Sepolia layer for the authoritative server (loaded automatically by server.cjs when present).
 *
 * The server NEVER sends transactions, never holds player keys and never holds any confidential game
 * value. It only:
 *   - serves public chain config and Sign-In-With-Ethereum (nonce -> signature -> session token)
 *   - signs rosters (who may join which realm), proximity attestations (hex / chest) and the final report
 *   - verifies hex transactions reported by clients and applies the KMS-decrypted outcome to the match
 * Everything is optional: without ATTESTOR_PRIVATE_KEY + a deployment file the game runs practice-only.
 */
'use strict';

const MAX_BODY = 4096;
const POLL_MS = 5000;
const JOIN_POLL_MS = 2000; // a Verified Match opens as soon as its join is on chain, so this check runs more often

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** Host names compare without scheme, path, default port, trailing dot or case. */
function normHost(h) {
  return String(h || '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/.*$/, '').replace(/:(443|80)$/, '').replace(/\.$/, '');
}

function install(app) {
  // every log line passes the server's redact(): no RPC key or attestor key ever reaches the logs
  const redact = typeof app.redact === 'function' ? app.redact : require('./server.cjs').redact;
  const log = (...a) => { if (app.cfg.log) console.log(new Date().toISOString(), '[chain]', ...a.map(redact)); };
  const path = require('node:path');
  const Arena = require('../web/engine.js');
  const profiles = require('./profiles.cjs').createProfileStore(
    process.env.PROFILES_FILE || path.join(__dirname, '..', 'data', 'profiles.json'), { log });
  const heroKeys = Arena.HEROES.map((h) => h.key);
  // Signed final reports, kept so a player who left the results screen (or closed the tab) can still finalize
  // their realm later from their own browser. A report holds no secret: it is the public finalize() calldata.
  const fs = require('node:fs');
  const reportsFile = process.env.REPORTS_FILE || path.join(__dirname, '..', 'data', 'reports.json');
  let reports = {};
  try { reports = JSON.parse(fs.readFileSync(reportsFile, 'utf8')) || {}; } catch {}
  const keepReport = (rep) => {
    reports[rep.realmId.toLowerCase()] = { ...rep, at: Date.now() };
    const ids = Object.keys(reports).sort((a, b) => reports[b].at - reports[a].at);
    for (const id of ids.slice(300)) delete reports[id];
    try {
      // write a temporary file and rename it, so a crash mid-write never leaves a truncated reports.json
      fs.mkdirSync(path.dirname(reportsFile), { recursive: true });
      const tmp = reportsFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(reports));
      fs.renameSync(tmp, reportsFile);
    } catch (e) { log('could not save reports', e.message); }
  };
  // PUBLIC_HOST (for example potionpanic.example.com): the only host the sign-in message names and accepts.
  // Unset (local development), the message uses the request's Host header.
  const publicHost = normHost(process.env.PUBLIC_HOST);
  const hostAllowed = (req) => {
    if (!publicHost) return true;
    if (normHost(req.headers.host) !== publicHost) return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try { return normHost(new URL(String(origin)).host) === publicHost; } catch { return false; }
  };
  // small per-address limit on /api/auth/* (nonces are cheap to ask for, and each one is kept for 5 minutes)
  const authLimit = Math.max(1, Math.floor(Number(process.env.AUTH_RATE_PER_MIN)) || 30);
  const authHits = new Map();
  let authSwept = 0;
  const authAllowed = (ip) => {
    const now = Date.now();
    if (now - authSwept > 60_000) { authSwept = now; for (const [k, v] of authHits) if (now - v.start >= 60_000) authHits.delete(k); }
    let h = authHits.get(ip);
    if (!h || now - h.start >= 60_000) authHits.set(ip, (h = { start: now, n: 0 }));
    return ++h.n <= authLimit;
  };
  const bearer = (req) => { const m = /^Bearer\s+([0-9a-f]{20,})$/i.exec(req.headers.authorization || ''); return m ? m[1] : null; };
  let bridge = { enabled: false, publicConfig: () => null };
  let reportToEvents = () => [];
  const ready = import('./chain-bridge.mjs')
    .then((m) => {
      reportToEvents = m.reportToEvents;
      bridge = m.createChainBridge(m.loadChainConfig(process.env));
      if (bridge.enabled) log('verified mode enabled; realms', bridge.cfg.realms, 'attestor', bridge.attestor);
      else log('verified mode disabled:', bridge.reason || 'no configuration');
    })
    .catch((e) => log('chain bridge unavailable:', e.message));

  // per-room chain state: room.meta.chain = { realmId, roster, actions: Map(actionId -> {slot,target,kind}), resolved:Set }
  const chainOf = (room) => room && room.meta && room.meta.chain;

  app.setHooks({
    async onHttpRequest(req, res, url, { json, clientIp }) {
      try {
        if (url.pathname.startsWith('/api/auth/') && !authAllowed(clientIp ? clientIp(req) : req.socket.remoteAddress || 'x')) {
          json(res, 429, { error: 'Too many sign-in attempts. Please wait a minute and try again.' });
          return true;
        }
        await ready;
        if (url.pathname === '/api/chain/config' && req.method === 'GET') {
          const c = bridge.enabled ? bridge.publicConfig() : null;
          json(res, 200, c ? { enabled: true, ...c } : { enabled: false });
          return true;
        }
        if (url.pathname === '/api/chain/report' && req.method === 'GET') {
          const id = String(url.searchParams.get('realm') || '').toLowerCase();
          const rep = /^0x[0-9a-f]{64}$/.test(id) ? reports[id] : null;
          if (rep) json(res, 200, { report: { realmId: rep.realmId, extractedMask: rep.extractedMask, events: rep.events, sig: rep.sig } });
          else json(res, 404, { error: 'No report for that realm yet' });
          return true;
        }
        // Usernames for a few wallets (the season winners on the profile page). Names are public: they are
        // shown to everyone in matches. Unknown wallets are left out.
        if (url.pathname === '/api/names' && req.method === 'GET') {
          const out = {};
          const list = String(url.searchParams.get('a') || '').split(',').slice(0, 12);
          for (const a of list) {
            if (!/^0x[0-9a-fA-F]{40}$/.test(a)) continue;
            const n = profiles.nameOf(a);
            if (n) out[a.toLowerCase()] = n;
          }
          json(res, 200, out);
          return true;
        }
        if (url.pathname === '/api/auth/nonce' && req.method === 'POST') {
          if (!bridge.enabled) { json(res, 503, { error: 'Verified mode is not enabled on this server.' }); return true; }
          if (!hostAllowed(req)) { json(res, 403, { error: `Please sign in from https://${publicHost}` }); return true; }
          const body = await readBody(req);
          if (!/^0x[0-9a-fA-F]{40}$/.test(String(body.address || ''))) { json(res, 400, { error: 'Bad address' }); return true; }
          json(res, 200, bridge.issueNonce(body.address, publicHost || req.headers.host || 'potion-panic'));
          return true;
        }
        // Wallet profile: the signed-in wallet is the account.
        if (url.pathname === '/api/profile' && (req.method === 'GET' || req.method === 'POST')) {
          const address = bridge.enabled ? bridge.authAddress(bearer(req)) : null;
          if (!address) { json(res, 401, { error: 'Sign in with your wallet to see your profile.' }); return true; }
          if (req.method === 'POST') {
            const body = await readBody(req);
            if (typeof body.setName === 'string') {
              const r = profiles.setName(address, body.setName);
              if (!r.ok) { json(res, 400, { error: r.error }); return true; }
            } else profiles.recordPractice(address, body, heroKeys);
          }
          json(res, 200, profiles.view(address));
          return true;
        }
        if (url.pathname === '/api/auth/verify' && req.method === 'POST') {
          if (!bridge.enabled) { json(res, 503, { error: 'Verified mode is not enabled on this server.' }); return true; }
          const body = await readBody(req);
          try { json(res, 200, await bridge.verifySignIn(body)); } catch (e) { json(res, 401, { error: redact(e.message) || 'Sign-in rejected' }); }
          return true;
        }
      } catch (e) {
        json(res, 400, { error: 'Bad request' });
        return true;
      }
      return false;
    },

    accountName(wallet) { return profiles.nameOf(wallet); },

    async authenticate(session, msg) {
      await ready;
      if (!bridge.enabled || typeof msg.token !== 'string') return null;
      return bridge.authAddress(msg.token) || null;
    },

    engineModeFor(room) {
      // Prize realms are always verified (hidden values live only on-chain). A solo room becomes a free
      // verified realm when its creator asked for it and is signed in.
      if (room.mode === 'prize') return 'verified';
      if (room.mode === 'solo' && room.meta && room.meta.verified && bridge.enabled) return 'verified';
      return 'practice';
    },

    /** Prize roster: sign it, hand it to every member, wait until the contract says ACTIVE. */
    async onPrizeRosterFormed(room) {
      await ready;
      if (!bridge.enabled) return false;
      const wallets = [];
      let humanMask = 0;
      for (const m of room.members) { if (m.wallet) { wallets[m.slot] = m.wallet; humanMask |= 1 << m.slot; } }
      const roster = await bridge.signRoster({ wallets, humanMask, entry: BigInt(bridge.cfg.entry) });
      room.meta.chain = { realmId: roster.realmId, roster, funded: true, actions: new Map(), resolved: new Set() };
      log('room', room.id, 'roster signed; realm', roster.realmId, 'humans', humanMask.toString(2));
      room.broadcast({ t: 'chain', op: 'roster', roster, slots: room.members.map((m) => ({ slot: m.slot, wallet: m.wallet })) });
      const deadline = roster.joinDeadline * 1000 + 30_000;
      let lastStatus = -1;
      while (Date.now() < deadline) {
        if (room.state === 'cancelled') return false;
        await new Promise((r) => setTimeout(r, POLL_MS));
        let info;
        try { info = await bridge.realmInfo(roster.realmId); } catch (e) { continue; }
        if (info.status !== lastStatus) {
          lastStatus = info.status;
          room.broadcast({ t: 'chain', op: 'funding', realmId: roster.realmId, status: info.status, joinedMask: info.joinedMask, confirmedMask: info.confirmedMask, humanMask });
        }
        if (info.status === 2) return true; // Active: all deposits verified
        if (info.status >= 5) return false; // Refunding / Cancelled
      }
      return false;
    },

    onRoomCreated(room) {},

    /** Free verified realm: sign the roster while the player is still in the camp queue. */
    async onVerifiedQueue(room) {
      await ready;
      if (!bridge.enabled || chainOf(room) || room.meta.signing) return;
      const m = room.members.find((x) => x.wallet);
      if (!m) return;
      room.meta.signing = true;
      try {
        const wallets = []; wallets[m.slot] = m.wallet;
        const humanMask = 1 << m.slot;
        // the realm's clock starts at the join in the camp, so it gets the camp wait on top of the match length
        const roster = await bridge.signRoster({ wallets, humanMask, entry: 0n, duration: Number(bridge.cfg.duration) + 180 });
        room.meta.chain = { realmId: roster.realmId, roster, funded: false, actions: new Map(), resolved: new Set() };
        log('room', room.id, 'verified roster signed in the queue; realm', roster.realmId);
        room.broadcast({ t: 'chain', op: 'roster', roster, slots: room.members.map((x) => ({ slot: x.slot, wallet: x.wallet })) });
      } catch (e) { log('verified roster failed', e.message); }
    },

    /** Resolves true once the player's joinRealm is on chain (the realm is Active), false on timeout. */
    async awaitVerifiedJoin(room) {
      await ready;
      if (!bridge.enabled) return false;
      if (!chainOf(room)) await this.onVerifiedQueue(room);
      const c = chainOf(room);
      if (!c) return false;
      const deadline = Date.now() + 150_000; // time for the wallet confirmation and one Sepolia block
      while (Date.now() < deadline) {
        if (room.state === 'cancelled') return false;
        let info = null;
        try { info = await bridge.realmInfo(c.realmId); } catch (e) { /* RPC hiccup: try again */ }
        if (info && info.status === 2 && info.joinedMask) {
          room.broadcast({ t: 'chain', op: 'funding', realmId: c.realmId, status: info.status, joinedMask: info.joinedMask, confirmedMask: info.confirmedMask, humanMask: c.roster.humanMask });
          return true;
        }
        await new Promise((r) => setTimeout(r, JOIN_POLL_MS));
      }
      return false;
    },

    async onMatchStart(room) {
      // free verified solo realm: roster with one human, no deposit
      if (room.engineMode !== 'verified' || chainOf(room)) return;
      await ready;
      if (!bridge.enabled) return;
      const wallets = [];
      let humanMask = 0;
      for (const m of room.members) if (m.wallet) { wallets[m.slot] = m.wallet; humanMask |= 1 << m.slot; }
      if (!humanMask) return;
      const roster = await bridge.signRoster({ wallets, humanMask, entry: 0n });
      room.meta.chain = { realmId: roster.realmId, roster, funded: false, actions: new Map(), resolved: new Set() };
      room.broadcast({ t: 'chain', op: 'roster', roster, slots: room.members.map((m) => ({ slot: m.slot, wallet: m.wallet })) });
    },

    /** Private engine events: issue attestations only to the acting player. */
    onEngineEvents(room, events) {
      const c = chainOf(room);
      if (!c || !bridge.enabled) return;
      for (const e of events) {
        if (e.type === 'hexRequest') {
          c.actions.set(e.actionId, { kind: 1, slot: e.slot, target: e.target });
          bridge
            .signAction(c.realmId, 1, e.slot, e.target, e.actionId)
            .then((att) => room.sendTo(e.slot, { t: 'chain', op: 'hexAttest', realmId: c.realmId, att }))
            .catch((err) => log('hex attestation failed', err.message));
        } else if (e.type === 'chestOpened' && room.members.some((m) => m.slot === e.slot && m.wallet)) {
          c.actions.set(`c${e.chestId}`, { kind: 2, slot: e.slot, target: e.chestId });
          const actionId = 0x40000000 + e.chestId; // disjoint from engine hex action ids
          bridge
            .signAction(c.realmId, 2, e.slot, e.chestId, actionId)
            .then((att) => room.sendTo(e.slot, { t: 'chain', op: 'chestAttest', realmId: c.realmId, att }))
            .catch((err) => log('chest attestation failed', err.message));
        }
      }
    },

    /**
     * Clients report their tx hashes; the server verifies on-chain and applies only KMS-decrypted results.
     * Results carry the realmId: they can arrive after the player has moved on to another match.
     */
    onClientMessage(session, msg, reply) {
      const room = app.rooms.get(session.room);
      const c = chainOf(room);
      if (!c || !bridge.enabled) return;
      if (msg.op === 'hexTx' && typeof msg.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(msg.txHash)) {
        const a = c.actions.get(msg.actionId | 0);
        const m = room.members.find((x) => x.token === session.token);
        if (!a || !m || a.slot !== m.slot || c.resolved.has(msg.actionId | 0)) return;
        c.resolved.add(msg.actionId | 0);
        bridge
          .resolveHex({ realmId: c.realmId, actionId: msg.actionId | 0, slot: a.slot, target: a.target, txHash: msg.txHash })
          .then((r) => {
            const applied = room.applyHexByte(msg.actionId | 0, r.result);
            room.broadcast({ t: 'chain', op: 'hexVerified', realmId: c.realmId, slot: a.slot, target: a.target, actionId: msg.actionId | 0, tier: r.tier, txHash: msg.txHash, handle: r.handle, decryptMs: r.decryptMs, applied });
          })
          .catch((err) => {
            log('hex verification failed', err.message);
            reply({ t: 'chain', op: 'hexFailed', realmId: c.realmId, actionId: msg.actionId | 0, error: 'Verification failed: the flask fizzles (no result is invented).' });
          });
      } else if (msg.op === 'chestTx' && typeof msg.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(msg.txHash)) {
        // only a chest this wizard really opened, and only once (each check waits up to 120 s for a receipt)
        const m = room.members.find((x) => x.token === session.token);
        const key = `c${msg.chestId | 0}`;
        const a = c.actions.get(key);
        if (!m || !a || a.kind !== 2 || a.slot !== m.slot || c.resolved.has(key)) return;
        c.resolved.add(key);
        bridge
          .verifyChestTx({ realmId: c.realmId, slot: m.slot, chestId: a.target, txHash: msg.txHash })
          .then((ok) => room.broadcast({ t: 'chain', op: 'chestVerified', realmId: c.realmId, slot: m.slot, chestId: a.target, ok, txHash: msg.txHash }))
          .catch((err) => { c.resolved.delete(key); log('chest verification failed', err.message); }); // a timeout can be checked again
      } else if (msg.op === 'realm') {
        reply({ t: 'chain', op: 'roster', roster: c.roster });
        if (c.report) reply({ t: 'chain', op: 'report', report: c.report });
      }
    },

    /** Sign the final gameplay report; any participant (or anyone) can submit finalize() with it. */
    async onMatchEnd(room, report) {
      const c = chainOf(room);
      // record every signed-in wizard in this match on their wallet profile
      const verified = room.engineMode === 'verified';
      for (const m of room.members) {
        if (!m.wallet) continue;
        try {
          const st = Arena.slotStats(report, m.slot);
          const win = verified ? null : report.arenaWinner === m.slot; // verified winners are decided by the contract
          const sl = report.slots.find((x) => x.slot === m.slot) || {};
          const hero = Math.max(0, Math.min(heroKeys.length - 1, sl.hero | 0));
          const xp = Arena.matchXp(Object.assign({}, st, { win: !!win })).reduce((a, x) => a + x[1], 0);
          profiles.record(m.wallet, Object.assign(st, {
            mode: room.mode === 'prize' ? 'prize' : verified ? 'verified' : room.mode, room: room.id, slot: m.slot, realmId: c ? c.realmId : null,
            hero, heroKey: heroKeys[hero], name: m.name, win, loot: verified || !st.extracted ? null : sl.essenceKnown, xp,
          }));
        } catch (e) { log('profile record failed', e.message); }
      }
      if (!c || !bridge.enabled) return;
      try {
        const events = reportToEvents(report);
        const signed = await bridge.signReport(c.realmId, report.extractedMask & 0x0f, events);
        c.report = signed;
        keepReport(signed);
        room.broadcast({ t: 'chain', op: 'report', report: signed });
        log('room', room.id, 'report signed', c.realmId, 'events', events.length);
      } catch (e) {
        log('report signing failed', e.message);
      }
    },
  });
}

module.exports = { install, normHost };
