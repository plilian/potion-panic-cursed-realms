/*
 * Potion Panic: Cursed Realms: static world definition for "The Cursed Grove".
 *
 * Shared by the browser (global `World`) and Node (`require('./world.js')`).
 * Everything in this file is public map data: geometry, props, spawn points,
 * chest positions. Nothing confidential lives here: chest CONTENTS and enemy
 * traits are generated per match (practice) or on-chain (verified).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.World = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const W = 2400;
  const H = 1600;
  const CX = 1200;
  const CY = 820;
  const MARGIN = 46;
  const ARENA_R = 250;

  // Deterministic map RNG so every client and the server agree on the layout.
  function mulberry(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ---------------------------------------------------------------- water --
  // River flows from the waterfall pond (north) to the south edge, east of center.
  const RIVER = [
    [1565, 100], [1590, 240], [1660, 360], [1770, 470], [1800, 640],
    [1735, 880], [1770, 1120], [1700, 1380], [1680, 1700],
  ];
  const RIVER_HALF = 38;
  const POND = { x: 1565, y: 112, rx: 118, ry: 74 };
  const WATERFALL = { x: 1565, y: 20, w: 120 };
  const BRIDGES = [
    { x: 1786, y: 555, len: 150, w: 76, angle: 0.08 },
    { x: 1748, y: 1000, len: 150, w: 76, angle: -0.08 },
    { x: 1696, y: 1460, len: 150, w: 76, angle: 0.02 },
  ];

  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy || 1;
    let t = ((px - ax) * dx + (py - ay) * dy) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
  }
  // The river is a smooth curve through the RIVER points (Catmull-Rom), sampled every ~12 units. Each
  // sample keeps its distance along the river (s) and the normal, so the renderer and the collision
  // code use exactly the same banks.
  function splinePath(P, step) {
    const out = [];
    for (let i = 0; i < P.length - 1; i++) {
      const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(P.length - 1, i + 2)];
      const n = Math.max(2, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / step));
      for (let k = 0; k < n; k++) {
        const t = k / n, t2 = t * t, t3 = t2 * t;
        const f = (a, b, c, d) => 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (3 * b - a - 3 * c + d) * t3);
        out.push({ x: f(p0[0], p1[0], p2[0], p3[0]), y: f(p0[1], p1[1], p2[1], p3[1]) });
      }
    }
    const last = P[P.length - 1];
    out.push({ x: last[0], y: last[1] });
    let s = 0;
    for (let i = 0; i < out.length; i++) {
      const a = out[Math.max(0, i - 1)], b = out[Math.min(out.length - 1, i + 1)];
      if (i) s += Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y);
      const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      out[i].s = s; out[i].nx = -(b.y - a.y) / l; out[i].ny = (b.x - a.x) / l;
    }
    return out;
  }
  const RIVER_PATH = splinePath(RIVER, 12);
  const RIVER_BOX = RIVER_PATH.reduce((b, p) => [Math.min(b[0], p.x), Math.max(b[1], p.x), Math.min(b[2], p.y), Math.max(b[3], p.y)], [1e9, -1e9, 1e9, -1e9]);
  /** Half-width of the water at distance s along the river: it narrows and widens like a real stream. */
  function riverHalfAt(s) {
    return RIVER_HALF * (1 + 0.1 * Math.sin(s / 97) + 0.05 * Math.sin(s / 41 + 1.3));
  }
  // Distance from (x, y) to the river's centre line, and how far the water reaches at that spot.
  const RI = { d: 0, half: 0 };
  function riverInfo(x, y) {
    RI.d = Infinity; RI.half = RIVER_HALF;
    if (x < RIVER_BOX[0] - 120 || x > RIVER_BOX[1] + 120 || y < RIVER_BOX[2] - 120 || y > RIVER_BOX[3] + 120) return RI;
    for (let i = 0; i < RIVER_PATH.length - 1; i++) {
      const a = RIVER_PATH[i], b = RIVER_PATH[i + 1];
      const d = segDist(x, y, a.x, a.y, b.x, b.y);
      if (d < RI.d) { RI.d = d; RI.half = riverHalfAt(a.s); }
    }
    return RI;
  }
  function riverDist(x, y) { return riverInfo(x, y).d; }
  function riverXAt(y) {
    const P = RIVER_PATH;
    if (y <= P[0].y) return P[0].x;
    for (let i = 0; i < P.length - 1; i++) {
      const a = P[i], b = P[i + 1];
      if (y >= Math.min(a.y, b.y) && y <= Math.max(a.y, b.y)) return a.x + (b.x - a.x) * ((y - a.y) / (b.y - a.y || 1));
    }
    return P[P.length - 1].x;
  }
  function onBridge(x, y, pad = 0) {
    for (const b of BRIDGES) {
      const c = Math.cos(-b.angle), s = Math.sin(-b.angle);
      const dx = x - b.x, dy = y - b.y;
      const lx = dx * c - dy * s, ly = dx * s + dy * c;
      if (Math.abs(lx) < b.len / 2 + pad && Math.abs(ly) < b.w / 2 - 6 + pad) return b;
    }
    return null;
  }
  function inPond(x, y, pad = 0) {
    const dx = (x - POND.x) / (POND.rx + pad), dy = (y - POND.y) / (POND.ry + pad);
    return dx * dx + dy * dy < 1;
  }
  function inWater(x, y, pad = 0) {
    if (onBridge(x, y)) return false;
    const r = riverInfo(x, y);
    return r.d < r.half + pad || inPond(x, y, pad);
  }
  /** 0 = west bank, 1 = east bank. Used by NPC routing (cross at bridges). */
  function riverSide(x, y) {
    return x < riverXAt(y) ? 0 : 1;
  }

  // ------------------------------------------------------- points of interest --
  const SPAWNS = [
    [250, 560], [2160, 610], [1990, 1470], [420, 1470],
  ];
  const PORTALS = [
    { id: 0, x: 700, y: 190 },
    { id: 1, x: 2250, y: 1080 },
    { id: 2, x: 1190, y: 1505 },
  ];
  const CAULDRONS = [
    { id: 0, x: 420, y: 830 },
    { id: 1, x: 2075, y: 830 },
    { id: 2, x: 1200, y: 1330 },
  ];
  const CHESTS = [
    { id: 0, x: 140, y: 150, hidden: true },
    { id: 1, x: 1200, y: 236 },
    { id: 2, x: 565, y: 455 },
    { id: 3, x: 340, y: 715 },
    { id: 4, x: 520, y: 1245 },
    { id: 5, x: 1010, y: 1430 },
    { id: 6, x: 2065, y: 1300 },
    { id: 7, x: 2275, y: 1480, hidden: true },
    { id: 8, x: 2150, y: 905 },
    { id: 9, x: 2090, y: 300 },
    { id: 10, x: 930, y: 600 },
    { id: 11, x: 1470, y: 1060 },
  ];
  const HIDDEN_GLADES = [
    { x: 150, y: 160, r: 120, entrance: [300, 220] },
    { x: 2265, y: 1465, r: 120, entrance: [2120, 1420] },
  ];
  const BOG = { x: 520, y: 1240, rx: 190, ry: 120 };
  const RUINS = [
    { x: 1200, y: 330, r: 170, name: 'Sunken Ruins' },
    { x: 2080, y: 320, r: 150, name: 'Golem Quarry' },
  ];
  const ZONES = [
    { x: 1200, y: 330, name: 'Sunken Ruins' },
    { x: 560, y: 420, name: 'Crystal Hollow' },
    { x: 420, y: 830, name: 'Moonwell Sanctum' },
    { x: 520, y: 1240, name: 'Witchmire Bog' },
    { x: 1200, y: 1330, name: 'Ember Cauldron' },
    { x: 2050, y: 1260, name: 'Mushroom Hollow' },
    { x: 2075, y: 830, name: 'Riverside Shrine' },
    { x: 2080, y: 320, name: 'Golem Quarry' },
    { x: CX, y: CY, name: 'Warden\'s Circle' },
  ];
  const PATHS = [
    [[CX, CY], [1200, 560], [1200, 330], [1190, 170]],
    [[CX, CY], [900, 790], [640, 820], [420, 830], [250, 600]],
    [[CX, CY], [1200, 1090], [1200, 1330], [1190, 1500]],
    [[CX, CY], [1460, 700], [1640, 580], [1786, 555], [1950, 640], [2075, 830]],
    [[CX, CY], [1460, 950], [1620, 1000], [1748, 1000], [1950, 1150], [2050, 1260], [1990, 1460]],
    [[420, 830], [440, 1100], [420, 1460]],
    [[1200, 330], [880, 260], [700, 190]],
    [[1200, 330], [1500, 300], [1660, 360]],
    [[1950, 640], [2080, 420], [2090, 320]],
    [[2075, 830], [2200, 1000], [2250, 1080]],
    [[640, 820], [560, 560], [560, 440]],
  ];

  // ---------------------------------------------------------------- obstacles --
  // Circles {x,y,r,kind}. They block movement and projectiles.
  const OBSTACLES = [];
  function ob(x, y, r, kind, extra) { OBSTACLES.push(Object.assign({ x, y, r, kind }, extra || {})); }

  // Arena pillars with four open entrances (N/E/S/W).
  for (const deg of [28, 62, 118, 152, 208, 242, 298, 332]) {
    const a = (deg * Math.PI) / 180;
    ob(CX + Math.cos(a) * (ARENA_R + 40), CY + Math.sin(a) * (ARENA_R + 26), 24, 'pillar');
  }
  // Sunken ruins
  ob(1070, 285, 26, 'column'); ob(1330, 285, 26, 'column');
  ob(1095, 410, 22, 'brokenColumn'); ob(1305, 410, 22, 'brokenColumn');
  ob(1200, 340, 34, 'shrine');
  ob(1000, 350, 30, 'wall'); ob(1400, 350, 30, 'wall');
  // Crystal hollow
  ob(470, 370, 40, 'crystalBig'); ob(650, 345, 32, 'crystalBig'); ob(600, 535, 28, 'crystalBig'); ob(440, 500, 24, 'crystalBig');
  // Sanctums + cauldrons
  for (const c of CAULDRONS) ob(c.x, c.y, 30, 'cauldron', { cauldron: c.id });
  ob(330, 900, 22, 'standingStone'); ob(500, 760, 22, 'standingStone');
  ob(2000, 760, 22, 'standingStone'); ob(2190, 760, 18, 'standingStone');
  ob(1110, 1390, 20, 'standingStone'); ob(1290, 1390, 20, 'standingStone');
  // Golem quarry boulders
  ob(1990, 270, 46, 'boulder'); ob(2170, 380, 42, 'boulder'); ob(2150, 215, 30, 'boulder'); ob(2000, 420, 26, 'boulder');
  // Mushroom hollow
  ob(1975, 1195, 32, 'giantMushroom'); ob(2135, 1300, 36, 'giantMushroom'); ob(2045, 1395, 26, 'giantMushroom'); ob(1930, 1330, 22, 'giantMushroom');
  // Dead trees in the bog
  ob(380, 1170, 22, 'deadTree'); ob(690, 1300, 22, 'deadTree'); ob(560, 1110, 18, 'deadTree');
  // Pond rocks
  ob(1430, 120, 30, 'rock'); ob(1700, 150, 26, 'rock');

  const THORN_POINTS = [[900, 420], [1520, 820], [760, 1100], [1620, 1250], [1960, 540], [300, 1060]];
  const MONSTER_POINTS = [
    ['slime', 470, 1170], ['slime', 610, 1310], ['slime', 300, 1180], ['slime', 1080, 1240], ['slime', 1330, 1250],
    ['imp', 520, 300], ['imp', 660, 450], ['imp', 1000, 430], ['imp', 1400, 430],
    ['golem', 2060, 360], ['golem', 2010, 1240], ['golem', 2120, 1210],
    ['slime', 1450, 560], ['imp', 2120, 980], ['golem', 820, 880],
  ];
  const POIS = [
    ...THORN_POINTS.map(([x, y]) => ({ x, y, r: 50 })),
    ...MONSTER_POINTS.map(([, x, y]) => ({ x, y, r: 50 })),
    ...SPAWNS.map(([x, y]) => ({ x, y, r: 150 })),
    ...PORTALS.map((p) => ({ x: p.x, y: p.y, r: 120 })),
    ...CHESTS.map((c) => ({ x: c.x, y: c.y, r: 70 })),
    ...CAULDRONS.map((c) => ({ x: c.x, y: c.y, r: 110 })),
    { x: CX, y: CY, r: ARENA_R + 110 },
    { x: BOG.x, y: BOG.y, r: 210 },
    ...RUINS.map((r) => ({ x: r.x, y: r.y, r: r.r })),
    ...HIDDEN_GLADES.map((g) => ({ x: g.x, y: g.y, r: g.r })),
    ...HIDDEN_GLADES.map((g) => ({ x: g.entrance[0], y: g.entrance[1], r: 60 })),
    { x: 560, y: 430, r: 160 },
    { x: 2040, y: 1280, r: 170 },
  ];
  function nearPath(x, y, pad) {
    for (const p of PATHS) {
      for (let i = 0; i < p.length - 1; i++) {
        if (segDist(x, y, p[i][0], p[i][1], p[i + 1][0], p[i + 1][1]) < pad) return true;
      }
    }
    return false;
  }
  function blockedForProp(x, y, r) {
    if (inWater(x, y, r + 30) || inPond(x, y, 60)) return true;
    for (const p of POIS) if (Math.hypot(x - p.x, y - p.y) < p.r + r) return true;
    for (const o of OBSTACLES) if (Math.hypot(x - o.x, y - o.y) < o.r + r + 26) return true;
    if (nearPath(x, y, r + 46)) return true;
    for (const b of BRIDGES) if (Math.hypot(x - b.x, y - b.y) < 160) return true;
    return false;
  }

  const rand = mulberry(20261214);
  // Border forest: dense band of trees (with gaps for the hidden glades).
  const BORDER_TREES = [];
  function borderOk(x, y) {
    for (const g of HIDDEN_GLADES) {
      if (Math.hypot(x - g.x, y - g.y) < g.r - 10) return false;
      if (segDist(x, y, g.x, g.y, g.entrance[0], g.entrance[1]) < 46) return false;
    }
    if (inWater(x, y, 50) || inPond(x, y, 70)) return false;
    if (Math.abs(x - WATERFALL.x) < 120 && y < 140) return false;
    for (const p of PORTALS) if (Math.hypot(x - p.x, y - p.y) < 110) return false;
    for (const [sx, sy] of SPAWNS) if (Math.hypot(x - sx, y - sy) < 90) return false;
    for (const c of CHESTS) if (!c.hidden && Math.hypot(x - c.x, y - c.y) < 70) return false;
    return true;
  }
  for (let x = 30; x < W; x += 58) {
    for (const yy of [34, 86]) {
      const y = yy + rand() * 22, xx = x + rand() * 30;
      if (borderOk(xx, y)) BORDER_TREES.push([xx, y, 0.9 + rand() * 0.35]);
      const y2 = H - yy + 10 - rand() * 22;
      if (borderOk(xx, y2)) BORDER_TREES.push([xx, y2, 0.9 + rand() * 0.35]);
    }
  }
  for (let y = 150; y < H - 120; y += 58) {
    for (const xx of [34, 86]) {
      const x = xx + rand() * 22, yy = y + rand() * 30;
      if (borderOk(x, yy)) BORDER_TREES.push([x, yy, 0.9 + rand() * 0.35]);
      const x2 = W - xx - rand() * 22;
      if (borderOk(x2, yy)) BORDER_TREES.push([x2, yy, 0.9 + rand() * 0.35]);
    }
  }
  // Interior groves.
  const TREES = [];
  let tries = 0;
  while (TREES.length < 70 && tries++ < 6000) {
    const x = 170 + rand() * (W - 340), y = 190 + rand() * (H - 360);
    const s = 0.85 + rand() * 0.45;
    if (blockedForProp(x, y, 34 * s)) continue;
    if (TREES.some(([tx, ty]) => Math.hypot(tx - x, ty - y) < 70)) continue;
    TREES.push([x, y, s, Math.floor(rand() * 3)]);
  }
  // Thin the groves and the scatter by 15% so the forest breathes and wizards stop snagging on trunks.
  // A separate generator picks what goes, so everything else on the map keeps its place.
  function thinOut(list, share, seed) {
    const r = mulberry(seed), drop = new Set();
    const n = Math.round(list.length * share);
    while (drop.size < n) drop.add(Math.floor(r() * list.length));
    return list.filter((_, i) => !drop.has(i));
  }
  TREES.splice(0, TREES.length, ...thinOut(TREES, 0.15, 4242));
  for (const [x, y, s] of TREES) ob(x, y, 20 * s, 'tree');

  // Bushes (conceal, walkable).
  const BUSHES = [];
  tries = 0;
  while (BUSHES.length < 22 && tries++ < 4000) {
    const x = 180 + rand() * (W - 360), y = 200 + rand() * (H - 380);
    if (inWater(x, y, 60)) continue;
    if (Math.hypot(x - CX, y - CY) < ARENA_R + 60) continue;
    if (OBSTACLES.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + 55)) continue;
    if (BUSHES.some((b) => Math.hypot(b.x - x, b.y - y) < 160)) continue;
    if (SPAWNS.some(([sx, sy]) => Math.hypot(sx - x, sy - y) < 120)) continue;
    if (CHESTS.some((c) => Math.hypot(c.x - x, c.y - y) < 60)) continue;
    BUSHES.push({ x, y, r: 40 + rand() * 10 });
  }

  // Decorative scatter (no collision): mushrooms, crystals, flowers, rocks, grass tufts.
  const DECOR = [];
  tries = 0;
  while (DECOR.length < 420 && tries++ < 12000) {
    const x = 120 + rand() * (W - 240), y = 140 + rand() * (H - 260);
    if (inWater(x, y, 14)) continue;
    if (Math.hypot(x - CX, y - CY) < ARENA_R - 10) continue;
    if (OBSTACLES.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + 10)) continue;
    const roll = rand();
    let kind = 'grass';
    if (roll < 0.12) kind = 'mushroom';
    else if (roll < 0.2) kind = 'crystal';
    else if (roll < 0.42) kind = 'flower';
    else if (roll < 0.52) kind = 'pebble';
    else if (roll < 0.58) kind = 'fern';
    DECOR.push({ x, y, kind, s: 0.6 + rand() * 0.6, hue: Math.floor(rand() * 4), seed: rand() });
  }
  DECOR.splice(0, DECOR.length, ...thinOut(DECOR, 0.15, 5151));

  // Crystal clusters + barrels (destructible, drop reagents).
  const DESTRUCTIBLES = [];
  tries = 0;
  const destructibleAnchors = [
    [560, 430], [1200, 330], [2080, 320], [420, 830], [2075, 830], [1200, 1330],
    [2050, 1260], [520, 1240], [900, 1050], [1480, 600], [760, 700], [1500, 1250],
  ];
  for (const [ax, ay] of destructibleAnchors) {
    let made = 0;
    for (let k = 0; k < 40 && made < 2; k++) {
      const a = rand() * Math.PI * 2, d = 70 + rand() * 120;
      const x = ax + Math.cos(a) * d, y = ay + Math.sin(a) * d;
      if (x < 140 || y < 150 || x > W - 140 || y > H - 150) continue;
      if (inWater(x, y, 30)) continue;
      if (OBSTACLES.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + 34)) continue;
      if (DESTRUCTIBLES.some((o) => Math.hypot(o.x - x, o.y - y) < 60)) continue;
      if (CHESTS.some((c) => Math.hypot(c.x - x, c.y - y) < 50)) continue;
      DESTRUCTIBLES.push({ id: DESTRUCTIBLES.length, x, y, r: 18, kind: rand() < 0.5 ? 'barrel' : 'crystalCluster' });
      made++;
    }
  }

  // Reagent herb spawn points (glowing herbs, auto-pickup).
  const HERBS = [];
  tries = 0;
  while (HERBS.length < 64 && tries++ < 8000) {
    const x = 150 + rand() * (W - 300), y = 170 + rand() * (H - 320);
    if (inWater(x, y, 20)) continue;
    if (OBSTACLES.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + 20)) continue;
    if (HERBS.some(([hx, hy]) => Math.hypot(hx - x, hy - y) < 90)) continue;
    HERBS.push([x, y]);
  }

  const THORNS = THORN_POINTS.map(([x, y], id) => ({ id, x, y }))
    .filter((t) => !OBSTACLES.some((o) => Math.hypot(o.x - t.x, o.y - t.y) < o.r + 24));

  const MONSTER_SPAWNS = MONSTER_POINTS.filter(([, x, y]) => !OBSTACLES.some((o) => Math.hypot(o.x - x, o.y - y) < o.r + 22) && !inWater(x, y, 20));

  const ELITE_SPAWNS = [
    { chainId: 5, kind: 'eliteGolem', name: 'Thornback Colossus', x: 1200, y: 470 },
    { chainId: 6, kind: 'eliteImp', name: 'Hexwing Matriarch', x: 1200, y: 1200 },
  ];
  const BOSS_SPAWN = { chainId: 4, kind: 'boss', name: 'The Hollow Warden', x: CX, y: CY };

  // ------------------------------------------------------------- collision --
  function clampWorld(p) {
    p.x = Math.max(MARGIN, Math.min(W - MARGIN, p.x));
    p.y = Math.max(MARGIN + 10, Math.min(H - MARGIN, p.y));
  }
  function blockedByTreesBorder(x, y, r) {
    for (const t of BORDER_TREES) {
      if (Math.hypot(x - t[0], y - t[1]) < 18 * t[2] + r) return t;
    }
    return null;
  }
  // Spatial hash for obstacles (static). It is filled by buildGrid() at the very end of this module, after the
  // last tree thinning, so a tree that was taken off the map never stays behind as an invisible wall.
  const CELL = 120;
  const grid = new Map();
  function gkey(cx, cy) { return cx * 1000 + cy; }
  function buildGrid() {
    grid.clear();
    const solids = OBSTACLES.concat(BORDER_TREES.map(([x, y, s]) => ({ x, y, r: 18 * s, kind: 'borderTree' })));
    for (const o of solids) {
      const x0 = Math.floor((o.x - o.r) / CELL), x1 = Math.floor((o.x + o.r) / CELL);
      const y0 = Math.floor((o.y - o.r) / CELL), y1 = Math.floor((o.y + o.r) / CELL);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const k = gkey(cx, cy);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(o);
      }
    }
  }
  function solidsNear(x, y, r) {
    const out = new Set();
    const x0 = Math.floor((x - r) / CELL), x1 = Math.floor((x + r) / CELL);
    const y0 = Math.floor((y - r) / CELL), y1 = Math.floor((y + r) / CELL);
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const l = grid.get(gkey(cx, cy));
      if (l) for (const o of l) out.add(o);
    }
    return out;
  }
  function pointBlocked(x, y, r = 0) {
    for (const o of solidsNear(x, y, r + 50)) if (Math.hypot(x - o.x, y - o.y) < o.r + r) return o;
    return null;
  }
  const clampX = (x) => Math.max(MARGIN, Math.min(W - MARGIN, x));
  const clampY = (y) => Math.max(MARGIN + 10, Math.min(H - MARGIN, y));
  /** Does a circle of radius r at (x, y) overlap any solid in `near` (by more than a hair)? */
  function overlapsAny(near, x, y, r) {
    for (const o of near) if (Math.hypot(x - o.x, y - o.y) < o.r + r - 0.5) return true;
    return false;
  }
  /** Moves an entity {x,y} by (dx,dy) with circle radius r, sliding along obstacles and water. Each small step is
   *  clamped to the world first, then pushed out of the solids a few times (one pass could shove it from one
   *  trunk into the next). If it still overlaps a solid after that, the step is refused, so a body never squeezes
   *  through a gap narrower than itself or ends up wedged inside the border trees. */
  function moveEntity(e, dx, dy, r = 16, canSwim = false) {
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 12));
    const sx = dx / steps, sy = dy / steps;
    for (let i = 0; i < steps; i++) {
      let nx = e.x + sx, ny = e.y + sy;
      if (!canSwim && inWater(nx, ny, r * 0.4)) {
        if (!inWater(e.x + sx, e.y, r * 0.4)) { ny = e.y; }
        else if (!inWater(e.x, e.y + sy, r * 0.4)) { nx = e.x; }
        else continue;
      }
      nx = clampX(nx); ny = clampY(ny);
      const near = solidsNear(nx, ny, r + 60);
      for (let pass = 0; pass < 3; pass++) {
        let pushed = false;
        for (const o of near) {
          const d = Math.hypot(nx - o.x, ny - o.y), rr = o.r + r;
          if (d < rr) {
            pushed = true;
            if (d < 0.01) { nx = o.x + rr; }
            else { nx = o.x + ((nx - o.x) * rr) / d; ny = o.y + ((ny - o.y) * rr) / d; }
          }
        }
        if (!pushed) break;
      }
      nx = clampX(nx); ny = clampY(ny);
      // still inside something: keep the old spot for this step (unless the old spot was already inside a solid,
      // e.g. after a spawn or a knockback, where any step out is better than none)
      if (overlapsAny(near, nx, ny, r) && !overlapsAny(near, e.x, e.y, r)) continue;
      if (!canSwim && inWater(nx, ny, r * 0.4)) continue;
      e.x = nx; e.y = ny;
    }
  }
  function inBush(x, y) {
    for (const b of BUSHES) if (Math.hypot(x - b.x, y - b.y) < b.r - 6) return b;
    return null;
  }
  function inGlade(x, y) {
    for (const g of HIDDEN_GLADES) if (Math.hypot(x - g.x, y - g.y) < g.r) return g;
    return null;
  }
  function inBog(x, y) {
    const dx = (x - BOG.x) / BOG.rx, dy = (y - BOG.y) / BOG.ry;
    return dx * dx + dy * dy < 1;
  }
  /** Segment vs solid obstacles: used for line of sight / projectile blocking. */
  function segmentBlocked(ax, ay, bx, by, pad = 0) {
    const minx = Math.min(ax, bx), maxx = Math.max(ax, bx), miny = Math.min(ay, by), maxy = Math.max(ay, by);
    const cands = solidsNear((minx + maxx) / 2, (miny + maxy) / 2, Math.hypot(maxx - minx, maxy - miny) / 2 + 60);
    for (const o of cands) {
      if (o.kind === 'borderTree') continue;
      if (segDist(o.x, o.y, ax, ay, bx, by) < o.r * 0.8 + pad) return o;
    }
    return null;
  }

  // ---------------------------------------------------------------- outer forest --
  // Decoration only (no collision, AI or networking): a deep band of forest around the playable map so the
  // camera never shows empty space. Separate RNG so the playable world stays identical.
  const OUTER = 320; // decorative margin in world units (the camera is clamped inside it)
  const orand = mulberry(77031);
  const RIVER_OUT = RIVER.concat([[1660, H + OUTER + 60]]); // the river keeps flowing off the south edge
  const CLIFF = { x: WATERFALL.x, w: 360 };                  // rock face the waterfall pours from (north edge)
  const STREAM = [[WATERFALL.x + 70, -OUTER - 30], [WATERFALL.x + 40, -230], [WATERFALL.x - 20, -130], [WATERFALL.x, -40], [WATERFALL.x, 6]];
  const nearStream = (x, y, d) => { for (let i = 0; i < STREAM.length - 1; i++) if (segDist(x, y, STREAM[i][0], STREAM[i][1], STREAM[i + 1][0], STREAM[i + 1][1]) < d) return true; return false; };
  const OUTER_TREES = [], OUTER_DECOR = [];
  const outerFree = (x, y) => {
    if (x > 0 && x < W && y > 0 && y < H) return false;
    if (y > H - 20 && Math.abs(x - riverXAt(Math.min(y, H)) ) < 120 && y < H + OUTER + 80) {
      // keep the river corridor open, it bends toward its last point
      const t = Math.min(1, (y - H) / (OUTER + 60)); const rx = riverXAt(H) + (1660 - riverXAt(H)) * t;
      if (Math.abs(x - rx) < 110) return false;
    }
    if (y < 40 && y > -80 && Math.abs(x - CLIFF.x) < CLIFF.w / 2 + 20) return false; // the rock lip
    if (nearStream(x, y, 62)) return false;
    return true;
  };
  // rows of trees from the map edge outward: closest rows lighter, outer rows darker and bigger
  for (let ring = 0; ring < 5; ring++) {
    const d = 24 + ring * 62, step = 52 + ring * 6;
    const pal = ring < 2 ? 1 : 0; // 1 = regular grove tree, 0 = dark border pine
    const place = (x, y) => { if (outerFree(x, y)) OUTER_TREES.push([x, y, 0.95 + ring * 0.08 + orand() * 0.35, pal, Math.floor(orand() * 4)]); };
    for (let x = -OUTER; x < W + OUTER; x += step) {
      place(x + orand() * 30, -d - orand() * 24);        // north
      place(x + orand() * 30, H + d + 40 + orand() * 24); // south (trees stand on their base)
    }
    for (let y = -OUTER; y < H + OUTER; y += step) {
      place(-d - orand() * 24, y + orand() * 30);         // west
      place(W + d + orand() * 24, y + orand() * 30);      // east
    }
  }
  // undergrowth along the edge and the riverbanks outside the map
  for (let i = 0; i < 900; i++) {
    const side = orand() * 4 | 0, along = orand(), depth = orand() * OUTER;
    let x, y;
    if (side === 0) { x = -OUTER + along * (W + 2 * OUTER); y = -depth; }
    else if (side === 1) { x = -OUTER + along * (W + 2 * OUTER); y = H + depth; }
    else if (side === 2) { x = -depth; y = -OUTER + along * (H + 2 * OUTER); }
    else { x = W + depth; y = -OUTER + along * (H + 2 * OUTER); }
    if (!outerFree(x, y) && !(y > H && Math.abs(x - 1680) < 150)) continue;
    if (nearStream(x, y, 34)) continue;
    if (y > H && Math.abs(x - (riverXAt(H) + (1660 - riverXAt(H)) * Math.min(1, (y - H) / (OUTER + 60)))) < 52) continue;
    const roll = orand();
    const kind = roll < 0.34 ? 'fern' : roll < 0.62 ? 'grass' : roll < 0.74 ? 'mushroom' : roll < 0.86 ? 'pebble' : 'flower';
    OUTER_DECOR.push({ x, y, kind, s: 0.8 + orand() * 0.8, hue: Math.floor(orand() * 4), seed: orand() });
  }

  // The Alchemist's Camp: the warm-up clearing around the southern cauldron, chest and portal.
  // Practice only: no death, no PvP, free respawning herbs and chest, simulated secrets.
  const CAMP = {
    x: 1170, y: 1340, r: 330, spawn: [1170, 1150], cauldron: 2, portal: 2, chest: 5,
    dummies: [[1330, 1200], [1400, 1290]], golem: [1300, 1460], slime: [960, 1440],
    herbs: [[1260, 1260], [1100, 1310], [1290, 1330], [1060, 1390], [1150, 1420]],
  };
  // Two more rounds of 10% fewer trees, and 10% less ground scatter, on top of the 15% above, so the grove is easier to read. Done last, with
  // its own generator: chests, bushes, herbs, spawns and landmarks keep exactly the places they had.
  {
    const keep = new Set(thinOut(thinOut(TREES, 0.10, 7373), 0.10, 7575)); // twice: two rounds of 10% fewer trees
    const gone = TREES.filter((t) => !keep.has(t));
    for (const [x, y] of gone) { const i = OBSTACLES.findIndex((o) => o.kind === 'tree' && o.x === x && o.y === y); if (i >= 0) OBSTACLES.splice(i, 1); }
    TREES.splice(0, TREES.length, ...TREES.filter((t) => keep.has(t)));
    DECOR.splice(0, DECOR.length, ...thinOut(DECOR, 0.10, 7474));
  }
  buildGrid(); // the solids are final now: nothing above reads the grid
  return {
    CAMP,
    OUTER, OUTER_TREES, OUTER_DECOR, RIVER_OUT, CLIFF, STREAM,
    RIVER_PATH, RIVER_OUT_PATH: splinePath(RIVER_OUT, 12), STREAM_PATH: splinePath(STREAM, 10), riverHalfAt, splinePath,
    W, H, CX, CY, MARGIN, ARENA_R,
    RIVER, RIVER_HALF, POND, WATERFALL, BRIDGES, SPAWNS, PORTALS, CAULDRONS, CHESTS,
    HIDDEN_GLADES, BOG, RUINS, ZONES, PATHS, OBSTACLES, BORDER_TREES, TREES, BUSHES,
    DECOR, DESTRUCTIBLES, HERBS, THORNS, MONSTER_SPAWNS, ELITE_SPAWNS, BOSS_SPAWN,
    mulberry, segDist, riverDist, riverXAt, riverSide, onBridge, inPond, inWater,
    moveEntity, pointBlocked, inBush, inGlade, inBog, segmentBlocked, clampWorld, blockedByTreesBorder,
  };
});
