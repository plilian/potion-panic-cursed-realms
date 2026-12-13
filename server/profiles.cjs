'use strict';
/*
 * Wallet profiles. Signing in with a wallet is the login: the server keeps one record per address
 * with match totals, per-wizard mastery XP and the last 40 matches.
 *
 * Where each number comes from:
 *   - online and verified matches are recorded here by the server from its own match log
 *     (the browser cannot edit them);
 *   - practice matches run in the browser, so a signed-in player's browser reports them and they are
 *     kept in a separate `practice` block, labelled as self-reported;
 *   - prize money is never stored here: the profile page reads it from the realm contract on Sepolia
 *     using the realm ids listed in the history.
 *
 * Stored as JSON in data/profiles.json (git-ignored). Nothing secret is kept: addresses, names and
 * public match facts only. Verified matches store no essence values (those stay encrypted on chain).
 */
const fs = require('node:fs');
const path = require('node:path');
const Names = require('../web/names.js');

const HISTORY = 40;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function blankTotals() {
  return { matches: 0, wins: 0, escapes: 0, kills: 0, chests: 0, crits: 0, wards: 0, elites: 0, bosses: 0, bestLoot: 0 };
}

function createProfileStore(file, { log = () => {} } = {}) {
  let db = { version: 1, wallets: {} };
  try {
    db = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!db || typeof db.wallets !== 'object') db = { version: 1, wallets: {} };
  } catch (e) { /* first run: no file yet */ }

  let timer = null;
  // a temporary file plus rename: a crash mid-write never leaves a truncated profiles.json
  function writeNow() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, file);
  }
  function save() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      try { writeNow(); } catch (e) { log('profile save failed', e.message); }
    }, 400);
    if (timer.unref) timer.unref();
  }

  function get(address, create) {
    if (!ADDR.test(String(address || ''))) return null;
    const key = address.toLowerCase();
    let p = db.wallets[key];
    if (!p && create) {
      p = db.wallets[key] = { address, name: '', firstSeen: Date.now(), lastSeen: Date.now(), totals: blankTotals(), practice: blankTotals(), heroes: {}, history: [] };
    }
    return p || null;
  }

  /**
   * One finished match for one wallet. `m` = { mode, room, realmId, hero, heroKey, name, extracted, alive,
   * win (true / false / null when the contract decides), kills, chests, crits, wards, elites, boss, loot (or null), xp }.
   */
  function record(address, m, { practice = false } = {}) {
    const p = get(address, true);
    if (!p) return null;
    const t = practice ? p.practice : p.totals;
    t.matches++;
    if (m.win === true) t.wins++;
    if (m.extracted) t.escapes++;
    t.kills += m.kills | 0; t.chests += m.chests | 0; t.crits += m.crits | 0; t.wards += m.wards | 0; t.elites += m.elites | 0;
    if (m.boss) t.bosses++;
    if (m.extracted && typeof m.loot === 'number') t.bestLoot = Math.max(t.bestLoot, m.loot);
    const h = p.heroes[m.heroKey] || (p.heroes[m.heroKey] = { played: 0, wins: 0, escapes: 0, xp: 0 });
    h.played++; if (m.win === true) h.wins++; if (m.extracted) h.escapes++;
    h.xp += Math.max(0, m.xp | 0);
    p.lastSeen = Date.now();
    p.history.unshift({
      at: Date.now(), mode: practice ? 'practice' : m.mode, room: m.room || null, realmId: m.realmId || null, slot: Number.isInteger(m.slot) ? m.slot : null,
      hero: m.heroKey, result: m.win === true ? 'champion' : m.extracted ? 'escaped' : m.alive ? 'lost' : 'fallen',
      winKnown: m.win !== null, kills: m.kills | 0, chests: m.chests | 0, loot: typeof m.loot === 'number' ? m.loot : null, xp: m.xp | 0,
      selfReported: !!practice,
    });
    p.history.length = Math.min(p.history.length, HISTORY);
    save();
    return p;
  }

  /** Practice results come from the browser: clamp them to what one 4-minute match can produce. */
  function recordPractice(address, body, heroKeys) {
    const n = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
    const hero = n(body.hero, heroKeys.length - 1);
    return record(address, {
      mode: 'practice', hero, heroKey: heroKeys[hero], name: typeof body.name === 'string' ? body.name : '',
      extracted: !!body.extracted, alive: !!body.alive, win: !!body.win,
      kills: n(body.kills, 3), chests: n(body.chests, 12), crits: n(body.crits, 6), wards: n(body.wards, 1), elites: n(body.elites, 2),
      boss: !!body.boss, loot: body.extracted ? n(body.loot, 2000) : null, xp: n(body.xp, 500),
    }, { practice: true });
  }

  /** Set the wallet's username. Names are checked by web/names.js and are unique across wallets. */
  function setName(address, requested) {
    const r = Names.checkName(requested);
    if (!r.ok) return { ok: false, error: r.reason };
    const key = Names.nameKey(r.name), me = String(address).toLowerCase();
    // an empty key (no letters or digits left after folding) never counts as taken
    for (const [addr, q] of Object.entries(db.wallets)) {
      if (key && addr !== me && q.name && Names.nameKey(q.name) === key) return { ok: false, error: 'That name is taken. Please pick another.' };
    }
    const p = get(address, true);
    if (!p) return { ok: false, error: 'Bad address' };
    p.name = r.name; p.lastSeen = Date.now();
    save();
    return { ok: true, name: r.name };
  }
  function nameOf(address) { const p = get(address, false); return (p && p.name) || null; }

  function view(address) {
    const p = get(address, false);
    if (!p) return { address, name: '', totals: blankTotals(), practice: blankTotals(), heroes: {}, history: [], firstSeen: null };
    return p;
  }

  return { record, recordPractice, setName, nameOf, view, flush() { if (timer) { clearTimeout(timer); timer = null; try { writeNow(); } catch (e) { /* ignore */ } } } };
}

module.exports = { createProfileStore };
