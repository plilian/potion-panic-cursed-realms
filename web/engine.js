/*
 * Potion Panic: Cursed Realms: shared match simulation (browser + Node).
 *
 * ============================================================================
 *  INTEGRATION HOOKS (for the Zama / Sepolia layer)
 * ============================================================================
 *  Arena.create(players, { seed, mode, secretSeed, config })
 *    players: [{ name, hero, human: true, wallet? }]   (missing slots → NPC rivals)
 *    mode:    'practice': hidden traits and chest loot are generated with
 *                          crypto randomness held in g.secrets and resolved locally.
 *                          LABEL IN UI: "Simulated secrets: practice".
 *             'verified': g.secrets === null. The engine holds NO hidden traits,
 *                          or chest values. Confidential outcomes come
 *                          from the chain through applyHexResult().
 *
 *  Arena.step(g, inputs, dt) → array of events created during this step
 *    (including private events: never broadcast those; use Arena.view()).
 *
 *  Events relevant to the chain layer:
 *    { type:'hexRequest', actionId, slot, target, targetId, element, t, private: slot }
 *        Emitted at throw time for HUMAN throwers in verified mode.
 *        target = chain entity index (the Warden 4, elites 5 and 6; the contract rejects any other).
 *        The flask then flies + seals; resolve with applyHexResult().
 *    { type:'chestOpened', slot, chestId, t }            (verified mode, humans and NPCs)
 *    { type:'kill', victim, killer, t }                  killer = slot, or -1 (monster/environment)
 *    { type:'extract', slot, t }
 *    { type:'bossKill', slot, t } / { type:'eliteKill', slot, chainId, t }
 *
 *  Arena.applyHexResult(g, actionId, code) → boolean
 *    code: 0 resisted, 1 normal, 2 critical, 3 boss ward shattered (the only value the contract publishes).
 *    If no result arrives within config.hexTimeout seconds the flask fizzles
 *    ('hexUnresolved' event). The engine never fabricates a verified result.
 *
 *  Arena.applyHexByte(g, actionId, byte): same, from the publicly decrypted result byte (= the tier).
 *  Arena.report(g).chainEvents: ordered [[1,victim,killer|255],[2,slot,chestId],[3,slot|255,0]]
 *  Arena.report(g).extractedMask: bit i set when wizard slot i extracted.
 *  Arena.view(g, viewerSlot) → redacted snapshot (no traits, no other players'
 *    inventories/essence, no chest contents, no private events of others).
 *  Arena.view(g, viewerSlot, sinceId) → same, but only events with id > sinceId, plus
 *    evTo (pass it as sinceId next time; start from -1 to get the whole buffer).
 *  Arena.report(g) → end-of-match report for the settlement layer.
 *  Arena.setControl(g, slot, control, conn) → 'human' | 'bot' (defensive AI) | 'npc'.
 * ============================================================================
 */
(function (root, factory) {
  const world = typeof module === 'object' && module.exports ? require('./world.js') : root.World;
  const api = factory(world);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Arena = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (World) {
  'use strict';

  const { W, H, CX, CY, ARENA_R } = World;
  const TAU = Math.PI * 2;
  const SLOTS = 4; // wizards per match: ids 0-3
  const BOSS_ID = 4; // the Warden; the two elites are 5 and 6 (same ids as the contract)

  const ELEMENTS = ['Ember', 'Frost', 'Venom', 'Arcane'];
  const ELEMENT_COLORS = ['#ff7a45', '#7fe3ff', '#a8eb6a', '#c59bff'];
  const HEX_CODES = ['RESISTED', 'HIT', 'CRITICAL', 'WARD SHATTERED'];
  const HEAL_COST = 3, FLASK_COST = 2; // herbs: the only consumable resource

  const HEROES = [
    {
      key: 'ember', name: 'Ember', title: 'The Firestarter', element: 0, color: '#ff7a45', dark: '#8e2f2a', light: '#ffd08a',
      hp: 94, speed: 209, role: 'Burst damage',
      blurb: 'Explosive fireballs and a devastating meteor. Fragile up close.',
      primary: { name: 'Fireball', speed: 560, dmg: 10, cd: 0.44, r: 9, life: 0.85, splash: 44, splashDmg: 4, burn: 1.2 },
      ability: { name: 'Flame Burst', cd: 8 }, ult: { name: 'Meteor' },
    },
    {
      key: 'frost', name: 'Frost', title: 'The Snowmancer', element: 1, color: '#7fe3ff', dark: '#2f5c9a', light: '#e6fbff',
      hp: 110, speed: 202, role: 'Control',
      blurb: 'Piercing ice shards slow everything. Frost Nova roots attackers.',
      primary: { name: 'Ice Shard', speed: 740, dmg: 13, cd: 0.46, r: 7, life: 0.78, pierce: 2, slow: 1.2 },
      ability: { name: 'Frost Nova', cd: 9.5 }, ult: { name: 'Blizzard' },
    },
    {
      key: 'bramble', name: 'Bramble', title: 'The Wild Alchemist', element: 2, color: '#a8eb6a', dark: '#2f6e45', light: '#e6ffc2',
      hp: 112, speed: 198, role: 'Traps & sustain',
      blurb: 'Poison seeds tick down foes. Plant thorn traps on key routes.',
      primary: { name: 'Venom Seed', speed: 540, dmg: 9, cd: 0.4, r: 8, life: 0.9, poison: 3 },
      ability: { name: 'Thorn Trap', cd: 7.5 }, ult: { name: 'Overgrowth' },
    },
    {
      key: 'vesper', name: 'Vesper', title: 'The Voidwalker', element: 3, color: '#c59bff', dark: '#4f3590', light: '#f0e2ff',
      hp: 90, speed: 227, role: 'Mobility',
      blurb: 'Rapid arcane bolts and a short-cooldown blink. Hard to pin down.',
      primary: { name: 'Arcane Bolt', speed: 820, dmg: 10, cd: 0.29, r: 6, life: 0.62 },
      ability: { name: 'Blink', cd: 6 }, ult: { name: 'Void Rift' },
    },
    {
      key: 'sol', name: 'Sol', title: 'The Sun Keeper', element: 0, color: '#ffd166', dark: '#9a6a2c', light: '#fff4c9',
      hp: 120, speed: 198, role: 'Defense & healing',
      blurb: 'Long-range light lances, a radiant shield and a healing Sunburst.',
      primary: { name: 'Light Lance', speed: 920, dmg: 15, cd: 0.52, r: 7, life: 0.74 },
      ability: { name: 'Radiant Shield', cd: 11 }, ult: { name: 'Sunburst' },
    },
  ];

  const NPC_NAMES = ['Moss', 'Pip', 'Thistle', 'Nox', 'Sunny', 'Wisp', 'Bramblejack', 'Ivy', 'Cinder', 'Quill', 'Rook', 'Fennel'];

  const PROFILES = {
    aggressive: { aggr: 0.9, greed: 0.4, explore: 0.3, caution: 0.25, trick: 0.25, hunt: 0.55, extractAt: 70 },
    collector: { aggr: 0.35, greed: 0.95, explore: 0.5, caution: 0.5, trick: 0.2, hunt: 0.2, extractAt: 50 },
    explorer: { aggr: 0.4, greed: 0.6, explore: 0.95, caution: 0.45, trick: 0.3, hunt: 0.3, extractAt: 60 },
    trickster: { aggr: 0.6, greed: 0.5, explore: 0.5, caution: 0.4, trick: 0.95, hunt: 0.4, extractAt: 62 },
    survivor: { aggr: 0.3, greed: 0.55, explore: 0.4, caution: 0.95, trick: 0.3, hunt: 0.15, extractAt: 40 },
    hunter: { aggr: 0.75, greed: 0.35, explore: 0.4, caution: 0.35, trick: 0.3, hunt: 0.95, extractAt: 80 },
  };
  const PROFILE_NAMES = Object.keys(PROFILES);

  const MONSTERS = {
    slime: { hp: 42, speed: 92, r: 18, aggro: 250, essence: 3, reagents: 1 },
    imp: { hp: 34, speed: 112, r: 16, aggro: 330, essence: 4, reagents: 1 },
    golem: { hp: 96, speed: 62, r: 24, aggro: 270, essence: 7, reagents: 2 },
    eliteGolem: { hp: 360, speed: 72, r: 34, aggro: 520, essence: 30, reagents: 4, dr: 0.2 },
    eliteImp: { hp: 280, speed: 118, r: 28, aggro: 560, essence: 30, reagents: 4, dr: 0.2 },
    boss: { hp: 1250, speed: 70, r: 54, aggro: 680, essence: 60, reagents: 6, dr: 0.5 },
    dummy: { hp: 120, speed: 0, r: 20, aggro: 0, essence: 0, reagents: 0 },
  };

  const DEFAULT_CONFIG = {
    duration: 240, elitesAt: 60, bossAt: 110, portalsAt: 150, panicAt: 195,
    hexTimeout: 90, truce: 0, countdown: 3, ults: true, hazards: true, npcVsHuman: 0.9, npcAimVsHuman: 1.6, humanGrace: 0, npcChestAt: 20, npcDamage: 0.85, sealTime: 1.1, extractTime: 3, ringStart: 1500, ringEnd: 300,
  };

  // ------------------------------------------------------------------ utils --
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const angleTo = (a, b) => Math.atan2(b.y - a.y, b.x - a.x);
  const num = (v, a, b, d = 0) => (Number.isFinite(v) ? clamp(v, a, b) : d);

  function rnd(g) {
    let t = (g.rs = (g.rs + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function cryptoRandom() {
    if (globalThis.crypto && globalThis.crypto.getRandomValues) {
      const a = new Uint32Array(1);
      globalThis.crypto.getRandomValues(a);
      return a[0] / 4294967296;
    }
    // Node < 19 fallback
    try { return require('node:crypto').randomInt(0, 2 ** 32) / 4294967296; } catch (e) { return Math.random(); }
  }

  function makeSecrets(secretSeed, humans) {
    const r = secretSeed != null ? World.mulberry(secretSeed) : cryptoRandom;
    const roll = (n) => Math.floor(r() * n);
    const traits = {};
    for (let id = 0; id < 7; id++) {
      const weak = roll(4);
      const res = (weak + 1 + roll(3)) % 4; // independent of weakness except ≠
      traits[id] = { weak, res };
      if (id === BOSS_ID) traits[id].ward = roll(4);
    }
    const early = {}; // values the "transparent chain" demo looked at before the chest was opened
    const chestValue = () => 8 + roll(16) + (roll(16) === 0 ? 48 : 0);
    return {
      traits,
      chestValue,
      peekChest(id) { if (!(id in early)) early[id] = chestValue(); return early[id]; },
      takeChest(id) { const v = id in early ? early[id] : chestValue(); delete early[id]; return v; },
    };
  }

  // ---------------------------------------------------------------- create --
  /** Match difficulty from how many matches the person has played (not random): the first match is 13%
   *  easier, it reaches normal by the fifth, then keeps rising slowly to +10% after about 14 matches. */
  function difficultyFor(played) {
    const n = Math.max(0, Math.floor(Number(played) || 0));
    return n < 4 ? [0.87, 0.91, 0.94, 0.97][n] : Math.min(1.1, 1 + (n - 4) * 0.01);
  }
  /** NPC rivals are a mix of skill tiers around the match difficulty, so each one fights differently. */
  const NPC_TIERS = { Novice: 0.85, Adept: 1, Veteran: 1.15 };
  const TIER_MIX = [[], ['Adept'], ['Novice', 'Veteran'], ['Novice', 'Adept', 'Veteran']];

  function create(players = [], opts = {}) {
    if (typeof opts === 'number') opts = { seed: opts };
    const seed = (opts.seed ?? Date.now()) >>> 0;
    const mode = opts.mode === 'verified' ? 'verified' : 'practice';
    const cfg = Object.assign({}, DEFAULT_CONFIG, opts.config || {});
    cfg.difficulty = opts.difficulty != null ? clamp(Number(opts.difficulty) || 1, 0.7, 1.3) : opts.played != null ? difficultyFor(opts.played) : 1;
    const g = {
      seed, mode, cfg, rs: seed | 0, time: 0, tick: 0, phase: 'explore', ended: false, countdown: cfg.countdown || 0, cdShown: 0,
      players: [], monsters: [], shots: [], pickups: [], flasks: [], zones: [], telegraphs: [],
      chests: World.CHESTS.map((c) => ({ id: c.id, x: c.x, y: c.y, open: false, openedBy: -1, hidden: !!c.hidden })),
      destructibles: World.DESTRUCTIBLES.map((d) => ({ id: d.id, x: d.x, y: d.y, r: d.r, kind: d.kind, hp: 20, alive: true })),
      thorns: World.THORNS.map((t) => ({ id: t.id, x: t.x, y: t.y, armed: true, rearm: 0 })),
      events: [], fresh: [], log: [], nextId: 1000, nextAction: 1, hexActions: {},
      winner: null, ringR: cfg.ringStart, rockT: 4, spawned: { elites: false, boss: false },
      bossId: null, secrets: null,
    };
    // shuffle NPC names
    const names = NPC_NAMES.slice();
    for (let i = names.length - 1; i > 0; i--) { const j = Math.floor(rnd(g) * (i + 1)); [names[i], names[j]] = [names[j], names[i]]; }
    const humansHeroes = players.slice(0, SLOTS).map((p) => clamp(p.hero | 0, 0, 4));
    for (let i = 0; i < SLOTS; i++) {
      const src = players[i];
      let hero;
      if (src) hero = clamp(src.hero | 0, 0, 4);
      else {
        // NPCs prefer heroes nobody picked, so lobbies look varied
        const free = [0, 1, 2, 3, 4].filter((h) => !humansHeroes.includes(h) && !g.players.some((p) => p.hero === h));
        hero = free.length ? free[Math.floor(rnd(g) * free.length)] : Math.floor(rnd(g) * 5);
      }
      const p = makeWizard(g, i, hero, src);
      if (!src) p.name = names[i];
      g.players.push(p);
    }
    // give the NPC seats their tiers (in seat order, so the same match always gets the same mix)
    const npcs = players.length ? g.players.filter((p) => !p.human) : []; // bot-only matches keep plain NPCs
    const mix = TIER_MIX[npcs.length] || TIER_MIX[3];
    npcs.forEach((p, k) => {
      p.tier = mix[k] || 'Adept';
      p.skill = NPC_TIERS[p.tier] * cfg.difficulty;
      p.profile.aimErr /= p.skill; p.profile.reaction /= p.skill;
      p.profile.aggr = clamp(p.profile.aggr * (0.8 + 0.2 * p.skill), 0.05, 1);
    });
    for (const [kind, x, y] of World.MONSTER_SPAWNS) spawnMonster(g, kind, x, y);
    for (const [x, y] of World.HERBS) g.pickups.push({ id: g.nextId++, x, y, kind: 'reagent', value: 1, t: -9, herb: true });
    if (mode === 'practice') g.secrets = makeSecrets(opts.secretSeed, players.length);
    if (opts.camp) setupCamp(g);
    return g;
  }

  // ---------------------------------------------------------------- camp --
  // The Alchemist's Camp: a local warm-up while the real match is prepared. One wizard, no death, no PvP,
  // training dummies, a harmless slime, a practice golem with a simulated weakness, a portal that is always
  // open and herbs/chest that come back. Nothing here is recorded, sent on chain or carried into a match.
  function setupCamp(g) {
    const C = World.CAMP;
    g.camp = { herbT: 0, chestT: 0, dummyT: 0, extracts: 0 };
    // truce forever: wizards never hurt each other in the camp; hazards are off in the clearing
    Object.assign(g.cfg, { duration: Infinity, elitesAt: Infinity, bossAt: Infinity, portalsAt: 0, panicAt: Infinity, truce: Infinity, hazards: false });
    g.players.forEach((p, i) => {
      p.immortal = true; // hurt, never killed
      if (i === 0) { p.x = C.spawn[0]; p.y = C.spawn[1]; p.reagents = 5; p.ult = 100; p.hp = Math.round(p.maxHp * 0.55); return; }
      // the camp is private and quiet: the other seats wait outside it
      p.extracted = true; p.control = 'npc'; p.x = -500; p.y = -500; p.campHidden = true;
    });
    g.monsters = [];
    const [dx0, dy0] = C.dummies[0];
    spawnCampDummy(g, dx0, dy0);
    spawnMonster(g, 'eliteGolem', C.golem[0], C.golem[1], { immortal: true, chainId: 5, name: 'Practice Golem', dr: 0, campPassive: true });
    g.pickups = C.herbs.map(([x, y]) => ({ id: g.nextId++, x, y, kind: 'reagent', value: 1, t: -9, herb: true }));
    for (const c of g.chests) if (c.id !== C.chest) { c.open = true; c.campOff = true; } // only the camp chest is in play
  }
  // The training dummy breaks after a few hits (a clear "you did it") and is rebuilt a moment later.
  function spawnCampDummy(g, x, y) {
    const m = spawnMonster(g, 'dummy', x, y, { name: 'Training Dummy', campDummy: true });
    m.hp = m.maxHp = 60;
    return m;
  }
  function stepCamp(g, dt) {
    const C = World.CAMP, cs = g.camp, p = g.players[0];
    // stay inside the clearing
    const dx = p.x - C.x, dy = p.y - C.y, d = Math.hypot(dx, dy);
    if (d > C.r) { p.x = C.x + (dx / d) * C.r; p.y = C.y + (dy / d) * C.r; }
    for (const w of g.players) if (w.hp < w.maxHp * 0.3) w.hp = Math.round(w.maxHp * 0.3); // nobody drops in the camp
    if (!cs.healed && p.hp > p.maxHp * 0.7) p.hp = p.maxHp * 0.7; // stays hurt until the player has tried healing
    p.ult = Math.min(100, p.ult + 12 * dt); // the ultimate recharges quickly in the camp
    // herbs grow back
    cs.herbT -= dt;
    if (cs.herbT <= 0) {
      cs.herbT = 2.5;
      const free = C.herbs.filter(([x, y]) => !g.pickups.some((q) => q.kind === 'reagent' && Math.hypot(q.x - x, q.y - y) < 20));
      if (free.length && g.pickups.filter((q) => q.kind === 'reagent').length < 6) { const [x, y] = free[Math.floor(rnd(g) * free.length)]; g.pickups.push({ id: g.nextId++, x, y, kind: 'reagent', value: 1, t: g.time, herb: true }); }
    }
    // the chest refills a few seconds after it is opened
    const chest = g.chests.find((c) => c.id === C.chest);
    if (chest && chest.open) { cs.chestT += dt; if (cs.chestT > 6) { chest.open = false; chest.openedBy = -1; cs.chestT = 0; ev(g, 'campChestRefill', { x: chest.x, y: chest.y }); } }
    if (!g.monsters.some((m) => m.campDummy && m.alive)) {
      cs.dummyT += dt;
      if (cs.dummyT > 3) {
        cs.dummyT = 0;
        g.monsters = g.monsters.filter((m) => !m.campDummy);
        const m = spawnCampDummy(g, C.dummies[0][0], C.dummies[0][1]);
        ev(g, 'campDummyBack', { x: m.x, y: m.y });
      }
    }
    for (const m of g.monsters) {
      if (m.campPassive) { m.cd = 99; m.st.root = 1; m.x = C.golem[0]; m.y = C.golem[1]; m.state = 'idle'; }
      if (m.immortal && g.time - m.lastHurtT > 2.5 && m.hp < m.maxHp) m.hp = Math.min(m.maxHp, m.hp + m.maxHp * dt);
    }
    // Monster pickups that roll out of the clearing are pulled back in.
    for (const q of g.pickups) { const qd = Math.hypot(q.x - C.x, q.y - C.y); if (qd > C.r - 10) { q.x = C.x + (q.x - C.x) * (C.r - 20) / qd; q.y = C.y + (q.y - C.y) * (C.r - 20) / qd; } }
  }

  function makeWizard(g, slot, hero, src) {
    const h = HEROES[hero];
    const [x, y] = World.SPAWNS[slot];
    const human = !!(src && src.human !== false);
    const p = {
      id: slot, slot, chainId: slot, kind: 'wizard', hero, name: (src && src.name) || h.name,
      human, wallet: (src && src.wallet) || null, control: human ? 'human' : 'npc', conn: human ? 'connected' : 'npc',
      abandoned: false, x, y, r: 16, hp: h.hp, maxHp: h.hp, alive: true, extracted: false, extractedAt: null,
      essence: 0, reagents: 5, potions: 0, shield: 0, shieldT: 0,
      st: { burn: 0, poison: 0, slow: 0, root: 0, blind: 0, iframe: 0, hot: 0, reveal: 0 },
      cd: { primary: 0, ability: 0, dash: 0, flask: 0, heal: 0, interact: 0 },
      ult: 0, dashT: 0, dashA: 0, face: slot * 1.3, aim: 0, castT: 0, hurtT: 0, kx: 0, ky: 0, pose: 0, poseT: 0,
      extracting: null, kills: 0, damageDealt: 0, flasks: {}, sealedChests: 0, chestsOpened: [],
      lastHitBy: -1, lastHitT: -99, lastHurtT: -99, traps: [], moving: false,
    };
    if (!human) {
      const pname = PROFILE_NAMES[Math.floor(rnd(g) * PROFILE_NAMES.length)];
      const base = PROFILES[pname];
      const prof = { name: pname };
      for (const k of Object.keys(base)) prof[k] = k === 'extractAt' ? base[k] * (0.75 + rnd(g) * 0.5) : clamp(base[k] + (rnd(g) - 0.5) * 0.3, 0.05, 1);
      prof.aimErr = 0.1 + rnd(g) * 0.18;
      prof.reaction = 0.15 + rnd(g) * 0.25;
      p.profile = prof;
    }
    p.ai = { thinkT: rnd(g) * 0.4, goal: null, strafe: rnd(g) < 0.5 ? 1 : -1, strafeT: 0, stuckT: 0, lastX: x, lastY: y, detourT: 0, detourA: 0, hexMemory: {}, dodgeT: 0 };
    return p;
  }

  function spawnMonster(g, kind, x, y, extra) {
    const d = MONSTERS[kind];
    const m = Object.assign({
      id: g.nextId++, kind, x, y, r: d.r, hp: d.hp, maxHp: d.hp, alive: true, home: { x, y },
      state: 'idle', stT: 0.5 + rnd(g), target: -1, face: rnd(g) * TAU, atk: null, cd: 1 + rnd(g) * 2,
      dr: d.dr || 0, wardBroken: false, staggerT: 0, enraged: false, hurtT: 0, kx: 0, ky: 0,
      st: { burn: 0, poison: 0, slow: 0, root: 0, blind: 0 }, lastHitBy: -1, lastHitT: -99, wanderA: rnd(g) * TAU,
    }, extra || {});
    g.monsters.push(m);
    return m;
  }

  // ---------------------------------------------------------------- events --
  function ev(g, type, data) {
    const e = Object.assign({ id: g.nextId++, type, t: Math.round(g.time * 100) / 100 }, data);
    g.events.push(e);
    g.fresh.push(e);
    if (g.events.length > 90) g.events.shift();
    return e;
  }

  function findEntity(g, id) {
    if (id >= 0 && id < SLOTS) return g.players[id];
    return g.monsters.find((m) => m.id === id) || null;
  }
  function entityByChainId(g, chainId) {
    if (chainId < SLOTS) return g.players[chainId];
    return g.monsters.find((m) => m.chainId === chainId) || null;
  }
  const isWizard = (e) => e && e.kind === 'wizard';
  const activeWizard = (p) => p.alive && !p.extracted;

  // ---------------------------------------------------------------- damage --
  function damage(g, t, amount, src, opts = {}) {
    if (!t || !t.alive || t.extracted) return 0;
    // Opening truce: wizards cannot hurt each other during the first cfg.truce seconds.
    if (isWizard(t) && src >= 0 && src < SLOTS && src !== t.id && g.time < (g.cfg.truce || 0)) return 0;
    if (isWizard(t) && t.st.iframe > 0) { if (amount > 2) ev(g, 'dodge', { x: t.x, y: t.y, target: t.id, src }); return 0; }
    let dmg = amount;
    // a human takes a little less from monsters, NPC wizards and the ring (cfg.npcDamage); human vs human is untouched
    // ...scaled by the match difficulty, and for an NPC wizard by its own skill tier
    if (isWizard(t) && t.human && src !== t.id && !(src >= 0 && src < SLOTS && g.players[src] && g.players[src].human)) {
      const npc = src >= 0 && src < SLOTS ? g.players[src] : null;
      dmg *= (g.cfg.npcDamage ?? 1) * (npc && npc.skill ? npc.skill : g.cfg.difficulty || 1);
    }
    if (!isWizard(t)) {
      if (t.kind === 'boss') dmg *= t.wardBroken ? (t.staggerT > 0 ? 1.25 : 1) : 1 - t.dr;
      else dmg *= 1 - t.dr;
    }
    dmg = Math.max(0, Math.round(dmg));
    if (isWizard(t) && t.shield > 0) {
      const absorbed = Math.min(t.shield, dmg);
      t.shield -= absorbed; dmg -= absorbed;
      if (absorbed) ev(g, 'shieldHit', { x: t.x, y: t.y, target: t.id, amount: absorbed });
    }
    if (t.immortal) dmg = Math.min(dmg, Math.max(0, t.hp - 1));
    t.hp = Math.max(0, t.hp - dmg);
    t.hurtT = 0.16;
    if (dmg > 0) t.lastHurtT = g.time;
    const attacker = src >= 0 && src < SLOTS ? g.players[src] : null;
    if (attacker && attacker !== t) {
      attacker.damageDealt += dmg;
      attacker.ult = Math.min(100, attacker.ult + dmg * 0.8);
      attacker.st.reveal = 1.2;
      t.lastHitBy = src; t.lastHitT = g.time;
    }
    // A hit cancels an escape. The closing ring does not: it ticks every second, so it would keep restarting the
    // channel for anyone escaping near the edge (the portals sit outside the final circle).
    if (isWizard(t) && t.extracting && dmg > 0 && !g.camp && !opts.keepsEscape) { t.extracting = null; ev(g, 'extractCancel', { slot: t.id }); }
    if (opts.kb) {
      const a = opts.kbA != null ? opts.kbA : 0;
      const mass = t.kind === 'boss' ? 0.1 : t.kind && t.kind.startsWith('elite') ? 0.3 : 1;
      t.kx += Math.cos(a) * opts.kb * mass; t.ky += Math.sin(a) * opts.kb * mass;
    }
    // each damage-over-time remembers who applied it, so its ticks credit that wizard (or nobody), not whoever hit last
    if (opts.burn) { t.st.burn = Math.max(t.st.burn, opts.burn); t.st.burnBy = src; }
    if (opts.poison) { t.st.poison = Math.max(t.st.poison, opts.poison); t.st.poisonBy = src; }
    if (opts.slow) t.st.slow = Math.max(t.st.slow, opts.slow);
    if (opts.root && t.kind !== 'boss') t.st.root = Math.max(t.st.root, t.kind && t.kind.startsWith('elite') ? opts.root * 0.5 : opts.root);
    if (opts.blind) t.st.blind = Math.max(t.st.blind, opts.blind);
    if (!opts.silent && (dmg > 0 || amount > 0)) ev(g, 'hit', { x: t.x, y: t.y, target: t.id, amount: dmg, fx: opts.fx || 'none', src, crit: !!opts.crit });
    if (t.hp <= 0) kill(g, t, src);
    return dmg;
  }

  function dropPickups(g, x, y, kind, count, value) {
    for (let i = 0; i < count; i++) {
      const a = rnd(g) * TAU, d = 18 + rnd(g) * 34;
      const q = { id: g.nextId++, x: x + Math.cos(a) * d, y: y + Math.sin(a) * d, kind, value, t: g.time };
      if (World.inWater(q.x, q.y) || World.pointBlocked(q.x, q.y, 6)) { q.x = x; q.y = y; }
      g.pickups.push(q);
    }
  }

  /** Which pose the wizard art shows (drawing only, no effect on the rules): 1 cast, 2 ability, 3 ultimate,
   *  4 Hex Flask, 5 item (heal, chest), 6 victory after a kill. */
  function setPose(p, pose, t) { p.pose = pose; p.poseT = t; }

  function kill(g, t, src) {
    t.alive = false;
    // Kill credit: environment / monster kills shortly after a wizard hit credit that wizard.
    let killer = src >= 0 && src < SLOTS ? src : -1;
    if (killer < 0 && t.lastHitBy >= 0 && g.time - t.lastHitT < 5) killer = t.lastHitBy;
    if (killer === t.id) killer = -1;
    // A wizard who is already dead or gone through a portal takes nothing (a trap, meteor or burn can land after
    // its caster fell or left): the kill counts as the realm's, and the loot drops where the victim fell.
    if (killer >= 0 && !activeWizard(g.players[killer])) killer = -1;
    if (isWizard(t)) {
      t.extracting = null;
      ev(g, 'death', { x: t.x, y: t.y, target: t.id, killer, wizard: true });
      g.log.push({ type: 'kill', victim: t.id, killer, t: round2(g.time) });
      ev(g, 'kill', { victim: t.id, killer });
      if (killer >= 0) {
        const k = g.players[killer];
        k.kills++;
        if (k.alive && !(k.poseT > 0 && k.pose < 6)) setPose(k, 6, 1);
        k.essence += t.essence; // loot transfer (verified: the contract moves the sealed balance)
        k.reagents += Math.floor(t.reagents / 2);
      } else if (t.essence > 0) {
        dropPickups(g, t.x, t.y, 'essence', Math.min(6, Math.ceil(t.essence / 8)), Math.max(1, Math.floor(t.essence / Math.min(6, Math.ceil(t.essence / 8)))));
      }
      t.essence = 0; t.reagents = 0; t.potions = 0;
    } else {
      const d = MONSTERS[t.kind];
      t.deadAt = g.time;
      ev(g, 'death', { x: t.x, y: t.y, target: t.id, killer, monster: t.kind });
      const orbs = t.kind === 'boss' ? 6 : t.kind.startsWith('elite') ? 4 : 1;
      dropPickups(g, t.x, t.y, 'essence', orbs, Math.max(1, Math.round(d.essence / orbs)));
      dropPickups(g, t.x, t.y, 'reagent', d.reagents, 1);
      if (t.kind === 'boss') {
        g.log.push({ type: 'bossKill', slot: killer, t: round2(g.time) });
        ev(g, 'bossKill', { slot: killer, x: t.x, y: t.y });
        if (killer >= 0) g.players[killer].essence += 40; // Warden relic
        dropPickups(g, t.x, t.y, 'reagent', 4, 1);
      } else if (t.chainId != null) {
        g.log.push({ type: 'eliteKill', slot: killer, chainId: t.chainId, t: round2(g.time) });
        ev(g, 'eliteKill', { slot: killer, chainId: t.chainId, x: t.x, y: t.y });
        dropPickups(g, t.x, t.y, 'reagent', 3, 1);
      }
    }
  }
  const round2 = (v) => Math.round(v * 100) / 100;

  // ------------------------------------------------------------ projectiles --
  function fire(g, p, a) {
    const h = HEROES[p.hero], pr = h.primary;
    if (p.st.blind > 0) a += (rnd(g) - 0.5) * 0.9;
    const s = {
      id: g.nextId++, owner: p.id, team: 'w', fx: h.key, x: p.x + Math.cos(a) * 22, y: p.y - 10 + Math.sin(a) * 22,
      vx: Math.cos(a) * pr.speed, vy: Math.sin(a) * pr.speed, life: pr.life, r: pr.r, dmg: pr.dmg,
      pierce: pr.pierce || 1, hits: [], burn: pr.burn, poison: pr.poison, slow: pr.slow, splash: pr.splash, splashDmg: pr.splashDmg,
    };
    g.shots.push(s);
    p.cd.primary = pr.cd; p.face = a; p.castT = 0.16; setPose(p, 1, 0.24); p.st.reveal = Math.max(p.st.reveal, 0.8);
    ev(g, 'cast', { x: p.x, y: p.y, fx: h.key, owner: p.id });
  }

  function monsterShot(g, m, a, speed, dmg, fx = 'imp', r = 9, life = 1.5) {
    g.shots.push({ id: g.nextId++, owner: m.id, team: 'm', fx, x: m.x + Math.cos(a) * m.r, y: m.y - 12 + Math.sin(a) * m.r, vx: Math.cos(a) * speed, vy: Math.sin(a) * speed, life, r, dmg, pierce: 1, hits: [] });
  }

  function updateShots(g, dt) {
    for (let i = g.shots.length - 1; i >= 0; i--) {
      const s = g.shots[i];
      s.x += s.vx * dt; s.y += s.vy * dt; s.life -= dt;
      let remove = s.life <= 0 || s.x < 20 || s.y < 20 || s.x > W - 20 || s.y > H - 20;
      if (!remove && World.pointBlocked(s.x, s.y + 8, 2)) remove = true;
      if (!remove && s.team === 'w') {
        for (const d of g.destructibles) {
          if (d.alive && Math.hypot(d.x - s.x, d.y - 10 - s.y) < d.r + s.r) {
            d.hp -= s.dmg;
            if (d.hp <= 0) breakDestructible(g, d);
            remove = true; break;
          }
        }
      }
      if (!remove) {
        const targets = s.team === 'w' ? g.players.concat(g.monsters) : g.players;
        for (const t of targets) {
          if (t.id === s.owner || !t.alive || t.extracted || s.hits.includes(t.id)) continue;
          if (Math.hypot(t.x - s.x, t.y - 14 - s.y) < t.r + s.r + 4) {
            s.hits.push(t.id);
            damage(g, t, s.dmg, s.team === 'w' ? s.owner : -2, { fx: s.fx, burn: s.burn, poison: s.poison, slow: s.slow, kb: 70, kbA: Math.atan2(s.vy, s.vx) });
            if (s.splash) {
              for (const o of targets) {
                if (o === t || o.id === s.owner || !o.alive || o.extracted) continue;
                if (Math.hypot(o.x - s.x, o.y - s.y) < s.splash + o.r) damage(g, o, s.splashDmg, s.owner, { fx: s.fx, burn: 1 });
              }
              ev(g, 'explode', { x: s.x, y: s.y, r: s.splash, fx: s.fx });
            }
            if (--s.pierce <= 0) { remove = true; break; }
          }
        }
      }
      if (remove) {
        if (s.life > 0) ev(g, 'impact', { x: s.x, y: s.y, fx: s.fx });
        g.shots.splice(i, 1);
      }
    }
  }

  function breakDestructible(g, d) {
    d.alive = false;
    ev(g, 'break', { x: d.x, y: d.y, kind: d.kind, id: d.id });
    dropPickups(g, d.x, d.y, 'reagent', 2, 1);
    if (d.kind === 'crystalCluster') dropPickups(g, d.x, d.y, 'essence', 1, 3);
  }

  // ------------------------------------------------------------ abilities --
  function enemiesOf(g, p) {
    const out = [];
    for (const o of g.players) if (o !== p && activeWizard(o)) out.push(o);
    for (const m of g.monsters) if (m.alive) out.push(m);
    return out;
  }
  function clampedAim(p, ax, ay, max) {
    const a = Math.atan2(ay - p.y, ax - p.x), d = Math.min(max, Math.hypot(ax - p.x, ay - p.y));
    return { x: p.x + Math.cos(a) * d, y: p.y + Math.sin(a) * d, a };
  }

  function useAbility(g, p, inp) {
    const h = HEROES[p.hero];
    p.cd.ability = h.ability.cd; p.castT = 0.3; setPose(p, 2, 0.42); p.st.reveal = 1.5;
    const ax = num(inp.ax, 0, W, p.x + Math.cos(p.aim) * 200), ay = num(inp.ay, 0, H, p.y + Math.sin(p.aim) * 200);
    switch (h.key) {
      case 'ember':
        g.zones.push({ id: g.nextId++, kind: 'burst', owner: p.id, x: p.x, y: p.y, r: 125, t: 0.22, follow: true });
        ev(g, 'ability', { x: p.x, y: p.y, owner: p.id, name: 'burst' });
        break;
      case 'frost':
        for (const e of enemiesOf(g, p)) if (dist(e, p) < 130 + e.r) damage(g, e, 12, p.id, { fx: 'frost', root: 1.1, slow: 2.2 });
        ev(g, 'ability', { x: p.x, y: p.y, owner: p.id, name: 'nova' });
        break;
      case 'bramble': {
        const pt = clampedAim(p, ax, ay, 260);
        if (World.inWater(pt.x, pt.y) || World.pointBlocked(pt.x, pt.y, 10)) { pt.x = p.x; pt.y = p.y; }
        const trap = { id: g.nextId++, kind: 'trap', owner: p.id, x: pt.x, y: pt.y, r: 36, t: 22, armT: 0.5 };
        g.zones.push(trap);
        p.traps.push(trap.id);
        while (p.traps.length > 2) { const old = p.traps.shift(); g.zones = g.zones.filter((z) => z.id !== old); }
        ev(g, 'ability', { x: pt.x, y: pt.y, owner: p.id, name: 'trap' });
        break;
      }
      case 'vesper': {
        const a = Math.atan2(ay - p.y, ax - p.x), maxD = Math.min(240, Math.hypot(ax - p.x, ay - p.y) || 240);
        const ox = p.x, oy = p.y;
        let bx = p.x, by = p.y;
        for (let d = 10; d <= maxD; d += 10) {
          const nx = p.x + Math.cos(a) * d, ny = p.y + Math.sin(a) * d;
          if (nx < 50 || ny < 60 || nx > W - 50 || ny > H - 50) break;
          if (!World.pointBlocked(nx, ny, 16) && !World.inWater(nx, ny, 8)) { bx = nx; by = ny; }
        }
        p.x = bx; p.y = by; p.st.iframe = Math.max(p.st.iframe, 0.15); p.extracting = null;
        g.zones.push({ id: g.nextId++, kind: 'echo', owner: p.id, x: ox, y: oy, r: 64, t: 0.3 });
        ev(g, 'ability', { x: ox, y: oy, x2: bx, y2: by, owner: p.id, name: 'blink' });
        break;
      }
      case 'sol':
        p.shield = 40; p.shieldT = 4;
        for (const e of enemiesOf(g, p)) if (dist(e, p) < 90 + e.r) damage(g, e, 4, p.id, { fx: 'sol', kb: 260, kbA: angleTo(p, e) });
        ev(g, 'ability', { x: p.x, y: p.y, owner: p.id, name: 'shield' });
        break;
    }
  }

  function useUlt(g, p, inp) {
    const h = HEROES[p.hero];
    p.ult = 0; p.castT = 0.45; setPose(p, 3, 0.62); p.st.reveal = 2;
    const ax = num(inp.ax, 0, W, p.x + Math.cos(p.aim) * 250), ay = num(inp.ay, 0, H, p.y + Math.sin(p.aim) * 250);
    switch (h.key) {
      case 'ember': {
        const pt = clampedAim(p, ax, ay, 430);
        g.zones.push({ id: g.nextId++, kind: 'meteor', owner: p.id, x: pt.x, y: pt.y, r: 115, t: 1.0, total: 1.0 });
        break;
      }
      case 'frost': {
        const pt = clampedAim(p, ax, ay, 400);
        g.zones.push({ id: g.nextId++, kind: 'blizzard', owner: p.id, x: pt.x, y: pt.y, r: 150, t: 4.5, tick: 0 });
        break;
      }
      case 'bramble':
        p.st.hot = 3;
        for (const e of enemiesOf(g, p)) if (dist(e, p) < 170 + e.r) damage(g, e, 12, p.id, { fx: 'bramble', root: 1.6, poison: 2 });
        g.zones.push({ id: g.nextId++, kind: 'overgrowth', owner: p.id, x: p.x, y: p.y, r: 170, t: 1.6 });
        break;
      case 'vesper': {
        const pt = clampedAim(p, ax, ay, 400);
        g.zones.push({ id: g.nextId++, kind: 'rift', owner: p.id, x: pt.x, y: pt.y, r: 180, t: 1.6, total: 1.6 });
        break;
      }
      case 'sol':
        p.hp = Math.min(p.maxHp, p.hp + 28);
        for (const e of enemiesOf(g, p)) if (dist(e, p) < 170 + e.r) damage(g, e, 26, p.id, { fx: 'sol', blind: 2.2, kb: 200, kbA: angleTo(p, e) });
        ev(g, 'heal', { x: p.x, y: p.y, owner: p.id, amount: 28 });
        break;
    }
    ev(g, 'ult', { x: p.x, y: p.y, owner: p.id, hero: h.key });
  }

  function updateZones(g, dt) {
    for (let i = g.zones.length - 1; i >= 0; i--) {
      const z = g.zones[i];
      const owner = g.players[z.owner];
      z.t -= dt;
      if (z.kind === 'burst') {
        if (z.follow && owner) { z.x = owner.x; z.y = owner.y; }
        if (z.t <= 0) {
          for (const e of enemiesOf(g, owner)) if (Math.hypot(e.x - z.x, e.y - z.y) < z.r + e.r) damage(g, e, 17, z.owner, { fx: 'ember', burn: 1, kb: 320, kbA: Math.atan2(e.y - z.y, e.x - z.x) });
          for (const d of g.destructibles) if (d.alive && Math.hypot(d.x - z.x, d.y - z.y) < z.r) breakDestructible(g, d);
          ev(g, 'explode', { x: z.x, y: z.y, r: z.r, fx: 'ember' });
        }
      } else if (z.kind === 'meteor') {
        if (z.t <= 0) {
          for (const e of enemiesOf(g, owner)) if (Math.hypot(e.x - z.x, e.y - z.y) < z.r + e.r) damage(g, e, 44, z.owner, { fx: 'ember', burn: 3, kb: 380, kbA: Math.atan2(e.y - z.y, e.x - z.x) });
          for (const d of g.destructibles) if (d.alive && Math.hypot(d.x - z.x, d.y - z.y) < z.r) breakDestructible(g, d);
          ev(g, 'explode', { x: z.x, y: z.y, r: z.r, fx: 'meteor', big: true });
        }
      } else if (z.kind === 'blizzard') {
        z.tick -= dt;
        if (z.tick <= 0) {
          z.tick = 0.5;
          for (const e of enemiesOf(g, owner)) if (Math.hypot(e.x - z.x, e.y - z.y) < z.r + e.r) damage(g, e, 5, z.owner, { fx: 'frost', slow: 1, silent: false });
        }
      } else if (z.kind === 'rift') {
        for (const e of enemiesOf(g, owner)) {
          const d = Math.hypot(e.x - z.x, e.y - z.y);
          if (d < z.r + e.r && d > 8 && e.kind !== 'boss') World.moveEntity(e, ((z.x - e.x) / d) * 150 * dt, ((z.y - e.y) / d) * 150 * dt, e.r);
        }
        if (z.t <= 0) {
          for (const e of enemiesOf(g, owner)) if (Math.hypot(e.x - z.x, e.y - z.y) < 115 + e.r) damage(g, e, 32, z.owner, { fx: 'vesper' });
          ev(g, 'explode', { x: z.x, y: z.y, r: 115, fx: 'vesper', big: true });
        }
      } else if (z.kind === 'echo') {
        if (z.t <= 0) {
          for (const e of enemiesOf(g, owner)) if (Math.hypot(e.x - z.x, e.y - z.y) < z.r + e.r) damage(g, e, 10, z.owner, { fx: 'vesper' });
          ev(g, 'explode', { x: z.x, y: z.y, r: z.r, fx: 'vesper' });
        }
      } else if (z.kind === 'trap') {
        z.armT -= dt;
        if (z.armT <= 0) {
          for (const e of enemiesOf(g, owner)) {
            if (Math.hypot(e.x - z.x, e.y - z.y) < z.r + e.r * 0.5) {
              damage(g, e, 20, z.owner, { fx: 'bramble', root: 1.2, poison: 2 });
              ev(g, 'explode', { x: z.x, y: z.y, r: 50, fx: 'bramble' });
              z.t = 0; break;
            }
          }
        }
      }
      if (z.t <= 0) {
        if (owner && z.kind === 'trap') owner.traps = owner.traps.filter((id) => id !== z.id);
        g.zones.splice(i, 1);
      }
    }
  }

  // ------------------------------------------------------------- hex flask --
  // Hex Flasks have two uses:
  //  - on the guarded monsters (the two elites and the Warden) they test a SECRET weakness. That is the
  //    confidential part: in a Verified Match the element is encrypted and the tier comes back from Sepolia.
  //  - on a rival wizard they simply splash. A wizard has no secret, so there is nothing to encrypt: the
  //    splash is ordinary combat, resolved by the game server like a spell and never sent on chain.
  // `kind` limits the choice: 'monster', 'wizard' or 'any' (Verified humans always say which, see throwFlask).
  function hexTargets(g, p, kind = 'any') {
    const out = [];
    if (kind !== 'wizard') for (const m of g.monsters) if (m.alive && m.chainId != null) out.push(m);
    if (kind !== 'monster') for (const o of g.players) if (o !== p && activeWizard(o)) out.push(o);
    return out;
  }
  /** What a flask does to a wizard, by element: Ember burns, Frost slows, Venom poisons, Arcane blinds. */
  const SPLASH = [
    { dmg: 10, burn: 3, word: 'BURNING' },
    { dmg: 8, slow: 2.5, word: 'SLOWED' },
    { dmg: 6, poison: 4, word: 'POISONED' },
    { dmg: 12, blind: 2, word: 'BLINDED' },
  ];
  function flaskLimit(chainId) { return chainId === BOSS_ID ? 3 : 1; }

  /** Picks the hex target nearest to the aim point (within 120) and within throw range. */
  function pickHexTarget(g, p, ax, ay, viewer, kind) {
    let best = null, bd = 1e9;
    for (const t of hexTargets(g, p, kind)) {
      if (dist(t, p) > 430) continue;
      if (isWizard(t) && concealedFrom(g, t, viewer || p)) continue;
      const d = Math.hypot(t.x - ax, t.y - ay);
      if (d < 120 + t.r && d < bd) { best = t; bd = d; }
    }
    return best;
  }

  function throwFlask(g, p, inp) {
    const element = clamp(inp.element | 0, 0, 3);
    const ax = num(inp.ax, 0, W, p.x), ay = num(inp.ay, 0, H, p.y);
    // A Verified human never sends the element for a monster (it is encrypted in the browser), so the
    // browser says which kind of target it means: a wizard (element included, nothing secret) or a monster.
    const verifiedHumanThrow = g.mode === 'verified' && p.human;
    const kind = verifiedHumanThrow ? (inp.fw ? 'wizard' : 'monster') : 'any';
    const t = pickHexTarget(g, p, ax, ay, null, kind);
    if (!t) { p.cd.flask = 0.4; ev(g, 'hexNoTarget', { slot: p.id, private: p.id }); return false; }
    if (isWizard(t)) return splashFlask(g, p, t, element);
    const chainId = t.chainId;
    const used = p.flasks[chainId] || 0;
    if (!g.camp && used >= flaskLimit(chainId)) { p.cd.flask = 0.4; ev(g, 'hexLimit', { slot: p.id, target: chainId, private: p.id }); return false; }
    if (p.reagents < FLASK_COST) { p.cd.flask = 0.4; ev(g, 'hexNoReagents', { slot: p.id, private: p.id }); return false; }
    p.reagents -= FLASK_COST;
    p.flasks[chainId] = used + 1;
    p.cd.flask = 1.4; p.castT = 0.3; setPose(p, 4, 0.36); p.st.reveal = 1.5;
    const actionId = g.nextAction++;
    const verifiedHuman = g.mode === 'verified' && p.human;
    const f = {
      id: g.nextId++, actionId, owner: p.id, targetId: t.id, chainId, element,
      x: p.x, y: p.y - 20, sx: p.x, sy: p.y - 20, t: 0, flight: 0.55, state: 'flying', sealT: g.cfg.sealTime,
      verified: verifiedHuman, result: null, waitT: 0,
    };
    if (!verifiedHuman) {
      // Practice (or NPC): resolve against hidden traits now; reveal after the seal animation.
      if (g.mode === 'practice' && g.secrets) {
        const tr = g.secrets.traits[chainId];
        let code = 1;
        if (chainId === BOSS_ID && t.kind === 'boss' && !t.wardBroken && element === tr.ward) code = 3;
        else if (element === tr.weak) code = 2;
        else if (element === tr.res) code = 0;
        f.result = code;
      } else {
        f.result = 1; // verified NPCs never see traits: plain hit
      }
    } else {
      g.hexActions[actionId] = f;
      ev(g, 'hexRequest', { actionId, slot: p.id, target: chainId, targetId: t.id, element, private: p.id });
    }
    g.flasks.push(f);
    ev(g, 'hexThrow', { slot: p.id, targetId: t.id, x: p.x, y: p.y });
    ev(g, 'hexDetail', { slot: p.id, element, targetId: t.id, private: p.id });
    return true;
  }

  /** A flask thrown at a rival wizard: no secret involved, so it never goes on chain (castHex only accepts
   *  monsters). It flies like any flask and splashes on landing with its element's effect. */
  function splashFlask(g, p, t, element) {
    if (p.reagents < FLASK_COST) { p.cd.flask = 0.4; ev(g, 'hexNoReagents', { slot: p.id, private: p.id }); return false; }
    p.reagents -= FLASK_COST;
    p.cd.flask = 1.4; p.castT = 0.3; setPose(p, 4, 0.36); p.st.reveal = 1.5;
    g.flasks.push({
      id: g.nextId++, actionId: -1, owner: p.id, targetId: t.id, chainId: null, element, splash: true,
      x: p.x, y: p.y - 20, sx: p.x, sy: p.y - 20, t: 0, flight: 0.45, state: 'flying', sealT: 0,
      verified: false, result: null, waitT: 0,
    });
    ev(g, 'hexThrow', { slot: p.id, targetId: t.id, x: p.x, y: p.y, splash: true });
    return true;
  }

  function applyHexResult(g, actionId, code) {
    const f = g.hexActions[actionId];
    if (!f || f.result != null || f.state === 'fizzled' || f.state === 'done') return false;
    f.result = clamp(code | 0, 0, 3);
    return true;
  }

  /** Hex damage depends on the outcome tier only. */
  function hexDamage(code) {
    if (code === 0) return 6;
    if (code === 1) return 20;
    if (code === 2) return 45;
    return 30;
  }

  function updateFlasks(g, dt) {
    for (let i = g.flasks.length - 1; i >= 0; i--) {
      const f = g.flasks[i];
      const t = findEntity(g, f.targetId);
      if (f.state === 'flying') {
        f.t += dt;
        const k = Math.min(1, f.t / f.flight);
        const tx = t ? t.x : f.x, ty = t ? t.y - 16 : f.y;
        f.x = f.sx + (tx - f.sx) * k;
        f.y = f.sy + (ty - f.sy) * k - Math.sin(k * Math.PI) * 60;
        if (k >= 1) {
          if (!t || !t.alive || t.extracted) { f.state = 'fizzled'; ev(g, 'hexFizzle', { x: f.x, y: f.y, slot: f.owner, reason: 'lost' }); }
          else if (f.splash) {
            f.state = 'done';
            const sp = SPLASH[f.element] || SPLASH[0];
            ev(g, 'flaskSplash', { x: t.x, y: t.y, targetId: t.id, slot: f.owner, element: f.element, word: sp.word });
            damage(g, t, sp.dmg, f.owner, { fx: 'hex', burn: sp.burn, slow: sp.slow, poison: sp.poison, blind: sp.blind });
          } else { f.state = 'sealing'; ev(g, 'hexLand', { x: t.x, y: t.y, targetId: t.id, slot: f.owner }); }
        }
      } else if (f.state === 'sealing') {
        if (t) { f.x = t.x; f.y = t.y - 16; }
        f.sealT -= dt; f.waitT += dt;
        if (f.verified && f.result == null && f.waitT > g.cfg.hexTimeout) {
          f.state = 'fizzled';
          delete g.hexActions[f.actionId];
          ev(g, 'hexUnresolved', { x: f.x, y: f.y, slot: f.owner, actionId: f.actionId, targetId: f.targetId });
        } else if (f.sealT <= 0 && f.result != null) {
          f.state = 'done';
          delete g.hexActions[f.actionId];
          const dmgBase = hexDamage(f.result);
          g.log.push({ type: 'hex', actionId: f.actionId, slot: f.owner, target: f.chainId, code: f.result, t: round2(g.time) });
          if (t && t.alive && !t.extracted) {
            if (f.result === 3 && t.kind === 'boss') { t.wardBroken = true; t.staggerT = 2.5; }
            const bossAdj = t.kind === 'boss' && !t.wardBroken ? 1 / (1 - t.dr) : 1; // hex ignores the ward reduction
            const dealt = damage(g, t, dmgBase * bossAdj, f.owner, { fx: 'hex', crit: f.result >= 2, silent: true });
            ev(g, 'hexResult', { x: t.x, y: t.y, targetId: t.id, slot: f.owner, code: f.result, amount: dealt });
            if (t.alive === false) { /* death already logged */ }
          } else {
            ev(g, 'hexResult', { x: f.x, y: f.y, targetId: f.targetId, slot: f.owner, code: f.result, amount: 0 });
          }
          // NPCs remember only their own results (no trait peeking).
          const owner = g.players[f.owner];
          if (owner && owner.ai) {
            const mem = owner.ai.hexMemory[f.chainId] || (owner.ai.hexMemory[f.chainId] = { tried: [], good: -1 });
            mem.tried.push(f.element);
            if (f.result === 2) mem.good = f.element;
          }
        }
      }
      if (f.state === 'fizzled' || f.state === 'done') g.flasks.splice(i, 1);
    }
  }

  // ------------------------------------------------------------- interact --
  /** Contextual world interaction, every tick: walking into a chest opens it; standing still in an open
   *  portal starts the 3 s escape (moving or being hit cancels it). There is no interact key any more. */
  /** With a person in the match, NPC wizards leave chests alone for the first g.cfg.npcChestAt seconds,
   *  so people get a fair first pick (measured: bots otherwise emptied 8 or 9 of the 12 in 10 s).
   *  Bot-only matches are unaffected. */
  function npcLeavesChests(g) {
    return !g.camp && g.time < (g.cfg.npcChestAt || 0) && g.players.some((o) => o.human);
  }
  function touchWorld(g, p) {
    if ((g.camp || g.phase === 'extract' || g.phase === 'panic') && !p.extracting && !p.moving && p.dashT <= 0) {
      for (const portal of (g.camp ? [World.PORTALS[World.CAMP.portal]] : World.PORTALS)) {
        if (Math.hypot(p.x - portal.x, p.y - portal.y) < 70) {
          p.extracting = { portal: portal.id, t: 0 };
          ev(g, 'extractStart', { slot: p.id, portal: portal.id, x: portal.x, y: portal.y });
          return 'portal';
        }
      }
    }
    const npcWaits = !p.human && npcLeavesChests(g);
    for (const c of g.chests) {
      if (!c.open && !npcWaits && Math.hypot(p.x - c.x, p.y - c.y) < 54) {
        p.cd.interact = 0.3;
        c.open = true; c.openedBy = p.id;
        p.chestsOpened.push(c.id);
        p.reagents += 2;
        setPose(p, 5, 0.45);
        g.log.push({ type: 'chest', slot: p.id, chestId: c.id, t: round2(g.time) });
        ev(g, 'chestOpen', { chestId: c.id, slot: p.id, x: c.x, y: c.y });
        if (g.mode === 'verified') {
          p.sealedChests++;
          ev(g, 'chestOpened', { slot: p.id, chestId: c.id, human: p.human });
        } else {
          const value = g.secrets.takeChest ? g.secrets.takeChest(c.id) : g.secrets.chestValue();
          p.essence += value;
          ev(g, 'chestLoot', { slot: p.id, chestId: c.id, value, rare: value >= 48, private: p.id });
        }
        return 'chest';
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- players --
  /** Who a burn or poison tick is credited to: whoever applied that status (st.burnBy / st.poisonBy), never
   *  whoever hit last. The bog's poison is the realm's (-1), and so is a status whose caster fell or escaped. */
  function dotSource(g, s) {
    if (!(s >= 0)) return -1;
    return s < SLOTS && !activeWizard(g.players[s]) ? -1 : s;
  }
  function tickStatus(g, e, dt) {
    const st = e.st;
    if (st.burn > 0) { st.burnTick = (st.burnTick || 0) - dt; if (st.burnTick <= 0) { st.burnTick = 0.5; damage(g, e, 2, dotSource(g, st.burnBy), { fx: 'burn', silent: true }); } }
    if (st.poison > 0) { st.poisonTick = (st.poisonTick || 0) - dt; if (st.poisonTick <= 0) { st.poisonTick = 0.5; damage(g, e, 2, dotSource(g, st.poisonBy), { fx: 'poison', silent: true }); } }
    for (const k of Object.keys(st)) if (!k.endsWith('Tick') && !k.endsWith('By') && st[k] > 0) st[k] = Math.max(0, st[k] - dt);
  }

  function stepPlayer(g, p, inp, dt) {
    for (const k of Object.keys(p.cd)) if (p.cd[k] > 0) p.cd[k] = Math.max(0, p.cd[k] - dt);
    p.castT = Math.max(0, p.castT - dt); p.hurtT = Math.max(0, p.hurtT - dt); p.poseT = Math.max(0, p.poseT - dt);
    if (p.shieldT > 0) { p.shieldT -= dt; if (p.shieldT <= 0) p.shield = 0; }
    if (p.st.hot > 0) p.hp = Math.min(p.maxHp, p.hp + 12 * dt);
    if (g.time - p.lastHurtT > 5 && p.hp < p.maxHp) p.hp = Math.min(p.maxHp, p.hp + 2.5 * dt);
    p.ult = Math.min(100, p.ult + 0.55 * dt);
    tickStatus(g, p, dt);
    if (!p.alive) return;

    const bot = p.control === 'bot';
    let dx = num(inp.dx, -1, 1), dy = num(inp.dy, -1, 1);
    const l = Math.hypot(dx, dy);
    if (l > 1) { dx /= l; dy /= l; }
    if (Number.isFinite(inp.aim)) p.aim = clamp(inp.aim, -Math.PI * 2, Math.PI * 2);
    if (Number.isInteger(inp.element)) p.selElement = clamp(inp.element, 0, 3);
    p.moving = l > 0.15;

    // Dash
    if (inp.dash && p.cd.dash <= 0 && p.st.root <= 0) {
      p.dashT = 0.17; p.dashA = l > 0.15 ? Math.atan2(dy, dx) : p.aim; p.cd.dash = 3.0;
      p.st.iframe = Math.max(p.st.iframe, 0.22); p.extracting = null;
      ev(g, 'dash', { x: p.x, y: p.y, owner: p.id, a: p.dashA });
    }
    const inBog = World.inBog(p.x, p.y);
    if (p.dashT > 0) {
      p.dashT -= dt;
      World.moveEntity(p, Math.cos(p.dashA) * 950 * dt, Math.sin(p.dashA) * 950 * dt, p.r);
    } else if (p.st.root <= 0) {
      let speed = HEROES[p.hero].speed;
      if (p.st.slow > 0) speed *= 0.6;
      if (inBog) speed *= 0.68;
      if (p.castT > 0.2) speed *= 0.75;
      if (p.extracting && p.moving) { p.extracting = null; ev(g, 'extractCancel', { slot: p.id }); }
      World.moveEntity(p, dx * speed * dt, dy * speed * dt, p.r);
      if (p.moving && p.castT <= 0) p.face = Math.atan2(dy, dx);
    }
    if (Math.abs(p.kx) + Math.abs(p.ky) > 1) {
      World.moveEntity(p, p.kx * dt, p.ky * dt, p.r);
      p.kx *= Math.pow(0.004, dt); p.ky *= Math.pow(0.004, dt);
    }
    if (inBog && Math.floor(g.time * 2) !== Math.floor((g.time - dt) * 2)) {
      // the bog's own poison belongs to nobody; a stronger poison from a wizard keeps its caster
      if (p.st.poison < 1) { p.st.poison = 1; p.st.poisonBy = -1; }
    }

    // Actions
    if (inp.fire && p.cd.primary <= 0) fire(g, p, Number.isFinite(inp.aim) ? inp.aim : p.face);
    if (inp.ability && p.cd.ability <= 0 && (!bot || p.hero !== 2)) useAbility(g, p, inp);
    if (g.cfg.ults && inp.ult && p.ult >= 100 && !bot) useUlt(g, p, inp);
    if (inp.heal && p.reagents >= HEAL_COST && p.hp < p.maxHp && p.cd.heal <= 0) {
      p.reagents -= HEAL_COST; p.cd.heal = 1; p.hp = Math.min(p.maxHp, p.hp + 38); setPose(p, 5, 0.5);
      p.st.burn = 0; p.st.poison = 0;
      ev(g, 'heal', { x: p.x, y: p.y, owner: p.id, amount: 38, herbs: true });
      if (g.camp && p.id === 0) g.camp.healed = true;
    }
    if (!bot) {
      if (inp.flask && p.cd.flask <= 0) throwFlask(g, p, inp);
      if (p.cd.interact <= 0) touchWorld(g, p);
    }
    // Cauldrons: stand beside one, out of combat, to heal over time (no key, no recipe).
    if (p.hp < p.maxHp && g.time - p.lastHurtT > 1.5) {
      for (const c of World.CAULDRONS) if (Math.hypot(p.x - c.x, p.y - c.y) < 95) { p.st.hot = Math.max(p.st.hot || 0, 0.25); break; }
    }

    // Extraction channel
    if (p.extracting) {
      p.extracting.t += dt;
      if (g.camp && p.extracting.t >= g.cfg.extractTime) {
        const C = World.CAMP;
        p.extracting = null; g.camp.extracts++;
        ev(g, 'campExtract', { slot: p.id, x: p.x, y: p.y });
        p.x = C.spawn[0]; p.y = C.spawn[1];
      } else if (p.extracting.t >= g.cfg.extractTime) {
        p.extracted = true; p.extractedAt = round2(g.time); p.extracting = null;
        g.log.push({ type: 'extract', slot: p.id, t: round2(g.time) });
        ev(g, 'extract', { slot: p.id, x: p.x, y: p.y });
      }
    }

    // Pickups (defensive bots don't farm)
    if (!bot) {
      for (let i = g.pickups.length - 1; i >= 0; i--) {
        const q = g.pickups[i];
        const d = Math.hypot(q.x - p.x, q.y - p.y);
        if (d < 120 && g.time - q.t > 0.35 && d > 1) { const v = 220 + (120 - d) * 7; q.x += ((p.x - q.x) / d) * v * dt; q.y += ((p.y - q.y) / d) * v * dt; } // loot magnet
        if (d < 30) {
          if (q.kind === 'reagent') p.reagents += q.value;
          else if (q.kind === 'essence') p.essence += q.value;
          else if (q.kind === 'potion') p.reagents += 3;
          g.pickups.splice(i, 1);
          ev(g, 'pickup', { x: q.x, y: q.y, owner: p.id, kind: q.kind, value: q.value });
        }
      }
    }

    // Thorn hazards (off unless cfg.hazards)
    if (g.cfg.hazards) for (const th of g.thorns) {
      if (th.armed && Math.hypot(th.x - p.x, th.y - p.y) < 28 && p.dashT <= 0) {
        th.armed = false; th.rearm = 4;
        damage(g, p, 12, -1, { fx: 'thorn', slow: 1 });
        ev(g, 'thorn', { x: th.x, y: th.y, id: th.id });
      }
    }
  }

  // ---------------------------------------------------------------- monsters --
  function concealedFrom(g, t, viewer) {
    if (!isWizard(t) || !viewer) return false;
    if (t.st.reveal > 0) return false;
    if (!World.inBush(t.x, t.y)) return false;
    return Math.hypot(t.x - viewer.x, t.y - viewer.y) > 150;
  }

  /** The wizard who hit this monster in the last 3 s (and can still be seen), or null. */
  function provokedBy(g, m) {
    if (!(m.lastHitBy >= 0 && m.lastHitBy < SLOTS) || g.time - m.lastHitT >= 3) return null;
    const p = g.players[m.lastHitBy];
    return activeWizard(p) && !concealedFrom(g, p, m) ? p : null;
  }

  function monsterTarget(g, m, range) {
    // Spawn grace: wild monsters (not elites/boss) ignore wizards for the first seconds of a match.
    if (g.time < 5 && !m.chainId) return null;
    // A monster that was just hit turns on its attacker, however far away: long-range spells cannot farm it from
    // beyond its reaction range.
    const provoker = provokedBy(g, m);
    if (provoker) return provoker;
    let best = null, bd = range;
    for (const p of g.players) {
      if (!activeWizard(p)) continue;
      if (concealedFrom(g, p, m)) continue;
      const d = dist(p, m);
      if (d < bd) { best = p; bd = d; }
    }
    return best;
  }

  function telegraph(g, m, shape, data) {
    const tg = Object.assign({ id: g.nextId++, owner: m.id, shape, t: data.total }, data);
    g.telegraphs.push(tg);
    return tg;
  }

  function startAttack(g, m, t) {
    const enr = m.enraged ? 0.75 : 1;
    switch (m.kind) {
      case 'slime': {
        const a = angleTo(m, t), d = Math.min(130, dist(m, t));
        const tx = m.x + Math.cos(a) * d, ty = m.y + Math.sin(a) * d;
        m.atk = { type: 'hop', x: tx, y: ty, t: 0.5, total: 0.5 };
        telegraph(g, m, 'circle', { x: tx, y: ty, r: 46, total: 0.5 });
        m.cd = 1.6 + rnd(g);
        break;
      }
      case 'imp': {
        const a = angleTo(m, t);
        m.atk = { type: 'bolt', a, t: 0.55, total: 0.55 };
        telegraph(g, m, 'line', { x: m.x, y: m.y, a, len: 380, w: 14, total: 0.55 });
        m.cd = 1.9 + rnd(g) * 0.8;
        break;
      }
      case 'golem':
        m.atk = { type: 'slam', t: 0.85, total: 0.85, r: 96 };
        telegraph(g, m, 'circle', { x: m.x, y: m.y, r: 96, total: 0.85 });
        m.cd = 2.2 + rnd(g);
        break;
      case 'eliteGolem':
        if (rnd(g) < 0.5 && dist(m, t) < 170) {
          m.atk = { type: 'slam', t: 1.0, total: 1.0, r: 135, dmg: 22 };
          telegraph(g, m, 'circle', { x: m.x, y: m.y, r: 135, total: 1.0 });
        } else {
          const pts = [];
          for (let i = 0; i < 3; i++) pts.push({ x: t.x + (rnd(g) - 0.5) * 140, y: t.y + (rnd(g) - 0.5) * 140 });
          m.atk = { type: 'rocks', pts, t: 1.0, total: 1.0 };
          for (const pt of pts) telegraph(g, m, 'circle', { x: pt.x, y: pt.y, r: 52, total: 1.0 });
        }
        m.cd = 1.8 + rnd(g);
        break;
      case 'eliteImp': {
        const summons = g.monsters.filter((o) => o.alive && o.summoner === m.id).length;
        if (summons < 3 && rnd(g) < 0.3) {
          m.atk = { type: 'summon', t: 0.8, total: 0.8 };
          telegraph(g, m, 'circle', { x: m.x, y: m.y, r: 70, total: 0.8, soft: true });
        } else {
          const a = angleTo(m, t);
          m.atk = { type: 'fan', a, t: 0.7, total: 0.7 };
          telegraph(g, m, 'cone', { x: m.x, y: m.y, a, spread: 0.9, len: 360, total: 0.7 });
        }
        m.cd = 1.4 + rnd(g) * 0.6;
        break;
      }
      case 'boss': {
        const pattern = Math.floor(rnd(g) * 4);
        const near = g.players.filter((p) => activeWizard(p) && dist(p, m) < 650 && !concealedFrom(g, p, m));
        if (pattern === 0 && near.length) {
          const pts = near.slice(0, 4).map((p) => ({ x: p.x, y: p.y }));
          m.atk = { type: 'slams', pts, t: 1.1 * enr, total: 1.1 * enr };
          for (const pt of pts) telegraph(g, m, 'circle', { x: pt.x, y: pt.y, r: 82, total: 1.1 * enr });
        } else if (pattern === 1) {
          m.atk = { type: 'ring', t: 0.9 * enr, total: 0.9 * enr, n: m.enraged ? 24 : 16, off: rnd(g) * TAU };
          telegraph(g, m, 'ring', { x: m.x, y: m.y, r: 120, total: 0.9 * enr });
        } else if (pattern === 2 && g.monsters.filter((o) => o.alive && o.summoner === m.id).length < 5) {
          m.atk = { type: 'summon', t: 1.0, total: 1.0 };
          telegraph(g, m, 'circle', { x: m.x, y: m.y, r: 90, total: 1.0, soft: true });
        } else {
          m.atk = { type: 'sweep', t: 1.3 * enr, total: 1.3 * enr, r: 175 };
          telegraph(g, m, 'circle', { x: m.x, y: m.y, r: 175, total: 1.3 * enr });
        }
        m.cd = (m.enraged ? 1.0 : 1.6) + rnd(g) * 0.6;
        break;
      }
    }
    m.state = 'windup';
  }

  function resolveAttack(g, m) {
    const a = m.atk;
    const hitCircle = (x, y, r, dmg, kb) => {
      for (const p of g.players) if (activeWizard(p) && Math.hypot(p.x - x, p.y - y) < r + p.r) damage(g, p, dmg, -2, { fx: m.kind, kb, kbA: Math.atan2(p.y - y, p.x - x) });
    };
    switch (a.type) {
      case 'hop':
        World.moveEntity(m, a.x - m.x, a.y - m.y, m.r, true);
        hitCircle(a.x, a.y, 46, 7, 160);
        ev(g, 'slam', { x: a.x, y: a.y, r: 46, kind: m.kind });
        break;
      case 'bolt': monsterShot(g, m, a.a, 390, 7, 'imp'); break;
      case 'slam':
        hitCircle(m.x, m.y, a.r, a.dmg || 16, 320);
        ev(g, 'slam', { x: m.x, y: m.y, r: a.r, kind: m.kind });
        break;
      case 'rocks':
        for (const pt of a.pts) { hitCircle(pt.x, pt.y, 52, 14, 120); ev(g, 'slam', { x: pt.x, y: pt.y, r: 52, kind: 'rock' }); }
        break;
      case 'fan':
        for (let i = -3; i <= 3; i++) monsterShot(g, m, a.a + i * 0.15, 360, 10, 'hexwing', 10);
        break;
      case 'summon': {
        const n = m.kind === 'boss' ? 3 : 2, kind = m.kind === 'boss' ? 'slime' : 'imp';
        for (let i = 0; i < n; i++) {
          const ang = rnd(g) * TAU, x = m.x + Math.cos(ang) * (m.r + 40), y = m.y + Math.sin(ang) * (m.r + 40);
          if (!World.inWater(x, y) && !World.pointBlocked(x, y, 16)) {
            const s = spawnMonster(g, kind, x, y, { summoner: m.id, hp: MONSTERS[kind].hp * 0.7, maxHp: MONSTERS[kind].hp * 0.7 });
            s.state = 'chase'; s.cd = 0.8;
          }
        }
        ev(g, 'summon', { x: m.x, y: m.y, kind: m.kind });
        break;
      }
      case 'slams':
        for (const pt of a.pts) { hitCircle(pt.x, pt.y, 82, 24, 260); ev(g, 'slam', { x: pt.x, y: pt.y, r: 82, kind: 'boss' }); }
        break;
      case 'ring':
        for (let i = 0; i < a.n; i++) monsterShot(g, m, a.off + (i / a.n) * TAU, 300, 12, 'warden', 12, 2.2);
        ev(g, 'roar', { x: m.x, y: m.y });
        break;
      case 'sweep':
        hitCircle(m.x, m.y, a.r, 28, 420);
        ev(g, 'slam', { x: m.x, y: m.y, r: a.r, kind: 'boss', big: true });
        break;
    }
    m.atk = null;
  }

  function stepMonster(g, m, dt) {
    tickStatus(g, m, dt);
    if (!m.alive) return;
    m.hurtT = Math.max(0, m.hurtT - dt);
    if (m.kind === 'dummy') { m.kx = 0; m.ky = 0; return; }
    m.cd -= dt;
    if (m.staggerT > 0) { m.staggerT -= dt; if (m.state === 'windup') { m.state = 'chase'; m.atk = null; g.telegraphs = g.telegraphs.filter((t) => t.owner !== m.id); } }
    if (Math.abs(m.kx) + Math.abs(m.ky) > 1) {
      World.moveEntity(m, m.kx * dt, m.ky * dt, m.r, m.kind === 'boss');
      m.kx *= Math.pow(0.004, dt); m.ky *= Math.pow(0.004, dt);
    }
    if (m.kind === 'boss' && !m.enraged && m.hp < m.maxHp * 0.35) { m.enraged = true; ev(g, 'enrage', { x: m.x, y: m.y }); }
    const d0 = MONSTERS[m.kind];
    if (m.state === 'windup') {
      m.atk.t -= dt;
      if (m.atk.t <= 0) { resolveAttack(g, m); m.state = 'recover'; m.stT = 0.35; }
      return;
    }
    if (m.state === 'recover') { m.stT -= dt; if (m.stT <= 0) m.state = 'chase'; return; }
    if (m.staggerT > 0 || m.st.root > 0) return;
    const leashOrigin = m.kind === 'boss' ? { x: CX, y: CY } : m.home;
    const leash = m.kind === 'boss' ? ARENA_R + 60 : m.summoner ? 900 : 520;
    const t = monsterTarget(g, m, m.aggro != null ? m.aggro : d0.aggro);
    let speed = d0.speed * (m.st.slow > 0 ? 0.6 : 1) * (m.enraged ? 1.3 : 1);
    // It answers an attacker standing well outside its leash too (the Warden's leash is small and Sol's lance
    // reaches ~760 from the arena centre); it still never walks past the leash itself (see below).
    const reach = leash + (t && t === provokedBy(g, m) ? 470 : 200);
    if (t && dist(t, leashOrigin) < reach) {
      m.target = t.id;
      const d = dist(m, t), a = angleTo(m, t);
      m.face = a;
      const range = { slime: 140, imp: 340, golem: 85, eliteGolem: 380, eliteImp: 360, boss: 560 }[m.kind];
      const keep = m.kind === 'imp' ? 210 : m.kind === 'eliteImp' ? 230 : 0;
      if (d < range && m.cd <= 0 && !World.segmentBlocked(m.x, m.y, t.x, t.y)) { startAttack(g, m, t); return; }
      let mx = 0, my = 0;
      if (keep && d < keep) { mx = -Math.cos(a); my = -Math.sin(a); }
      else if (d > (keep || m.r + 18)) { mx = Math.cos(a); my = Math.sin(a); }
      const nx = m.x + mx * speed * dt, ny = m.y + my * speed * dt;
      if (Math.hypot(nx - leashOrigin.x, ny - leashOrigin.y) < leash) World.moveEntity(m, mx * speed * dt, my * speed * dt, m.r, m.kind === 'boss');
      m.state = 'chase';
    } else {
      m.target = -1;
      m.stT -= dt;
      const dh = dist(m, leashOrigin);
      if (dh > 60) {
        const a = angleTo(m, leashOrigin);
        World.moveEntity(m, Math.cos(a) * speed * 0.7 * dt, Math.sin(a) * speed * 0.7 * dt, m.r, m.kind === 'boss');
        m.face = a;
      } else {
        if (m.stT <= 0) { m.stT = 1.5 + rnd(g) * 2; m.wanderA = rnd(g) * TAU; }
        if (m.stT > 0.8) { World.moveEntity(m, Math.cos(m.wanderA) * speed * 0.3 * dt, Math.sin(m.wanderA) * speed * 0.3 * dt, m.r); m.face = m.wanderA; }
      }
      if (m.hp < m.maxHp && !m.chainId) m.hp = Math.min(m.maxHp, m.hp + 3 * dt);
      m.state = 'idle';
    }
  }

  // ------------------------------------------------------------- hazards --
  // Rockfalls, thorn traps and the final panic ring (cfg.hazards, on by default).
  function stepHazards(g, dt) {
    if (!g.cfg.hazards) return;
    for (const th of g.thorns) if (!th.armed) { th.rearm -= dt; if (th.rearm <= 0) th.armed = true; }
    // Rockfalls in the ruins / quarry (telegraphed).
    g.rockT -= dt;
    if (g.rockT <= 0) {
      g.rockT = 3.5 + rnd(g) * 3;
      const ruin = World.RUINS[Math.floor(rnd(g) * World.RUINS.length)];
      const inside = g.players.filter((p) => activeWizard(p) && Math.hypot(p.x - ruin.x, p.y - ruin.y) < ruin.r + 60);
      const base = inside.length ? inside[Math.floor(rnd(g) * inside.length)] : ruin;
      const x = base.x + (rnd(g) - 0.5) * 90, y = base.y + (rnd(g) - 0.5) * 90;
      g.telegraphs.push({ id: g.nextId++, owner: -1, shape: 'circle', x, y, r: 58, t: 1.25, total: 1.25, rock: true });
    }
    // Final panic ring
    if (g.time >= g.cfg.panicAt) {
      const k = clamp((g.time - g.cfg.panicAt) / (g.cfg.duration - g.cfg.panicAt), 0, 1);
      g.ringR = g.cfg.ringStart + (g.cfg.ringEnd - g.cfg.ringStart) * k;
      if (Math.floor(g.time * 2) !== Math.floor((g.time - dt) * 2)) {
        for (const p of g.players) if (activeWizard(p) && Math.hypot(p.x - CX, p.y - CY) > g.ringR) damage(g, p, 4, -1, { fx: 'curse', keepsEscape: true });
      }
    }
  }

  function stepTelegraphs(g, dt) {
    for (let i = g.telegraphs.length - 1; i >= 0; i--) {
      const t = g.telegraphs[i];
      t.t -= dt;
      if (t.owner >= 100 && !g.monsters.some((m) => m.id === t.owner && m.alive && m.state === 'windup')) { g.telegraphs.splice(i, 1); continue; }
      if (t.t <= 0) {
        if (t.rock) {
          for (const p of g.players) if (activeWizard(p) && Math.hypot(p.x - t.x, p.y - t.y) < t.r + p.r) damage(g, p, 18, -1, { fx: 'rock', kb: 200, kbA: Math.atan2(p.y - t.y, p.x - t.x) });
          ev(g, 'slam', { x: t.x, y: t.y, r: t.r, kind: 'rock' });
        }
        g.telegraphs.splice(i, 1);
      }
    }
  }

  // ---------------------------------------------------------------- phases --
  function phaseOf(g) {
    const c = g.cfg, t = g.time;
    if (t < c.elitesAt) return 'explore';
    if (t < c.bossAt) return 'elites';
    if (t < c.portalsAt) return 'boss';
    if (t < c.panicAt) return 'extract';
    return 'panic';
  }
  function stepPhase(g) {
    const ph = phaseOf(g);
    if (ph !== g.phase) { g.phase = ph; ev(g, 'phase', { phase: ph }); }
    if (!g.spawned.elites && g.time >= g.cfg.elitesAt) {
      g.spawned.elites = true;
      for (const e of World.ELITE_SPAWNS) {
        spawnMonster(g, e.kind, e.x, e.y, { chainId: e.chainId, name: e.name });
        ev(g, 'eliteSpawn', { x: e.x, y: e.y, chainId: e.chainId, name: e.name });
      }
    }
    if (!g.spawned.boss && g.time >= g.cfg.bossAt) {
      g.spawned.boss = true;
      const b = World.BOSS_SPAWN;
      const m = spawnMonster(g, 'boss', b.x, b.y, { chainId: BOSS_ID, name: b.name });
      g.bossId = m.id;
      ev(g, 'bossSpawn', { x: b.x, y: b.y, name: b.name });
    }
  }

  // ------------------------------------------------------------------- AI --
  function shotThreat(g, p) {
    for (const s of g.shots) {
      if (s.owner === p.id) continue;
      const rx = p.x - s.x, ry = p.y - 14 - s.y;
      const sp2 = s.vx * s.vx + s.vy * s.vy;
      const tca = (rx * s.vx + ry * s.vy) / sp2;
      if (tca < 0 || tca > 0.38) continue;
      const cx = s.x + s.vx * tca, cy = s.y + s.vy * tca;
      if (Math.hypot(p.x - cx, p.y - 14 - cy) < p.r + s.r + 10) return Math.atan2(s.vy, s.vx);
    }
    for (const t of g.telegraphs) {
      if (t.shape === 'circle' && t.t < 0.6 && Math.hypot(p.x - t.x, p.y - t.y) < t.r + p.r) return Math.atan2(p.y - t.y, p.x - t.x) - Math.PI / 2;
    }
    return null;
  }

  function steer(g, p, tx, ty) {
    const ai = p.ai;
    // Route via bridges when the river separates us from the goal.
    if (World.riverSide(p.x, p.y) !== World.riverSide(tx, ty) && !World.onBridge(p.x, p.y, 30)) {
      let best = null, bd = 1e9;
      for (const b of World.BRIDGES) { const d = Math.hypot(b.x - p.x, b.y - p.y) + Math.hypot(b.x - tx, b.y - ty); if (d < bd) { bd = d; best = b; } }
      const side = World.riverSide(p.x, p.y) === 0 ? -1 : 1;
      const ex = best.x + side * 95, ey = best.y;
      if (Math.hypot(p.x - ex, p.y - ey) > 30) { tx = ex; ty = ey; } else { tx = best.x - side * 95; ty = best.y; }
    } else if (World.onBridge(p.x, p.y, 30) && World.riverSide(p.x, p.y) !== World.riverSide(tx, ty)) {
      const b = World.onBridge(p.x, p.y, 30);
      tx = World.riverSide(tx, ty) === 0 ? b.x - 100 : b.x + 100; ty = b.y;
    }
    let a = Math.atan2(ty - p.y, tx - p.x);
    if (ai.detourT > 0) { ai.detourT -= 0.016; a = ai.detourA; }
    const clear = (ang) => {
      for (const d of [24, 46]) {
        const x = p.x + Math.cos(ang) * d, y = p.y + Math.sin(ang) * d;
        if (World.pointBlocked(x, y, 14) || World.inWater(x, y, 6)) return false;
      }
      return true;
    };
    if (!clear(a)) {
      for (const off of [0.5, -0.5, 1.0, -1.0, 1.5, -1.5, 2.2, -2.2]) {
        const o = off * ai.strafe;
        if (clear(a + o)) { a += o; break; }
      }
    }
    return a;
  }

  function nearestBy(list, p, filter) {
    let best = null, bd = 1e9;
    for (const o of list) { if (filter && !filter(o)) continue; const d = dist(o, p); if (d < bd) { bd = d; best = o; } }
    return best;
  }

  function npcThink(g, p) {
    const ai = p.ai, pr = p.profile, hp = p.hp / p.maxHp;
    const portalsOpen = g.phase === 'extract' || g.phase === 'panic';
    const rivals = g.players.filter((o) => o !== p && activeWizard(o) && !concealedFrom(g, o, p));
    const wizards = rivals.filter((o) => dist(o, p) < 900);
    const monsters = g.monsters.filter((m) => m.alive && dist(m, p) < (m.chainId != null ? 620 : 420));
    const noise = () => (rnd(g) - 0.5) * 0.3;
    const opts = [];
    if (portalsOpen) {
      const portal = nearestBy(World.PORTALS, p);
      let u = 0;
      if (p.essence >= pr.extractAt) u += 1.2;
      if (g.phase === 'panic') u += 1.4;
      if (hp < 0.35 && p.essence > 15) u += 0.9;
      if (g.cfg.duration - g.time < 22) u += 2;
      opts.push({ type: 'extract', x: portal.x, y: portal.y, u: u + noise() * 0.5 });
    }
    const threat = nearestBy(wizards.concat(monsters.filter((m) => m.state !== 'idle')), p);
    if (threat && hp < 0.3 + pr.caution * 0.25 && dist(threat, p) < 360) {
      const a = angleTo(threat, p);
      opts.push({ type: 'retreat', x: p.x + Math.cos(a) * 300, y: p.y + Math.sin(a) * 300, u: 1.1 + pr.caution * 0.6 + noise() });
    }
    if (hp < 0.6 && p.reagents < HEAL_COST && !(threat && dist(threat, p) < 260)) {
      const c = nearestBy(World.CAULDRONS, p);
      if (dist(c, p) < 700) opts.push({ type: 'brew', x: c.x, y: c.y, u: 0.5 + (0.6 - hp) + noise() }); // rest at a cauldron
    }
    // a person counts as a bit closer than they are, so NPCs do come for you (still one NPC at a time, below)
    let w = null, wd = 1e9;
    for (const o of wizards) { const d = dist(o, p) * (o.human ? 0.7 : 1); if (d < wd) { wd = d; w = o; } }
    const phaseAggro = { explore: 0.9, elites: 0.95, boss: 0.95, extract: 1, panic: 1 }[g.phase] || 1;
    if (w) {
      const d = dist(w, p);
      const provoked = p.lastHitBy === w.id && g.time - p.lastHitT < 3 ? 0.45 : 0;
      // Fair to people: NPC rivals leave humans alone while everyone explores unless attacked, never gang up
      // on one human, and value hunting a human less than hunting each other (measured: a first-time player
      // otherwise died in the first minute half the time). Bot-only matches are unaffected.
      const human = w.human && !provoked;
      const ganged = w.human && g.players.some((o) => o !== p && o.ai && o.ai.goal && o.ai.goal.type === 'fight' && o.ai.goal.target === w.id);
      // Rivals duel: they notice wizards from further away, and hunters track one across the map once the
      // elites are out. A human still gets the first g.cfg.humanGrace seconds to find their feet.
      const sees = d < 680 + pr.hunt * 280;
      if ((sees || provoked) && g.time >= (g.cfg.truce || 0) && !(human && g.time < (g.cfg.humanGrace || 0)) && !(human && ganged)) {
        opts.push({ type: 'fight', target: w.id, x: w.x, y: w.y, u: (pr.aggr * phaseAggro + provoked) * (0.55 + 0.45 * (1 - w.hp / w.maxHp)) * (0.3 + hp * 0.8) * (d < 300 ? 1.15 : 0.8) * (human ? g.cfg.npcVsHuman : 1) + noise() });
      }
    }
    // No rival in sight: after the first seconds, go looking for the nearest one (wizards are a match's
    // main rivals; without this, NPCs drifted apart and hardly ever met). A person is sought less often
    // and never by two NPCs at once.
    if (!w && g.time > 12 && hp > 0.5) {
      const far = nearestBy(rivals, p, (o) => !(o.human && rivals.length > 1 && g.players.some((q) => q !== p && q.ai && q.ai.goal && q.ai.goal.type === 'fight' && q.ai.goal.target === o.id)));
      if (far) opts.push({ type: 'fight', target: far.id, x: far.x, y: far.y, u: (pr.aggr * 0.5 + pr.hunt * 0.25) * (far.human ? g.cfg.npcVsHuman : 1) + noise() });
    }
    const mm = nearestBy(monsters, p, (m) => m.kind !== 'boss' && !(m.chainId != null && hp < 0.6));
    if (mm) opts.push({ type: 'fight', target: mm.id, x: mm.x, y: mm.y, u: (pr.aggr * 0.45 + pr.greed * 0.35) * (0.4 + hp * 0.7) * (mm.chainId != null ? pr.hunt + 0.4 : 1) + noise() });
    const boss = g.monsters.find((m) => m.kind === 'boss' && m.alive);
    if (boss && hp > 0.45) opts.push({ type: 'fight', target: boss.id, x: boss.x, y: boss.y, u: pr.hunt * 0.95 * hp * (boss.wardBroken ? 1.25 : 1) * (boss.hp < boss.maxHp * 0.3 ? 1.4 : 1) + noise() });
    const chest = npcLeavesChests(g) ? null : nearestBy(g.chests, p, (c) => !c.open);
    if (chest) opts.push({ type: 'chest', x: chest.x, y: chest.y, u: pr.greed * 1.15 * (1 - dist(chest, p) / 2600) + noise() });
    const pick = nearestBy(g.pickups, p, (q) => dist(q, p) < 320);
    if (pick) opts.push({ type: 'pickup', x: pick.x, y: pick.y, u: pr.greed * (pick.kind === 'essence' ? 0.85 : 0.55) + noise() });
    if (!ai.wander || dist(ai.wander, p) < 80 || rnd(g) < 0.05) {
      const z = World.ZONES[Math.floor(rnd(g) * World.ZONES.length)];
      ai.wander = { x: z.x + (rnd(g) - 0.5) * 200, y: z.y + (rnd(g) - 0.5) * 200 };
    }
    opts.push({ type: 'explore', x: ai.wander.x, y: ai.wander.y, u: pr.explore * 0.5 + noise() });
    // stickiness: keep current goal unless clearly better
    let best = opts[0];
    for (const o of opts) {
      if (ai.goal && o.type === ai.goal.type && o.target === ai.goal.target) o.u += 0.15;
      if (o.u > best.u) best = o;
    }
    ai.goal = best;
  }

  function npcInput(g, p, dt) {
    const ai = p.ai, pr = p.profile, h = HEROES[p.hero];
    ai.thinkT -= dt;
    if (ai.thinkT <= 0) { ai.thinkT = 0.25 + rnd(g) * 0.35; npcThink(g, p); }
    const inp = { dx: 0, dy: 0, aim: p.aim, element: 0 };
    const goal = ai.goal || { type: 'explore', x: CX, y: CY };
    let tx = goal.x, ty = goal.y;
    let target = goal.target != null ? findEntity(g, goal.target) : null;
    if (target && (!target.alive || target.extracted)) { target = null; ai.thinkT = 0; }
    if (target) { tx = target.x; ty = target.y; }

    // Stuck detection
    ai.stuckT += dt;
    if (ai.stuckT > 0.8) {
      // an NPC heading for a portal may detour too; only inside the portal is standing still the point
      const atPortal = goal.type === 'extract' && Math.hypot(goal.x - p.x, goal.y - p.y) < 70;
      if (Math.hypot(p.x - ai.lastX, p.y - ai.lastY) < 10 && !atPortal) { ai.detourT = 0.5; ai.detourA = rnd(g) * TAU; }
      ai.stuckT = 0; ai.lastX = p.x; ai.lastY = p.y;
    }
    ai.strafeT -= dt;
    if (ai.strafeT <= 0) { ai.strafeT = 0.6 + rnd(g) * (1.6 - pr.trick); if (rnd(g) < 0.5 + pr.trick * 0.3) ai.strafe *= -1; }

    let moveA = null;
    const d = Math.hypot(tx - p.x, ty - p.y);
    if (target) {
      const prefer = h.primary.speed * h.primary.life * 0.72;
      const a = Math.atan2(ty - p.y, tx - p.x);
      if (d > prefer) moveA = steer(g, p, tx, ty);
      else if (d < prefer * 0.45) moveA = a + Math.PI + ai.strafe * 0.6;
      else moveA = a + (Math.PI / 2) * ai.strafe;
      // Aim with lead + error
      const lead = d / h.primary.speed;
      const tvx = target.kind === 'wizard' && target.moving ? Math.cos(target.face) * HEROES[target.hero].speed : 0;
      const tvy = target.kind === 'wizard' && target.moving ? Math.sin(target.face) * HEROES[target.hero].speed : 0;
      inp.aim = Math.atan2(ty - 14 + tvy * lead * 0.7 - p.y, tx + tvx * lead * 0.7 - p.x) + (rnd(g) - 0.5) * pr.aimErr * 2 * (p.st.blind > 0 ? 4 : 1) * (target.human ? g.cfg.npcAimVsHuman : 1);
      inp.ax = tx; inp.ay = ty;
      if (d < h.primary.speed * h.primary.life * 1.05 && !World.segmentBlocked(p.x, p.y - 10, tx, ty - 10)) inp.fire = true;
      // Abilities
      if (p.cd.ability <= 0) {
        if (h.key === 'ember' && d < 120) inp.ability = true;
        else if (h.key === 'frost' && d < 125) inp.ability = true;
        else if (h.key === 'bramble' && d < 250 && rnd(g) < 0.08) inp.ability = true;
        else if (h.key === 'vesper' && ((p.hp < p.maxHp * 0.4 && d < 200) || (d > prefer * 1.3 && pr.aggr > 0.6 && rnd(g) < 0.05))) {
          inp.ability = true;
          if (p.hp < p.maxHp * 0.4) { inp.ax = p.x - (tx - p.x); inp.ay = p.y - (ty - p.y); }
        } else if (h.key === 'sol' && p.hp < p.maxHp * 0.65 && d < 220) inp.ability = true;
      }
      if (p.ult >= 100 && d < 360 && (target.kind === 'wizard' || target.chainId != null || rnd(g) < 0.02)) inp.ult = true;
      // Hex flask: wizards, elites and the boss
      if (target.chainId != null && !isWizard(target) && p.reagents >= 4 && p.cd.flask <= 0 && d < 380 && (p.flasks[target.chainId] || 0) < flaskLimit(target.chainId) && rnd(g) < (0.02 + 0.03 * pr.trick) * (target.kind === 'boss' ? 2 : 1)) {
        const mem = ai.hexMemory[target.chainId];
        let el;
        if (mem && mem.good >= 0) el = mem.good;
        else {
          const untried = [0, 1, 2, 3].filter((e) => !(mem && mem.tried.includes(e)));
          el = untried.length ? untried[Math.floor(rnd(g) * untried.length)] : Math.floor(rnd(g) * 4);
        }
        inp.flask = true; inp.element = el;
        inp.ax = tx; inp.ay = ty;
      }
      // ...and now and then a splash at a rival wizard, keeping 3 herbs back for healing
      if (isWizard(target) && p.reagents >= FLASK_COST + 3 && p.cd.flask <= 0 && d < 380 && rnd(g) < 0.012 * (0.5 + pr.trick)) {
        inp.flask = true; inp.element = Math.floor(rnd(g) * 4); inp.ax = tx; inp.ay = ty;
      }
    } else {
      if (d > 26) moveA = steer(g, p, tx, ty);
      if (goal.type === 'brew' && d < 60) moveA = null; // rest beside the cauldron
      if (goal.type === 'extract' && d < 50) moveA = null; // stand still in the portal
      if (moveA != null) inp.aim = moveA;
    }
    if (moveA != null && !(goal.type === 'extract' && p.extracting)) { inp.dx = Math.cos(moveA); inp.dy = Math.sin(moveA); }
    // Dodge incoming
    ai.dodgeT -= dt;
    if (ai.dodgeT <= 0) {
      const threatA = shotThreat(g, p);
      if (threatA != null) {
        ai.dodgeT = pr.reaction;
        const side = threatA + (Math.PI / 2) * (rnd(g) < 0.5 ? 1 : -1);
        inp.dx = Math.cos(side); inp.dy = Math.sin(side);
        if (p.cd.dash <= 0 && rnd(g) < 0.3 + pr.caution * 0.35) inp.dash = true;
      }
    }
    if (p.reagents >= HEAL_COST && p.hp < p.maxHp * (0.35 + pr.caution * 0.2)) inp.heal = true;
    return inp;
  }

  /** Defensive takeover for disconnected humans: dodge, retreat, defend. Nothing else. */
  function botInput(g, p, dt) {
    const ai = p.ai;
    const inp = { dx: 0, dy: 0, aim: p.aim };
    const threats = g.players.filter((o) => o !== p && activeWizard(o) && dist(o, p) < 320)
      .concat(g.monsters.filter((m) => m.alive && dist(m, p) < 300));
    const near = nearestBy(threats, p);
    if (near) {
      const a = angleTo(near, p);
      const d = dist(near, p);
      if (d < 260) { const ma = steer(g, p, p.x + Math.cos(a) * 200, p.y + Math.sin(a) * 200); inp.dx = Math.cos(ma); inp.dy = Math.sin(ma); }
      if (d < 240) { inp.aim = angleTo(p, near); inp.fire = true; }
      if (p.hero === 4 && p.cd.ability <= 0 && d < 160) inp.ability = true;
      if (p.hero === 1 && p.cd.ability <= 0 && d < 110) inp.ability = true;
    }
    ai.dodgeT -= dt;
    if (ai.dodgeT <= 0) {
      const ta = shotThreat(g, p);
      if (ta != null) { ai.dodgeT = 0.25; const s = ta + Math.PI / 2; inp.dx = Math.cos(s); inp.dy = Math.sin(s); if (p.cd.dash <= 0 && rnd(g) < 0.4) inp.dash = true; }
    }
    if (g.cfg.hazards && g.time >= g.cfg.panicAt && Math.hypot(p.x - CX, p.y - CY) > g.ringR - 80) {
      const ma = steer(g, p, CX, CY); inp.dx = Math.cos(ma); inp.dy = Math.sin(ma);
    }
    if (p.reagents >= HEAL_COST && p.hp < p.maxHp * 0.4) inp.heal = true;
    return inp;
  }

  // ------------------------------------------------------------------ step --
  function sanitizeInput(i) {
    if (!i || typeof i !== 'object') return {};
    return {
      dx: num(i.dx, -1, 1), dy: num(i.dy, -1, 1), aim: num(i.aim, -7, 7, NaN),
      ax: num(i.ax, 0, W, NaN), ay: num(i.ay, 0, H, NaN),
      element: Number.isFinite(i.element) ? clamp(Math.trunc(i.element), 0, 3) : undefined,
      fire: i.fire === true, ability: i.ability === true, ult: i.ult === true, dash: i.dash === true,
      interact: i.interact === true, flask: i.flask === true, fw: i.fw === true, heal: i.heal === true,
    };
  }

  function step(g, inputs = {}, dt = 1 / 30) {
    g.fresh = [];
    if (g.ended) return g.fresh;
    dt = clamp(dt, 0, 0.1);
    // 3-2-1 before the realm opens: nothing moves and the match clock does not run (authoritative, so the
    // browser and the server agree).
    if (g.countdown > 0 && !g.camp) {
      const n = Math.ceil(g.countdown);
      if (n !== g.cdShown) { g.cdShown = n; ev(g, 'countdown', { n }); }
      g.countdown = Math.max(0, g.countdown - dt); g.tick++;
      if (g.countdown <= 0) ev(g, 'countdown', { n: 0 });
      return g.fresh;
    }
    g.time += dt; g.tick++;
    stepPhase(g);
    for (const p of g.players) {
      if (!p.alive || p.extracted) { if (!p.alive) tickStatus(g, p, 0); continue; }
      let inp;
      if (p.control === 'human') inp = sanitizeInput(inputs[p.id]);
      else if (p.control === 'bot') inp = botInput(g, p, dt);
      else inp = npcInput(g, p, dt);
      stepPlayer(g, p, inp, dt);
    }
    for (const m of g.monsters) stepMonster(g, m, dt);
    if (g.camp) stepCamp(g, dt);
    if (g.tick % 90 === 0) g.monsters = g.monsters.filter((m) => m.alive || m.chainId != null || g.time - (m.deadAt || 0) < 3);
    updateShots(g, dt);
    updateZones(g, dt);
    updateFlasks(g, dt);
    stepTelegraphs(g, dt);
    stepHazards(g, dt);
    if (g.time >= g.cfg.duration || !g.players.some(activeWizard)) finish(g);
    return g.fresh;
  }

  function finish(g) {
    if (g.ended) return;
    g.ended = true; g.phase = 'done';
    for (const p of g.players) if (p.alive && !p.extracted) { p.lost = true; p.extracting = null; }
    const extracted = g.players.filter((p) => p.extracted);
    extracted.sort((a, b) => b.essence - a.essence || a.extractedAt - b.extractedAt);
    g.winner = extracted.length ? extracted[0].id : null;
    ev(g, 'end', { winner: g.winner, provisional: g.mode === 'verified' });
  }

  function setControl(g, slot, control, conn) {
    const p = g.players[slot];
    if (!p || !p.human) return;
    p.control = control;
    if (conn) p.conn = conn;
    if (conn === 'abandoned') p.abandoned = true;
  }

  // ----------------------------------------------------------------- views --
  const r1 = (v) => Math.round(v * 10) / 10;
  function publicStatuses(st) {
    const o = {};
    for (const k of ['burn', 'poison', 'slow', 'root', 'blind', 'iframe', 'hot']) if (st[k] > 0) o[k] = r1(st[k]);
    return o;
  }

  // Events whose x,y is where a wizard stands: hidden from a viewer that wizard is concealed from (like the wizard).
  const POS_OF_OWNER = { heal: 1, dash: 1, pickup: 1 };
  const POS_OF_TARGET = { hit: 1, dodge: 1, shieldHit: 1 }; // a hit is still shown to the one who landed it

  /** Redacted snapshot for one seat. With `sinceId` (a number) only events with a larger id are included, and
   *  `evTo` says where the next call should continue from; without it every buffered event is sent (unchanged). */
  function view(g, viewer = -1, sinceId) {
    const me = viewer >= 0 ? g.players[viewer] : null;
    const hidden = g.players.map((p) => p !== me && p.alive && !p.extracted && !!me && me.alive && !me.extracted && concealedFrom(g, p, me));
    const hiddenSlot = (s) => s >= 0 && s < SLOTS && hidden[s];
    const eventHidden = (e) => (POS_OF_OWNER[e.type] && hiddenSlot(e.owner)) || (POS_OF_TARGET[e.type] && e.src !== viewer && hiddenSlot(e.target));
    const since = Number.isFinite(sinceId) ? sinceId : null;
    const players = g.players.map((p) => {
      const base = {
        id: p.id, hero: p.hero, name: p.name, human: p.human, tier: p.tier, control: p.control, conn: p.conn, abandoned: p.abandoned,
        alive: p.alive, extracted: p.extracted, lost: !!p.lost, kills: p.kills,
      };
      if (hidden[p.id]) {
        base.concealed = true;
        return base;
      }
      Object.assign(base, {
        x: r1(p.x), y: r1(p.y), hp: Math.ceil(p.hp), maxHp: p.maxHp, shield: Math.ceil(p.shield), st: publicStatuses(p.st),
        face: r1(p.face), aim: r1(p.aim), castT: r1(p.castT), hurtT: r1(p.hurtT), dashT: r1(p.dashT), moving: p.moving, pose: p.poseT > 0 ? p.pose : 0,
        extracting: p.extracting ? round2(p.extracting.t / g.cfg.extractTime) : 0, inBush: !!World.inBush(p.x, p.y),
      });
      if (p === me) {
        Object.assign(base, {
          essence: p.essence, reagents: p.reagents, potions: p.potions, ult: Math.floor(p.ult), sealedChests: p.sealedChests,
          attacker: p.lastHitBy >= 0 && g.time - p.lastHitT < 4 ? p.lastHitBy : -1, // who hurt you recently (simple controls fight back)
          cd: { primary: r1(p.cd.primary), ability: r1(p.cd.ability), dash: r1(p.cd.dash), flask: r1(p.cd.flask), heal: r1(p.cd.heal) },
          flasks: Object.assign({}, p.flasks), damageDealt: p.damageDealt,
        });
      }
      return base;
    });
    const out = {
      v: 1, mode: g.mode, camp: !!g.camp, time: r1(g.time), duration: g.cfg.duration, cfg: g.cfg, phase: g.phase, ended: g.ended, winner: g.winner,
      ringR: Math.round(g.ringR), you: viewer, countdown: Math.ceil(g.countdown || 0),
      players,
      monsters: g.monsters.filter((m) => m.alive || m.chainId != null).map((m) => ({
        id: m.id, kind: m.kind, name: m.name, chainId: m.chainId, x: r1(m.x), y: r1(m.y), r: m.r, hp: Math.ceil(m.hp), maxHp: m.maxHp,
        alive: m.alive, face: r1(m.face), state: m.state, hurtT: r1(m.hurtT), wardBroken: m.wardBroken, staggerT: r1(m.staggerT),
        enraged: m.enraged, st: publicStatuses(m.st), windup: m.atk ? r1(1 - m.atk.t / m.atk.total) : 0,
      })),
      shots: g.shots.map((s) => ({ id: s.id, x: r1(s.x), y: r1(s.y), vx: Math.round(s.vx), vy: Math.round(s.vy), fx: s.fx, r: s.r, team: s.team })),
      pickups: g.pickups.map((q) => ({ id: q.id, x: r1(q.x), y: r1(q.y), kind: q.kind, herb: !!q.herb })),
      chests: g.chests.map((c) => ({ id: c.id, open: c.open })),
      destructibles: g.destructibles.filter((d) => !d.alive).map((d) => d.id),
      thorns: g.thorns.map((t) => (t.armed ? 1 : 0)),
      zones: g.zones.filter((z) => z.kind !== 'trap' || z.owner === viewer || (me && Math.hypot(z.x - me.x, z.y - me.y) < 110))
        .map((z) => ({ id: z.id, kind: z.kind, owner: z.owner, x: r1(z.x), y: r1(z.y), r: z.r, t: r1(z.t), total: z.total })),
      telegraphs: g.telegraphs.map((t) => ({ id: t.id, shape: t.shape, x: r1(t.x), y: r1(t.y), r: t.r, a: t.a, len: t.len, w: t.w, spread: t.spread, k: r1(1 - t.t / t.total), soft: !!t.soft, rock: !!t.rock })),
      flasks: g.flasks.map((f) => ({ id: f.id, owner: f.owner, targetId: f.targetId, x: r1(f.x), y: r1(f.y), state: f.state, pending: f.verified && f.result == null, wait: f.verified && f.result == null ? r1(f.waitT || 0) : 0, mine: f.owner === viewer,
        // only the thrower sees which potion it is; in Verified matches even the server does not know (the
        // browser keeps it), so there the client fills it in from its own record (aid)
        aid: f.owner === viewer ? f.actionId : undefined, el: f.splash || (f.owner === viewer && !f.verified) ? f.element : undefined })),
      events: g.events.filter((e) => (since == null || e.id > since) && (e.private == null || e.private === viewer) && !eventHidden(e))
        .map((e) => { const o = Object.assign({}, e); delete o.private; return o; }),
    };
    // the cursor moves past events this seat may not see too, so a hidden one is never sent later by surprise
    if (since != null) out.evTo = g.events.length ? Math.max(since, g.events[g.events.length - 1].id) : since;
    return out;
  }

  function report(g) {
    const bossKill = g.log.find((e) => e.type === 'bossKill');
    return {
      mode: g.mode, seed: g.seed, duration: g.cfg.duration, endedAt: round2(g.time), ended: g.ended,
      arenaWinner: g.mode === 'practice' ? g.winner : null, provisionalWinner: g.winner,
      bossKilledBy: bossKill ? bossKill.slot : null,
      slots: g.players.map((p) => ({
        slot: p.id, human: p.human, wallet: p.wallet, name: p.name, hero: p.hero,
        extracted: p.extracted, extractedAt: p.extractedAt, alive: p.alive, abandoned: p.abandoned,
        kills: g.log.filter((e) => e.type === 'kill' && e.killer === p.id).map((e) => ({ victim: e.victim, killer: e.killer, t: e.t })),
        killedBy: (g.log.find((e) => e.type === 'kill' && e.victim === p.id) || {}).killer ?? null,
        chestsOpened: p.chestsOpened.slice(),
        bossKilledBy: bossKill ? bossKill.slot === p.id : false,
        essenceKnown: p.essence, sealedChests: p.sealedChests, damageDealt: Math.round(p.damageDealt),
      })),
      log: g.log.slice(),
      // Chain-ready, time-ordered final report: [1,victim,killer] (killer 255 = environment/monster),
      // [2,slot,chestId] chest openings, [3,slot,0] boss kill (slot 255 = no wizard credit).
      chainEvents: chainEvents(g),
      extractedMask: g.players.reduce((m, p) => (p.extracted ? m | (1 << p.id) : m), 0),
    };
  }

  /** One player's match facts, read from the engine log (the server uses this for wallet profiles). */
  function slotStats(rep, slot) {
    const mine = (type, f) => rep.log.filter((e) => e.type === type && (f ? f(e) : e.slot === slot)).length;
    const p = rep.slots.find((x) => x.slot === slot) || {};
    return {
      extracted: !!p.extracted, alive: !!p.alive,
      kills: mine('kill', (e) => e.killer === slot), chests: mine('chest'),
      crits: mine('hex', (e) => e.slot === slot && e.code === 2), wards: mine('hex', (e) => e.slot === slot && e.code === 3),
      elites: mine('eliteKill'), boss: mine('bossKill') > 0,
    };
  }
  /** Mastery XP for one match. Same table in the browser and on the server. */
  function matchXp(st) {
    return [['Match played', 40], ['Escaped', st.extracted ? 35 : 0], ['Realm champion', st.win ? 60 : 0], ['Wizards defeated', st.kills * 18],
      ['Chests', st.chests * 8], ['Critical hexes', st.crits * 12], ['Ward shattered', st.wards * 25], ['Elites', st.elites * 20], ['Wardenfall', st.boss ? 45 : 0]]
      .filter((x) => x[1] > 0);
  }

  function chainEvents(g) {
    const out = [];
    for (const e of g.log) {
      if (e.type === 'kill') out.push([1, e.victim, e.killer >= 0 ? e.killer : 255]);
      else if (e.type === 'chest') out.push([2, e.slot, e.chestId]);
      else if (e.type === 'bossKill') out.push([3, e.slot >= 0 ? e.slot : 255, 0]);
    }
    return out;
  }

  /** Decodes the contract's publicly decrypted hex result: the tier, nothing else. */
  function decodeHexByte(b) {
    return { code: clamp(b | 0, 0, 3) };
  }
  function applyHexByte(g, actionId, b) {
    const d = decodeHexByte(b);
    return applyHexResult(g, actionId, d.code);
  }

  return {
    W, H, CX, CY, SLOTS, HEROES, ELEMENTS, ELEMENT_COLORS, difficultyFor, HEX_CODES, HEAL_COST, FLASK_COST, PROFILES, MONSTERS, DEFAULT_CONFIG,
    create, step, view, report, chainEvents, slotStats, matchXp, applyHexResult, applyHexByte, decodeHexByte, setControl, sanitizeInput, pickHexTarget, hexDamage, flaskLimit, hexTargets, spawnMonster,
    dist, clamp, World,
  };
});
