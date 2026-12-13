'use strict';
// Engine rules: movement, combat, hex flasks (practice + verified), redaction, chain report shape, determinism.
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../web/engine.js');
const World = require('../web/world.js');

const DT = 1 / 30;
const humans = (n) => Array.from({ length: n }, (_, i) => ({ name: 'P' + i, hero: i % 5, human: true }));
function run(g, seconds, inputs = () => ({})) {
  const evs = [];
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n && !g.ended; i++) evs.push(...A.step(g, inputs(g), DT));
  return evs;
}
/** Four idle humans, monsters removed, standing in the open central circle: a clean lab for rule tests. */
function lab(opts = {}) {
  const g = A.create(humans(4), Object.assign({ seed: 7, secretSeed: 11 }, opts));
  g.monsters = []; g.countdown = 0;
  g.time = opts.at != null ? opts.at : 20; // past the opening truce
  const spots = [[860, 820], [1060, 820], [960, 900], [2000, 1400]];
  g.players.forEach((p, i) => { p.x = spots[i][0]; p.y = spots[i][1]; });
  return g;
}
/** A rooted, passive elite (chain id 5 or 6) placed `dx` east of `near`: hex targets are elites and the Warden only. */
function elite(g, chainId, near, dx = 250) {
  const m = A.spawnMonster(g, chainId === 5 ? 'eliteGolem' : 'eliteImp', near.x + dx, near.y, { chainId, name: 'E' + chainId });
  m.dr = 0; m.cd = 999; m.st.root = 999; m.aggro = 0;
  return m;
}
function throwAt(g, slot, target, extra = {}) {
  return A.step(g, { [slot]: Object.assign({ flask: true, ax: target.x, ay: target.y, element: 0 }, extra) }, DT);
}

test('create fills four slots: humans first, NPC rivals after', () => {
  const g = A.create([{ name: 'Ann', hero: 3, human: true }], { seed: 1 });
  assert.equal(g.players.length, 4);
  assert.equal(g.players[0].human, true);
  assert.equal(g.players[0].hero, 3);
  assert.equal(g.players[0].control, 'human');
  for (const p of g.players.slice(1)) { assert.equal(p.human, false); assert.equal(p.control, 'npc'); assert.equal(p.wallet ?? null, null); }
  g.players.forEach((p, i) => { assert.equal(p.id, i); assert.equal(p.chainId, i); });
  const full = A.create(humans(4), { seed: 1 });
  assert.equal(full.players.filter((p) => p.human).length, 4);
});

test('all five heroes have distinct kits', () => {
  assert.equal(A.HEROES.length, 5);
  assert.equal(new Set(A.HEROES.map((h) => h.primary.name)).size, 5);
  assert.equal(new Set(A.HEROES.map((h) => h.ability.name)).size, 5);
  assert.equal(new Set(A.HEROES.map((h) => h.ult.name)).size, 5);
});

test('movement follows speed and collides with water away from bridges', () => {
  const g = lab();
  const p = g.players[0];
  const x0 = p.x;
  run(g, 1, () => ({ 0: { dx: 1, dy: 0 } }));
  const expected = A.HEROES[p.hero].speed;
  assert.ok(Math.abs(p.x - x0 - expected) < expected * 0.1, `moved ${p.x - x0}, expected ~${expected}`);
  // River at y=800 runs near x≈1745; no bridge there. Walking east must stop at the bank.
  const y = 800, rx = World.riverXAt(y);
  assert.ok(!World.BRIDGES.some((b) => Math.abs(b.y - y) < 120), 'test row must not be a bridge');
  p.x = rx - 120; p.y = y;
  run(g, 2, () => ({ 0: { dx: 1, dy: 0 } }));
  assert.ok(p.x < rx, `wizard crossed the river at x=${p.x}`);
  assert.ok(!World.inWater(p.x, p.y), 'wizard is standing in water');
});

test('primary fire respects its cooldown', () => {
  const g = lab();
  const p = g.players[0];
  const shotsBefore = g.shots.length;
  A.step(g, { 0: { fire: true, aim: 0 } }, DT);
  const afterOne = g.shots.length;
  assert.ok(afterOne > shotsBefore, 'first cast creates a projectile');
  assert.ok(p.cd.primary > 0);
  A.step(g, { 0: { fire: true, aim: 0 } }, DT);
  assert.equal(g.shots.filter((s) => s.owner === 0).length, g.shots.filter((s) => s.owner === 0).length);
  assert.ok(g.shots.length <= afterOne, 'no second cast while on cooldown');
});

test('practice hex outcomes follow the hidden traits', () => {
  const g = lab();
  const tgt = elite(g, 5, g.players[0]);
  g.secrets.traits[5] = { weak: 2, res: 0 };
  const cases = [[2, 2], [0, 0], [1, 1]]; // element -> code
  for (const [element, code] of cases) {
    const thrower = g.players[0];
    thrower.flasks = {}; thrower.reagents = 2; thrower.cd.flask = 0; thrower.essence = 0;
    tgt.hp = tgt.maxHp = 500;
    throwAt(g, 0, tgt, { element });
    const evs = run(g, 2.5);
    const res = evs.find((e) => e.type === 'hexResult' && e.slot === 0);
    assert.ok(res, 'hex resolved');
    assert.equal(res.code, code, `element ${element}`);
    assert.equal(500 - tgt.hp, A.hexDamage(code));
  }
});

test('hex damage depends on the tier only and a flask costs herbs, never essence', () => {
  const g = lab();
  const p = g.players[0], tgt = elite(g, 5, g.players[0]);
  g.secrets.traits[5] = { weak: 2, res: 0 };
  p.reagents = 2; p.essence = 40;
  throwAt(g, 0, tgt, { element: 2 });
  assert.equal(p.reagents, 0, 'a flask costs 2 herbs');
  const res = run(g, 2.5).find((e) => e.type === 'hexResult');
  assert.equal(res.code, 2);
  assert.equal(res.amount, 45);
  assert.equal(p.essence, 40, 'no essence is spent on a flask');
});

test('herbs are the only consumable: H heals for 3 herbs, nothing without them', () => {
  const g = lab();
  const p = g.players[0];
  p.hp = 40; p.reagents = 4; p.lastHurtT = g.time;
  run(g, 0.1, () => ({ 0: { heal: true } }));
  assert.equal(p.reagents, 1);
  assert.ok(p.hp >= 78, `healed to ${p.hp}`);
  const hp = p.hp; p.cd.heal = 0; p.lastHurtT = g.time;
  run(g, 0.1, () => ({ 0: { heal: true } }));
  assert.ok(p.hp - hp < 5, 'no heal without 3 herbs');
});

test('chests open by walking into them; cauldrons heal while resting', () => {
  const g = lab();
  g.monsters = [];
  const p = g.players[0];
  const c = World.CHESTS[0];
  p.x = c.x; p.y = c.y + 30;
  const evs = run(g, 0.2);
  assert.ok(evs.some((e) => e.type === 'chestOpen' && e.slot === 0), 'chest opened on contact');
  const k = World.CAULDRONS[0];
  p.x = k.x + 60; p.y = k.y; p.hp = 30; p.lastHurtT = -10;
  run(g, 2);
  assert.ok(p.hp >= 50, `rested to ${p.hp}`);
});

test('a flask on a rival wizard splashes (never on chain); elites and the Warden get a hex', () => {
  const g = lab();
  const p = g.players[0], foe = g.players[1];
  foe.x = p.x + 200; foe.y = p.y;
  const hp = foe.hp;
  const thrown = throwAt(g, 0, foe, { element: 1 });
  assert.ok(!thrown.some((e) => e.type === 'hexRequest' || e.type === 'hexNoTarget'));
  const evs = run(g, 1);
  const splash = evs.find((e) => e.type === 'flaskSplash');
  assert.ok(splash && splash.word === 'SLOWED' && splash.targetId === foe.id);
  assert.ok(foe.hp < hp && foe.st.slow > 0, 'Frost splash damages and slows');
  assert.equal(p.flasks[undefined], undefined, 'no per-target hex limit is used up');
  const e = elite(g, 5, p, 300);
  assert.deepEqual(A.hexTargets(g, p, 'monster').map((t) => t.chainId), [5]);
  assert.equal(e.chainId, 5);
});

test('Verified: a person aiming at a wizard must say so (fw); otherwise only monsters are targets', () => {
  const g = lab({ mode: 'verified' });
  const p = g.players[0], foe = g.players[1];
  foe.x = p.x + 200; foe.y = p.y;
  // no fw: the element never travels, so the server will not pick a wizard
  assert.ok(throwAt(g, 0, foe, { element: undefined }).some((e) => e.type === 'hexNoTarget'));
  p.cd.flask = 0;
  const evs = throwAt(g, 0, foe, { fw: true, element: 2 });
  assert.ok(evs.some((e) => e.type === 'hexThrow' && e.splash));
  assert.ok(!evs.some((e) => e.type === 'hexRequest'), 'a splash is never sent on chain');
});

test('flask limits and reagent cost are enforced', () => {
  const g = lab();
  const p = g.players[0], tgt = elite(g, 5, p), t2 = elite(g, 6, p, -250);
  p.reagents = 6;
  throwAt(g, 0, tgt);
  assert.equal(p.reagents, 4);
  assert.equal(p.flasks[5], 1);
  run(g, 2);
  p.cd.flask = 0;
  const again = throwAt(g, 0, tgt);
  assert.ok(again.some((e) => e.type === 'hexLimit'));
  assert.equal(A.flaskLimit(1), 1); assert.equal(A.flaskLimit(5), 1); assert.equal(A.flaskLimit(4), 3);
  p.reagents = 1; p.cd.flask = 0;
  assert.ok(throwAt(g, 0, t2).some((e) => e.type === 'hexNoReagents'));
});

test('wizards can hit each other from the first second; an optional truce still blocks it', () => {
  const open = lab({ at: 0 });
  open.players[1].x = open.players[0].x + 90; open.players[1].y = open.players[0].y;
  const hp0 = open.players[1].hp;
  run(open, 3, () => ({ 0: { fire: true, aim: 0 } }));
  assert.ok(open.players[1].hp < hp0, 'no truce by default');
  const g = lab({ at: 0, config: { truce: 10 } });
  const a = g.players[0], b = g.players[1];
  b.x = a.x + 90; b.y = a.y;
  const hp = b.hp;
  run(g, 3, () => ({ 0: { fire: true, aim: 0 } }));
  assert.equal(b.hp, hp);
});

test('boss ward element shatters the ward (code 3) and the boss can take 3 flasks', () => {
  const g = A.create(humans(4), { seed: 3, secretSeed: 5, config: { elitesAt: 0.05, bossAt: 0.1, countdown: 0 } });
  run(g, 0.3);
  const boss = g.monsters.find((m) => m.kind === 'boss');
  assert.ok(boss, 'boss spawned');
  g.time = 20;
  g.secrets.traits[4] = { weak: 1, res: 2, ward: 3 };
  const p = g.players[0];
  p.x = boss.x - 250; p.y = boss.y; p.reagents = 6; p.hp = p.maxHp = 9999;
  throwAt(g, 0, boss, { element: 3 });
  const res = run(g, 2.5).find((e) => e.type === 'hexResult' && e.slot === 0);
  assert.equal(res.code, 3);
  assert.equal(boss.wardBroken, true);
  p.cd.flask = 0; boss.x = p.x + 250; boss.y = p.y;
  throwAt(g, 0, boss, { element: 1 });
  assert.equal(p.flasks[4], 2, 'second boss flask allowed');
});

test('verified mode holds no secrets and resolves only from applyHexByte', () => {
  const g = lab({ mode: 'verified' });
  assert.equal(g.secrets, null);
  const p = g.players[0], tgt = elite(g, 5, p);
  p.essence = 40;
  const evs = throwAt(g, 0, tgt, { element: 2 });
  const req = evs.find((e) => e.type === 'hexRequest');
  assert.ok(req, 'hexRequest emitted');
  assert.deepEqual([req.slot, req.target, req.element], [0, 5, 2]);
  assert.equal(req.private, 0, 'hexRequest is private to the thrower');
  // the flask waits sealed; no result is fabricated
  assert.ok(!run(g, 3).some((e) => e.type === 'hexResult'));
  assert.deepEqual(A.decodeHexByte(2), { code: 2 });
  assert.equal(A.applyHexByte(g, req.actionId, 2), true);
  assert.equal(A.applyHexByte(g, req.actionId, 1), false, 'a result applies once');
  const res = run(g, 1).find((e) => e.type === 'hexResult');
  assert.equal(res.code, 2);
  assert.equal(res.amount, 45, 'damage by tier only');
  assert.equal(p.essence, 40, 'nothing is spent');
  // the public view of another player never sees the element
  const other = A.view(g, 3);
  assert.ok(!other.events.some((e) => e.type === 'hexRequest' || e.type === 'hexDetail'));
});

test('verified hex fizzles after hexTimeout without a result', () => {
  const g = lab({ mode: 'verified', config: { hexTimeout: 2 } });
  throwAt(g, 0, elite(g, 5, g.players[0]));
  const evs = run(g, 3.5);
  assert.ok(evs.some((e) => e.type === 'hexUnresolved'));
  assert.ok(!evs.some((e) => e.type === 'hexResult'));
});

test('verified chests are sealed; practice chests reveal value privately', () => {
  for (const mode of ['verified', 'practice']) {
    const g = lab({ mode });
    const c = World.CHESTS[3];
    const p = g.players[0];
    p.x = c.x; p.y = c.y + 30; p.essence = 0;
    const evs = A.step(g, { 0: { interact: true } }, DT);
    if (mode === 'verified') {
      assert.ok(evs.some((e) => e.type === 'chestOpened' && e.chestId === 3 && e.slot === 0));
      assert.equal(p.sealedChests, 1); assert.equal(p.essence, 0);
    } else {
      const loot = evs.find((e) => e.type === 'chestLoot');
      assert.ok(loot && loot.private === 0 && loot.value >= 8);
      assert.equal(p.essence, loot.value);
    }
  }
});

test('views redact other players and never leak hidden traits', () => {
  const g = lab();
  g.players[1].essence = 77;
  const v = A.view(g, 0);
  const json = JSON.stringify(v);
  assert.ok(!/"traits"|"weak"|"ward":\d/.test(json), 'no trait data in view');
  assert.equal(v.players[0].essence, g.players[0].essence);
  for (const o of v.players.slice(1)) { assert.equal(o.essence, undefined); assert.equal(o.reagents, undefined); assert.equal(o.cd, undefined); }
  // concealment: a far-away wizard inside a bush is hidden
  const bush = World.BUSHES[0];
  const hid = g.players[2];
  hid.x = bush.x; hid.y = bush.y;
  g.players[0].x = bush.x + 600; g.players[0].y = bush.y;
  const v2 = A.view(g, 0);
  if (World.inBush(hid.x, hid.y)) { assert.equal(v2.players[2].concealed, true); assert.equal(v2.players[2].x, undefined); }
});

test('killer takes the victim\'s carried essence', () => {
  const g = lab();
  const a = g.players[0], b = g.players[1];
  a.hero = 0; b.x = a.x + 120; b.y = a.y; b.hp = 1; b.essence = 50; a.essence = 3;
  const evs = run(g, 2, () => ({ 0: { fire: true, aim: 0 } }));
  const kill = evs.find((e) => e.type === 'kill');
  assert.ok(kill, 'kill happened');
  assert.deepEqual([kill.victim, kill.killer], [1, 0]);
  assert.ok(a.essence >= 53, `essence transferred (${a.essence})`);
  assert.equal(b.alive, false);
});

test('a 3-2-1 countdown freezes the realm before it opens', () => {
  const g = A.create(humans(1), { seed: 4 });
  const p = g.players[0], x = p.x;
  const evs = run(g, 2.9, () => ({ 0: { dx: 1 } }));
  assert.deepEqual(evs.filter((e) => e.type === 'countdown').map((e) => e.n), [3, 2, 1]);
  assert.equal(p.x, x, 'nobody moves during the countdown');
  assert.equal(g.time, 0, 'the match clock waits');
  const go = run(g, 0.5, () => ({ 0: { dx: 1 } }));
  assert.ok(go.some((e) => e.type === 'countdown' && e.n === 0), 'GO');
  assert.ok(p.x > x, 'moves after GO');
});

test('standing still in an open portal extracts after the channel time (no key)', () => {
  const g = lab({ config: { elitesAt: 0, bossAt: 0, portalsAt: 0 } });
  run(g, 0.1);
  g.monsters = [];
  assert.equal(g.phase, 'extract');
  const P = World.PORTALS[0];
  const p = g.players[0];
  p.x = P.x; p.y = P.y + 10;
  const evs = run(g, A.DEFAULT_CONFIG.extractTime + 0.6);
  assert.ok(evs.some((e) => e.type === 'extract' && e.slot === 0));
  assert.equal(p.extracted, true);
});

test('report exposes ordered chain events and extractedMask', () => {
  const g = A.create([], { seed: 42, secretSeed: 9 });
  run(g, 260);
  assert.ok(g.ended);
  const r = A.report(g);
  assert.ok(Array.isArray(r.chainEvents) && r.chainEvents.length > 0);
  for (const e of r.chainEvents) {
    assert.equal(e.length, 3);
    assert.ok([1, 2, 3].includes(e[0]));
    if (e[0] === 1) { assert.ok(e[1] >= 0 && e[1] < 5); assert.ok(e[2] === 255 || (e[2] >= 0 && e[2] < 5)); assert.notEqual(e[1], e[2]); }
    if (e[0] === 2) { assert.ok(e[1] >= 0 && e[1] < 5); assert.ok(e[2] >= 0 && e[2] < 12); }
    if (e[0] === 3) { assert.ok(e[1] === 255 || (e[1] >= 0 && e[1] < 5)); assert.equal(e[2], 0); }
  }
  // chests appear at most once each; kills match the log order
  const chests = r.chainEvents.filter((e) => e[0] === 2).map((e) => e[2]);
  assert.equal(new Set(chests).size, chests.length);
  assert.equal(r.chainEvents.filter((e) => e[0] === 3).length, g.log.filter((l) => l.type === 'bossKill').length);
  let mask = 0; g.players.forEach((p) => { if (p.extracted) mask |= 1 << p.id; });
  assert.equal(r.extractedMask, mask);
});

test('sanitizeInput clamps hostile input', () => {
  const s = A.sanitizeInput({ dx: 1e9, dy: 'x', aim: NaN, ax: -5, ay: 1e9, element: 99, fire: 'yes', dash: true, __proto__: { x: 1 } });
  assert.equal(s.dx, 1); assert.equal(s.dy, 0);
  assert.ok(s.ax >= 0 && s.ay <= World.H);
  assert.equal(s.element, 3);
  assert.equal(s.fire, false); assert.equal(s.dash, true);
  assert.deepEqual(A.sanitizeInput(null), {});
});

test('full matches are deterministic for a seed and never produce NaN', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const g = A.create([{ name: 'H', hero: seed % 5, human: true }], { seed, secretSeed: seed * 7 });
    A.setControl(g, 0, 'bot');
    run(g, 250);
    assert.ok(g.ended, `seed ${seed} ended`);
    for (const p of g.players) for (const k of ['x', 'y', 'hp', 'essence']) assert.ok(Number.isFinite(p[k]), `seed ${seed} ${k}`);
    if (seed <= 4) {
      const h = A.create([{ name: 'H', hero: seed % 5, human: true }], { seed, secretSeed: seed * 7 });
      A.setControl(h, 0, 'bot');
      run(h, 250);
      assert.deepEqual(A.report(h).chainEvents, A.report(g).chainEvents, `seed ${seed} replay`);
      assert.equal(h.winner, g.winner);
    }
  }
});

test('NPC rivals leave chests to people for the first 20 s, then loot them', () => {
  const g = A.create(humans(1), { seed: 4242, secretSeed: 9 });
  let guard = 0;
  while (g.time < 19 && guard++ < 5000) A.step(g, {}, DT);
  assert.equal(g.chests.filter((c) => c.open).length, 0);
  while (g.time < 90 && guard++ < 10000) A.step(g, {}, DT);
  assert.ok(g.chests.some((c) => c.open && c.openedBy > 0), 'NPCs open chests after the wait');
  // bot-only matches are unaffected
  const b = A.create([], { seed: 4242, secretSeed: 9 });
  guard = 0;
  while (b.time < 20 && guard++ < 5000) A.step(b, {}, DT);
  assert.ok(b.chests.some((c) => c.open));
});
