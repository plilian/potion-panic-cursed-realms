/*
 * Potion Panic: Cursed Realms: original procedural 2.5D artwork & renderer.
 * Painted sprites (web/assets/art, see docs/ASSETS.md) plus procedural Canvas 2D drawing and effects.
 * Static terrain and props are pre-rendered once into offscreen canvases (sprite cache),
 * characters, monsters and spell effects are drawn procedurally each frame.
 */
(function () {
  'use strict';
  const A = window.Arena;
  const World = window.World;
  const { W, H, CX, CY, ARENA_R } = World;
  const TAU = Math.PI * 2;
  const HEROES = A.HEROES;

  // ------------------------------------------------------------ primitives --
  function mk(w, h) { const c = document.createElement('canvas'); c.width = Math.ceil(w); c.height = Math.ceil(h); return c; }
  function ell(c, x, y, rx, ry, fill) { c.beginPath(); c.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), 0, 0, TAU); c.fillStyle = fill; c.fill(); }
  function poly(c, pts, fill, stroke, w = 1) {
    c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.closePath();
    if (fill) { c.fillStyle = fill; c.fill(); }
    if (stroke) { c.strokeStyle = stroke; c.lineWidth = w; c.lineJoin = 'round'; c.stroke(); }
  }
  function line(c, pts, color, w = 1) {
    c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
    c.strokeStyle = color; c.lineWidth = w; c.lineCap = 'round'; c.lineJoin = 'round'; c.stroke();
  }
  // Glows are drawn from cached radial sprites (one per RGB colour) instead of building a gradient
  // per call: far cheaper on integrated GPUs. Alpha from rgba() strings becomes globalAlpha.
  const GLOW = new Map();
  const RGBA = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/;
  function glowSprite(key, rgb) {
    let sp = GLOW.get(key);
    if (!sp) {
      sp = mk(64, 64);
      const g2 = sp.getContext('2d');
      const gr = g2.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, `rgba(${rgb},1)`); gr.addColorStop(0.45, `rgba(${rgb},0.45)`); gr.addColorStop(1, `rgba(${rgb},0)`);
      g2.fillStyle = gr; g2.fillRect(0, 0, 64, 64);
      if (GLOW.size > 160) GLOW.clear();
      GLOW.set(key, sp);
    }
    return sp;
  }
  const COLS = new Map(); // colour string -> [rgb, alpha], so each string is parsed once
  function parseCol(col) {
    let v = COLS.get(col);
    if (v) return v;
    const m = RGBA.exec(col);
    if (m) v = [`${m[1]},${m[2]},${m[3]}`, m[4] != null ? Number(m[4]) : 1];
    else if (col[0] === '#') { const n = parseInt(col.slice(1, 7), 16); v = [`${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`, 1]; }
    else v = null;
    if (COLS.size > 600) COLS.clear();
    COLS.set(col, v);
    return v;
  }
  function glow(c, x, y, r, col, alpha = 1) {
    const v = parseCol(col);
    if (v) glowRGB(c, x, y, r, v[0], v[1] * alpha);
  }
  /** glow() without colour strings: rgb is "r,g,b", a is the alpha. */
  function glowRGB(c, x, y, r, rgb, a) {
    if (!(a > 0.01) || r < 1) return; // (NaN skips too, as an unparsable rgba() string did)
    const prev = c.globalAlpha;
    c.globalAlpha = prev * Math.min(1, a);
    c.drawImage(glowSprite(rgb, rgb), x - r, y - r, r * 2, r * 2);
    c.globalAlpha = prev;
  }
  function hexA(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  // "#rrggbb" -> "r,g,b" (cached), so glows with a changing alpha go straight to glowRGB: the same result as
  // glow(c, ..., hexA(hex, a)) without building and parsing a new colour string every frame
  const HEXRGB = new Map();
  function hexRGB(hex) {
    let v = HEXRGB.get(hex);
    if (v == null) { const n = parseInt(hex.slice(1), 16); v = `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`; HEXRGB.set(hex, v); }
    return v;
  }
  function mix(h1, h2, k) {
    const a = parseInt(h1.slice(1), 16), b = parseInt(h2.slice(1), 16);
    const r = Math.round(((a >> 16) & 255) * (1 - k) + ((b >> 16) & 255) * k);
    const g = Math.round(((a >> 8) & 255) * (1 - k) + ((b >> 8) & 255) * k);
    const bl = Math.round((a & 255) * (1 - k) + (b & 255) * k);
    return '#' + ((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1);
  }
  const rng = World.mulberry(777);

  const FX_COLORS = {
    ember: '#ff8a4c', frost: '#8eeaff', bramble: '#b4f06e', vesper: '#c9a2ff', sol: '#ffe08a',
    imp: '#ff6fa8', hexwing: '#ff5ad1', warden: '#7dfcd8', hex: '#d38bff', meteor: '#ff7a3a',
    burn: '#ff8a4c', poison: '#a7e05f', thorn: '#c3e07a', rock: '#c8b89a', curse: '#a070ff', none: '#ffffff',
    slime: '#9be38a', golem: '#d0c29a', eliteGolem: '#e0c080', eliteImp: '#ff5ad1', boss: '#7dfcd8',
  };

  // ---------------------------------------------------------- sprite cache --
  const S = {}; // name -> {c, ox, oy}
  function sprite(name, w, h, ox, oy, draw) {
    const c = mk(w * 2, h * 2);
    const x = c.getContext('2d');
    x.scale(2, 2); x.translate(ox, oy);
    draw(x);
    S[name] = { c, w, h, ox, oy };
  }
  // the world transform of the current frame, so swaying sprites can be drawn with one setTransform
  // instead of save/translate/rotate/restore
  const BASE = { z: 1, ox: 0, oy: 0 };
  function blitSway(c, name, x, y, s, alpha, rot) {
    const sp = S[name]; if (!sp) return;
    if (!rot) return blit(c, name, x, y, s, alpha);
    const z = BASE.z, co = Math.cos(rot) * z, si = Math.sin(rot) * z;
    if (alpha !== 1) c.globalAlpha = alpha;
    c.setTransform(co, si, -si, co, BASE.ox + x * z, BASE.oy + y * z);
    c.drawImage(sp.c, -sp.ox * s, -sp.oy * s, sp.w * s, sp.h * s);
    c.setTransform(z, 0, 0, z, BASE.ox, BASE.oy);
    if (alpha !== 1) c.globalAlpha = 1;
  }
  function blit(c, name, x, y, s = 1, alpha = 1, rot = 0) {
    const sp = S[name]; if (!sp) return;
    if (alpha !== 1) c.globalAlpha = alpha;
    if (rot) {
      c.save(); c.translate(x, y); c.rotate(rot);
      c.drawImage(sp.c, -sp.ox * s, -sp.oy * s, sp.w * s, sp.h * s);
      c.restore();
    } else c.drawImage(sp.c, x - sp.ox * s, y - sp.oy * s, sp.w * s, sp.h * s);
    if (alpha !== 1) c.globalAlpha = 1;
  }

  // ------------------------------------------------------- painted artwork --
  // Painted sprites (web/assets/art, sliced by tools/slice-art.py) replace the procedural
  // sprites once loaded. Each is baked once into a pre-scaled canvas with a soft contact shadow,
  // so per-frame cost is one drawImage. Anything missing keeps its procedural fallback.
  const ART = { img: {}, baked: {}, ready: false, base: 'assets/art/' };
  const BAKE_RES = 2.5; // canvas pixels per world unit (camera zoom includes devicePixelRatio)
  (function loadArt() {
    const man = window.ART_MANIFEST;
    if (!man || typeof Image === 'undefined') return;
    const keys = Object.keys(man).filter((k) => !/^(icon|card|ban|ui)-/.test(k) && k !== 'keyart' && k !== 'logo'); // those are used by the HTML UI
    const tag = typeof document !== 'undefined' && document.querySelector('script[src$="assets/art/manifest.js"]');
    if (tag) ART.base = tag.src.replace(/manifest\.js$/, '');
    let left = keys.length;
    const done = () => { if (--left === 0) { ART.ready = true; applyArt(); ART.groundDirty = true; } };
    for (const k of keys) {
      const im = new Image();
      im.onload = () => { ART.img[k] = im; done(); };
      im.onerror = done;
      im.src = man[k].src || ART.base + man[k].file;
    }
  })();
  // Bake image `key` at world height `hw` (anchor: fraction of the height where the ground point is).
  function bake(key, hw, o = {}) {
    const im = ART.img[key]; if (!im) return null;
    const ww = (hw * im.width) / im.height;
    const res = Math.min(BAKE_RES, im.height / hw);
    const padX = ww * 0.25, padY = hw * 0.12;
    const anc = o.anchor != null ? o.anchor : 0.92;
    const cw = ww + padX * 2, ch = hw * Math.max(1, anc) + padY;
    const cv = mk(cw * res, ch * res), x = cv.getContext('2d');
    x.scale(res, res);
    const gx = padX + ww / 2, gy = hw * anc;
    if (o.shadow !== false) {
      const sw = ww * (o.shadowW || 0.42), sh = Math.max(4, sw * 0.32);
      x.save(); x.translate(gx + (o.shadowX || 0) * ww, gy); x.scale(1, sh / sw);
      const g = x.createRadialGradient(0, 0, 0, 0, 0, sw);
      g.addColorStop(0, 'rgba(4,14,16,0.55)'); g.addColorStop(0.6, 'rgba(4,14,16,0.32)'); g.addColorStop(1, 'rgba(4,14,16,0)');
      x.fillStyle = g; x.beginPath(); x.arc(0, 0, sw, 0, TAU); x.fill(); x.restore();
    }
    if (o.filter) x.filter = o.filter;
    x.imageSmoothingQuality = 'high';
    if (o.flip) { x.save(); x.translate(padX * 2 + ww, 0); x.scale(-1, 1); x.drawImage(im, padX, 0, ww, hw); x.restore(); }
    else x.drawImage(im, padX, 0, ww, hw);
    x.filter = 'none';
    return { c: cv, w: cw, h: ch, ox: gx, oy: gy, hw, ww };
  }
  // white silhouette of a baked sprite (hit flash / windup tint)
  function silhouette(sp, col) {
    const cv = mk(sp.c.width, sp.c.height), x = cv.getContext('2d');
    x.drawImage(sp.c, 0, 0);
    x.globalCompositeOperation = 'source-in';
    x.fillStyle = col; x.fillRect(0, 0, cv.width, cv.height);
    return cv;
  }
  const PROP_ART = {
    // procedural sprite name -> [art key, world height, options]
    borderTree: ['pine', 152, { filter: 'brightness(0.72) saturate(0.85)' }],
    bush: ['berryBush', 84, { shadowW: 0.5 }],
    rock: ['rockSmall', 44], boulder: ['boulder', 78, { shadowW: 0.5 }],
    crystalBig: ['crystalBlue', 104], pillar: ['pillar', 134], column: ['pillar', 124, { flip: true }],
    brokenColumn: ['columnBroken', 60, { shadowW: 0.5 }], shrine: ['shrine', 100, { shadowW: 0.5 }],
    standingStone: ['runestone', 96], cauldron: ['cauldron', 100], giantMushroom: ['glowMushroom', 124],
    deadTree: ['deadTree', 140, { shadowW: 0.34 }], barrel: ['barrel', 50], crystalCluster: ['crystalViolet', 50],
    chest: ['chest', 54], chestOpen: ['chestOpen', 62], fern: ['ferns', 30, { shadow: false }], herb: ['herb', 36, { shadow: false }],
    portalBase: ['portal', 128, { anchor: 0.62, shadowW: 0.55 }],
    portalClosed: ['portal', 128, { anchor: 0.62, shadowW: 0.55, filter: 'grayscale(0.85) brightness(0.62)' }],
    moonwell: ['moonwell', 92, { shadowW: 0.5 }],
    wall: ['lm-wallCorner', 84, { shadowW: 0.5 }],
  };
  const TREE_FILTERS = ['none', 'brightness(1.06) saturate(1.12)', 'hue-rotate(16deg) brightness(0.9)', 'hue-rotate(-14deg) saturate(1.15) brightness(0.95)'];
  const MON_VIEWS = ['front', 'back', 'sideL', 'sideR'];
  const MONSTER_ART = { slime: 52, imp: 56, golem: 78, eliteGolem: 124, eliteImp: 136, boss: 250, bossBroken: 250 };
  function applyArt() {
    if (!ART.ready) return;
    if (!ART.actors) { ART.actors = true; bakeActors(); }
    if (!S.rock || ART.props) return;
    ART.props = true;
    for (const [name, [key, hw, o]] of Object.entries(PROP_ART)) { const b = bake(key, hw, o); if (b) S[name] = b; }
    for (let p = 0; p < 4; p++) {
      const pine = bake('pine', 176, { filter: TREE_FILTERS[p], flip: p % 2 === 1 }), oak = bake('oak', 166, { filter: TREE_FILTERS[p], flip: p >= 2, shadowW: 0.38 });
      if (pine) S[`tree${p}_0`] = pine;
      if (oak) S[`tree${p}_1`] = oak;
    }
    const MUSH_F = ['none', 'hue-rotate(150deg)', 'hue-rotate(-60deg) saturate(1.2)', 'hue-rotate(60deg)', 'hue-rotate(200deg)'];
    for (let i = 0; i < 8; i++) {
      if (S['mush' + i]) { const b = bake('mushrooms', 32, { filter: MUSH_F[i % MUSH_F.length], flip: i % 2 === 1, shadow: false }); if (b) S['mush' + i] = b; }
      if (S['crys' + i]) { const b = bake(i % 2 ? 'crystalViolet' : 'crystalBlue', 34, { flip: i % 3 === 0, shadow: false }); if (b) S['crys' + i] = b; }
    }
  }
  const HERO_H = 92; // painted wizard height in world units (was 74: too small to read the animation)
  function bakeActors() {
    bakeAnims();
    if (ART.img.sigilFlame) { ART.sig = {}; for (const [k] of SIGILS) if (ART.img[k]) ART.sig[k] = ART.img[k]; }
    for (const [k, hw] of Object.entries(MONSTER_ART)) {
      for (const flip of [false, true]) {
        const b = bake(k, hw, { flip: flip, shadow: false, anchor: k === 'imp' ? 1.15 : k === 'eliteImp' ? 1.06 : 0.95 });
        if (b) { volume(b, k === 'slime' ? 0.7 : 1); b.white = silhouette(b, '#ffffff'); b.red = silhouette(b, '#ff4a3a'); b.cast = castSprite(b); ART.baked[k + (flip ? 'L' : 'R')] = b; }
      }
    }
    // turnaround views (tools/slice-monsters.py): front, back and both sides, same body size as the old art
    const man = window.ART_MANIFEST || {};
    for (const [k, hw0] of Object.entries(MONSTER_ART)) {
      if (k === 'bossBroken') continue;
      for (const v of MON_VIEWS) {
        const key = `mon-${k}-${v}`, e = man[key];
        if (!e || !ART.img[key]) continue;
        const b = bake(key, hw0 * (e.scale || 1) * (e.rel || 1), { shadow: false, anchor: k === 'imp' ? 1.15 : k === 'eliteImp' ? 1.06 : 0.99 });
        if (!b) continue;
        volume(b, k === 'slime' ? 0.7 : 1); b.white = silhouette(b, '#ffffff'); b.red = silhouette(b, '#ff4a3a'); b.cast = castSprite(b);
        if (k === 'boss') b.ringH = hw0; // the ward ring sits where it did around the old art
        ART.baked[`mv:${k}:${v}`] = b;
      }
    }
    for (let i = 0; i < 5; i++) {
      const key = 'hero-' + HEROES[i].key;
      for (const flip of [false, true]) {
        const b = bake(key, HERO_H, { flip, shadow: false, anchor: 0.97 });
        if (b) { volume(b, 1); b.white = silhouette(b, '#ffffff'); b.cast = castSprite(b); ART.baked[key + (flip ? 'L' : 'R')] = b; }
      }
    }
  }
  // Depth for flat painted actors, baked once per facing. The world has one key light (upper left, the
  // moon), so the shading is applied after flipping and stays consistent whichever way an actor faces:
  // the lit side warms, the far side and the feet fall into shade, and a cool rim catches the far edge.
  function volume(b, k) {
    const cv = b.c, x = cv.getContext('2d'), W = cv.width, H = cv.height, r = W / b.w;
    const L = (b.ox - b.ww / 2) * r, R = (b.ox + b.ww / 2) * r, top = (b.oy - b.hw) * r, foot = b.oy * r;
    x.save();
    x.globalCompositeOperation = 'source-atop';
    let g = x.createLinearGradient(L, 0, R, 0); // form shading across the body
    g.addColorStop(0, `rgba(255,236,196,${0.13 * k})`); g.addColorStop(0.42, 'rgba(255,236,196,0)');
    g.addColorStop(0.62, 'rgba(8,16,34,0)'); g.addColorStop(1, `rgba(8,16,34,${0.36 * k})`);
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    g = x.createLinearGradient(0, top, 0, foot); // light from above, ambient occlusion toward the ground
    g.addColorStop(0, `rgba(255,244,214,${0.1 * k})`); g.addColorStop(0.35, 'rgba(255,244,214,0)');
    g.addColorStop(0.7, 'rgba(6,12,24,0)'); g.addColorStop(1, `rgba(6,12,24,${0.42 * k})`);
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.restore();
    // bevel: a blurred silhouette minus a copy of itself shifted away from the light leaves a soft band
    // along the edges that face the light; the opposite shift leaves the edges turned away. Lighting
    // those two bands rounds the flat painting into a solid, pillowy form.
    const blur = mk(W, H), bx = blur.getContext('2d');
    bx.filter = `blur(${Math.max(1, 2.6 * r).toFixed(1)}px)`; bx.drawImage(cv, 0, 0); bx.filter = 'none';
    const d = 3.2 * r;
    const band = (sx, sy, col) => {
      const t = mk(W, H), tx = t.getContext('2d');
      tx.drawImage(blur, 0, 0);
      tx.globalCompositeOperation = 'destination-out'; tx.drawImage(blur, sx, sy);
      tx.globalCompositeOperation = 'source-in'; tx.fillStyle = col; tx.fillRect(0, 0, W, H);
      return t;
    };
    x.save(); x.globalCompositeOperation = 'source-atop';
    x.globalAlpha = 0.5 * k; x.drawImage(band(d, d * 0.8, 'rgb(255,238,200)'), 0, 0);
    x.globalAlpha = 0.62 * k; x.drawImage(band(-d, -d * 0.8, 'rgb(6,14,34)'), 0, 0);
    x.restore();
    // a thin cool rim on the shadow side keeps the silhouette readable against dark ground
    const rim = mk(W, H), rx = rim.getContext('2d'), e = Math.max(1, 0.9 * r);
    rx.drawImage(cv, 0, 0);
    rx.globalCompositeOperation = 'destination-out'; rx.drawImage(cv, -e, -e * 0.4);
    rx.globalCompositeOperation = 'source-in'; rx.fillStyle = 'rgb(196,232,255)'; rx.fillRect(0, 0, W, H);
    x.save(); x.globalCompositeOperation = 'source-atop'; x.globalAlpha = 0.3 * k; x.drawImage(rim, 0, 0); x.restore();
  }
  // Soft dark silhouette used as the projected ground shadow (drawn sheared away from the key light).
  function castSprite(b) {
    const cv = mk(b.c.width, b.c.height), x = cv.getContext('2d');
    x.filter = `blur(${Math.max(1, Math.round(b.c.width / b.w * 1.6))}px)`;
    x.drawImage(b.c, 0, 0); x.filter = 'none';
    x.globalCompositeOperation = 'source-in'; x.fillStyle = 'rgb(4,12,18)'; x.fillRect(0, 0, cv.width, cv.height);
    return cv;
  }
  // Ground shadow pass, drawn under every actor: a contact shadow plus the silhouette projected onto the
  // ground (sheared toward the lower right, away from the moon). lift: height above the ground.
  function castShadow(c, b, x, y, sx, lift, alpha) {
    if (!b.cast) return;
    const fade = Math.max(0, 1 - lift / 50);
    c.save();
    c.translate(x, y);
    c.save(); c.scale(1, 0.32); glowRGB(c, 0, 0, b.ww * 0.36 * (1 - Math.min(0.4, lift / 60)), '2,8,12', (0.8 * fade + 0.15) * alpha); c.restore();
    c.globalAlpha *= 0.46 * fade * alpha;
    c.transform(sx, 0, -0.55, -0.24, lift * 0.4, lift * 0.15);
    c.drawImage(b.cast, -b.ox, -b.oy, b.w, b.h);
    c.restore();
  }
  // draw a baked sprite anchored at its ground point with scale/rotation around the feet
  function drawBaked(c, b, sx = 1, sy = 1, rot = 0, alpha = 1, over = null, overA = 0) {
    c.save();
    if (rot) c.rotate(rot);
    c.scale(sx, sy);
    if (alpha !== 1) c.globalAlpha *= alpha;
    c.drawImage(b.c, -b.ox, -b.oy, b.w, b.h);
    if (over && overA > 0.01) { c.globalAlpha *= Math.min(1, overA); c.drawImage(over, -b.ox, -b.oy, b.w, b.h); }
    c.restore();
  }

  // Strip-warp animation: the baked sprite is drawn as horizontal strips, each shifted (dx) and widened
  // (sxs) by a function of its height above the feet (h: 0 = feet, 1 = top). That turns one painted
  // frame into cloth sway, a walking shuffle, jelly wobble or wingbeats, at ~12 drawImage calls.
  const STRIPS = 12;
  function drawWarped(c, b, f, sx = 1, sy = 1, rot = 0, over = null, overA = 0) {
    c.save();
    if (rot) c.rotate(rot);
    c.scale(sx, sy);
    const ph = b.c.height / STRIPS, wh = b.h / STRIPS;
    for (let pass = 0; pass < (over && overA > 0.01 ? 2 : 1); pass++) {
      const img = pass ? over : b.c;
      if (pass) c.globalAlpha *= Math.min(1, overA);
      for (let i = 0; i < STRIPS; i++) {
        const y = -b.oy + i * wh;
        const h = Math.max(0, Math.min(1, -(y + wh / 2) / b.hw));
        const o = f(h);
        const ww = b.w * o.s;
        c.drawImage(img, 0, i * ph, b.c.width, ph + 0.5, -b.ox * o.s + o.dx, y, ww, wh + 0.6);
      }
    }
    c.restore();
  }
  const W0 = { dx: 0, s: 1 };

  // ------------------------------------------------------------ mesh rig --
  // Puppet animation for painted sprites: the sprite is split into an NX x NY grid whose vertices are
  // displaced by a rig function disp(xf, h, out) -> out = [dx, dy] (world units), where xf is the
  // horizontal position across the body (-1 back edge .. +1 front edge, in facing direction) and h is the
  // height above the feet (0 feet .. 1 top). Each cell is drawn with the affine transform that maps its
  // source rectangle onto the displaced quad, so limbs bend smoothly without seams or per-frame art.
  const RV = new Float32Array(2 * 11 * 13);
  const OUT = [0, 0];
  const sat = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
  const smooth = (a, b, x) => { const k = sat((x - a) / (b - a)); return k * k * (3 - 2 * k); };
  const band = (h, a, b) => smooth(a - 0.12, a, h) * (1 - smooth(b, b + 0.12, h));
  const DEBUG = { rig: true };
  function drawRig(c, b, disp, NX, NY, sx = 1, sy = 1, rot = 0, over = null, overA = 0, dir = 1) {
    if (!DEBUG.rig) return drawBaked(c, b, sx, sy, rot, 1, over, overA);
    c.save();
    if (rot) c.rotate(rot);
    c.scale(sx, sy);
    const m = c.getTransform();
    // level of detail: a sprite under ~70 px on screen needs fewer cells
    const px = b.hw * Math.hypot(m.c, m.d);
    if (px < 70) { NX = Math.max(2, Math.ceil(NX / 2)); NY = Math.max(3, Math.ceil(NY / 2)); }
    const half = b.ww / 2;
    let k = 0;
    for (let j = 0; j <= NY; j++) {
      const y = -b.oy + (j / NY) * b.h;
      const h = sat(-y / b.hw);
      for (let i = 0; i <= NX; i++) {
        const x = -b.ox + (i / NX) * b.w;
        OUT[0] = 0; OUT[1] = 0;
        disp((x / half) * dir, h, OUT);
        RV[k++] = x + OUT[0] * dir; RV[k++] = y + OUT[1];
      }
    }
    const cw = b.c.width / NX, chh = b.c.height / NY, row = NX + 1;
    const passes = over && overA > 0.01 ? 2 : 1;
    for (let pass = 0; pass < passes; pass++) {
      const img = pass ? over : b.c;
      if (pass) c.globalAlpha *= Math.min(1, overA);
      for (let j = 0; j < NY; j++) {
        for (let i = 0; i < NX; i++) {
          const q = (j * row + i) * 2, r1 = q + row * 2;
          const x00 = RV[q], y00 = RV[q + 1], x10 = RV[q + 2], y10 = RV[q + 3];
          const x01 = RV[r1], y01 = RV[r1 + 1], x11 = RV[r1 + 2], y11 = RV[r1 + 3];
          // parallelogram fit of the quad (average edges), grown 1.2% to close hairline seams
          const ax = ((x10 - x00) + (x11 - x01)) * 0.5 * 1.012, ay = ((y10 - y00) + (y11 - y01)) * 0.5 * 1.012;
          const bx = ((x01 - x00) + (x11 - x10)) * 0.5 * 1.012, by = ((y01 - y00) + (y11 - y10)) * 0.5 * 1.012;
          const ex = (x00 + x10 + x01 + x11) * 0.25 - (ax + bx) * 0.5, ey = (y00 + y10 + y01 + y11) * 0.25 - (ay + by) * 0.5;
          c.setTransform(m.a * ax + m.c * ay, m.b * ax + m.d * ay, m.a * bx + m.c * by, m.b * bx + m.d * by, m.a * ex + m.c * ey + m.e, m.b * ex + m.d * ey + m.f);
          c.drawImage(img, i * cw, j * chh, cw, chh, 0, 0, 1, 1);
        }
      }
    }
    c.restore();
  }

  // Rig for the five wizards. A: animation state for this frame.
  function wizardRig(A) {
    return (xf, h, o) => {
      const side = Math.tanh(xf * 2.4);            // -1 back leg / back of cloak, +1 front
      const legW = h < 0.3 ? 1 - h / 0.3 : 0;      // 1 at the feet
      // stride: legs alternate forward/back, the leg moving forward lifts
      o[0] += side * A.step * 6 * legW;
      o[1] -= Math.max(0, side * A.step) * 6 * legW;
      // cloak trails behind the motion and flutters at the edges
      o[0] -= A.trail * Math.pow(h, 1.3);
      o[0] += Math.sin(A.ph * 5 + h * 6 + xf * 2) * (0.6 + A.mv * 1.4) * Math.abs(xf) * (1 - h * 0.5);
      // staff arm (front side, upper body): idle bob, raises and thrusts on cast
      const armW = sat((xf - 0.12) / 0.4) * band(h, 0.32, 0.92);
      o[1] -= (A.cast * 11 + Math.sin(A.ph * 2.4 + 1) * 1.4 + A.mv * Math.abs(A.step) * 1.5) * armW;
      o[0] += (A.cast * 6 - A.recoil * 3) * armW;
      // back arm swings opposite the front leg
      const backW = sat((-xf - 0.2) / 0.4) * band(h, 0.32, 0.7);
      o[0] -= A.step * 2.5 * backW * A.mv;
      // head: idle tilt, nod while walking, looks up on cast
      const headW = smooth(0.62, 1, h);
      o[0] += (Math.sin(A.ph * 1.7) * 1.8 + A.step * 1.3 * A.mv + A.cast * 2.5) * headW;
      o[1] += (A.mv * Math.abs(A.step) * 1.2 - A.cast * 2) * headW;
      // breathing: torso widens and rises slightly
      const torso = band(h, 0.3, 0.66);
      o[0] += xf * A.breathe * 1.8 * torso;
      o[1] -= A.breathe * 1.2 * smooth(0.3, 1, h);
    };
  }
  // Rigs for monsters: kind-specific limb motion. A: {ph, step, mv, wind, flap, lunge}
  function monsterRig(kind, A) {
    if (kind === 'slime') return (xf, h, o) => {
      o[1] += Math.sin(A.ph * 7 + xf * 1.5) * 3.2 * h - A.wind * 8 * h;   // jelly wave, swells upward
      o[0] += xf * (Math.sin(A.ph * 7) * 2.5 + A.wind * 6) * (1 - h * 0.4);
    };
    if (kind === 'imp' || kind === 'eliteImp') {
      const span = kind === 'imp' ? 13 : 20;
      return (xf, h, o) => {
        const ax = Math.abs(xf);
        const wing = sat((ax - 0.28) / 0.55) * band(h, 0.3, 1.05);       // wing tips flap up and down
        o[1] += A.flap * span * wing * ax;
        o[0] += Math.sign(xf) * Math.abs(A.flap) * 3 * wing;
        const legW = h < 0.3 ? 1 - h / 0.3 : 0;                         // dangling legs and tail sway
        o[0] += Math.sin(A.ph * 4 + xf) * 3 * legW;
        o[1] -= A.wind * 6 * smooth(0.4, 1, h);                         // rears up before the dive
        o[0] += Math.sin(A.ph * 2) * 1.5 * smooth(0.6, 1, h);
      };
    }
    // golems, elite golem, boss
    const big = kind === 'boss' ? 2.2 : kind === 'eliteGolem' ? 1.5 : 1;
    return (xf, h, o) => {
      const side = Math.tanh(xf * 2.2);
      const ax = Math.abs(xf);
      const legW = h < 0.3 ? 1 - h / 0.3 : 0;
      o[0] += side * A.step * 4 * big * legW * A.mv;                    // heavy stride
      o[1] -= Math.max(0, side * A.step) * 5 * big * legW * A.mv;
      const armW = sat((ax - 0.3) / 0.45) * band(h, 0.12, 0.78);       // arms swing, lift on windup, slam on release
      o[1] += (-side * A.step * 4 * A.mv - A.wind * 16 + A.lunge * 10) * big * armW;
      o[0] += Math.sign(xf) * A.wind * 4 * big * armW;
      const headW = smooth(0.7, 1, h);
      o[0] += (Math.sin(A.ph * 1.3) * 2 + A.step * 1.5 * A.mv) * big * headW;
      o[1] -= A.wind * 5 * big * headW;
      o[0] += Math.sin(A.ph * 1.5 + h * 3 + xf) * 1.4 * big * h;     // roots and moss sway
      o[0] += xf * Math.sin(A.ph * 1.6) * 1.2 * big * band(h, 0.3, 0.75);  // breathing chest
    };
  }
  const MESH = { slime: [3, 3], imp: [5, 4], eliteImp: [6, 5], golem: [4, 5], eliteGolem: [5, 6], boss: [6, 8], bossBroken: [6, 8] };


  function treeDraw(x, pal, shape) {
    ell(x, 6, 4, 44, 15, 'rgba(6,20,22,0.45)');
    poly(x, [[-8, 6], [-6, -40], [7, -44], [12, 6]], '#5d4632', '#2a2a22', 1.4);
    line(x, [[2, -2], [3, -34]], '#8d7046', 2.4);
    line(x, [[-8, 4], [-16, 9]], '#5d4632', 4); line(x, [[11, 4], [19, 8]], '#5d4632', 4);
    if (shape === 0) {
      for (let i = 0; i < 3; i++) {
        const yy = -30 - i * 21, ww = 40 - i * 8;
        poly(x, [[-ww, yy + 8], [-ww * 0.5, yy - 14], [0, yy - 40], [ww * 0.5, yy - 14], [ww, yy + 8], [0, yy + 15]], pal[i], '#16302c', 1.2);
        poly(x, [[0, yy - 40], [-ww * 0.5, yy - 14], [-ww, yy + 8], [0, yy + 15]], pal[Math.max(0, i - 1)]);
        line(x, [[2, yy - 36], [ww * 0.5, yy - 8]], 'rgba(220,255,200,0.22)', 2);
      }
    } else {
      const blobs = [[-20, -48, 26], [18, -50, 27], [0, -72, 30], [-6, -40, 24], [14, -30, 20], [-22, -28, 18]];
      for (const [bx, by, r] of blobs) ell(x, bx, by + 4, r, r * 0.9, '#16302c');
      for (const [bx, by, r] of blobs) ell(x, bx, by, r, r * 0.88, pal[0]);
      for (const [bx, by, r] of blobs) ell(x, bx - r * 0.18, by - r * 0.22, r * 0.72, r * 0.6, pal[1]);
      for (const [bx, by, r] of blobs) ell(x, bx - r * 0.32, by - r * 0.38, r * 0.32, r * 0.24, pal[2]);
    }
  }

  function buildSprites() {
    const PALS = [
      ['#1f5146', '#357a62', '#62a37d'],
      ['#2c5a4f', '#4e8667', '#86b57a'],
      ['#2f4660', '#4c6a8c', '#8aa3c4'],
      ['#3d3f63', '#5d5a8f', '#9a8fd0'],
    ];
    for (let p = 0; p < 4; p++) for (let sh = 0; sh < 2; sh++) sprite(`tree${p}_${sh}`, 110, 170, 55, 150, (x) => treeDraw(x, PALS[p], sh));
    sprite('borderTree', 90, 150, 45, 135, (x) => treeDraw(x, ['#163a35', '#24564a', '#3f7860'], 0));
    sprite('bush', 120, 80, 60, 56, (x) => {
      ell(x, 0, 10, 50, 14, 'rgba(6,20,22,0.4)');
      const b = [[-30, -4, 22], [0, -14, 28], [28, -2, 22], [-12, 4, 20], [16, 6, 20]];
      for (const [bx, by, r] of b) ell(x, bx, by + 3, r, r * 0.85, '#173a30');
      for (const [bx, by, r] of b) ell(x, bx, by, r, r * 0.82, '#2c6b4a');
      for (const [bx, by, r] of b) ell(x, bx - r * 0.2, by - r * 0.3, r * 0.6, r * 0.45, '#4f9a64');
      for (let i = 0; i < 7; i++) ell(x, -32 + i * 11, -10 + Math.sin(i * 2.1) * 10, 2.5, 2.5, i % 2 ? '#ffd6f0' : '#f6f0a8');
    });
    sprite('rock', 80, 60, 40, 40, (x) => {
      ell(x, 0, 8, 34, 11, 'rgba(6,20,22,0.45)');
      poly(x, [[-30, 6], [-24, -16], [-4, -28], [20, -22], [32, -2], [22, 10], [-14, 12]], '#6b7d80', '#2b3a40', 1.6);
      poly(x, [[-4, -28], [20, -22], [32, -2], [6, -8]], '#93a3a1');
      ell(x, -12, -6, 8, 3, 'rgba(120,170,110,0.7)');
    });
    sprite('boulder', 120, 100, 60, 66, (x) => {
      ell(x, 0, 12, 52, 16, 'rgba(6,20,22,0.45)');
      poly(x, [[-46, 10], [-40, -30], [-12, -54], [24, -48], [48, -16], [38, 14], [-20, 18]], '#7c7466', '#2f2a26', 2);
      poly(x, [[-12, -54], [24, -48], [48, -16], [10, -20], [-14, -34]], '#a39a85');
      line(x, [[-20, -10], [-4, -2], [16, -12]], '#4a4339', 2);
      ell(x, -26, -30, 10, 4, 'rgba(110,160,100,0.8)');
    });
    sprite('crystalBig', 110, 130, 55, 104, (x) => {
      ell(x, 0, 6, 44, 14, 'rgba(6,20,22,0.45)');
      const cr = (dx, h, w, c1, c2, c3) => {
        poly(x, [[dx - w, 0], [dx - w * 0.9, -h * 0.7], [dx, -h], [dx + w * 0.9, -h * 0.7], [dx + w, 0], [dx, 6]], c1, '#173b44', 1.4);
        poly(x, [[dx, -h], [dx + w * 0.9, -h * 0.7], [dx + w, 0], [dx, 6]], c2);
        line(x, [[dx - w * 0.4, -h * 0.65], [dx - w * 0.2, -h * 0.15]], c3, 2);
      };
      cr(-24, 48, 13, '#3fa7b5', '#2a7b8e', '#d6fff8');
      cr(22, 58, 14, '#47b6c1', '#2b8193', '#d6fff8');
      cr(0, 92, 19, '#66e0d9', '#2f97a8', '#f0fffd');
    });
    sprite('pillar', 70, 150, 35, 128, (x) => {
      ell(x, 0, 6, 30, 11, 'rgba(6,20,22,0.5)');
      poly(x, [[-24, 4], [-24, -6], [24, -6], [24, 4]], '#55656a');
      poly(x, [[-17, -6], [-17, -100], [17, -100], [17, -6]], '#7d8c88', '#2c3a3d', 1.5);
      poly(x, [[4, -6], [4, -100], [17, -100], [17, -6]], '#5c6b6b');
      for (let i = 1; i < 5; i++) line(x, [[-17, -i * 20], [17, -i * 20]], '#4b5a5c', 1.5);
      poly(x, [[-24, -100], [-24, -112], [24, -112], [24, -100]], '#9aa8a0', '#2c3a3d', 1.4);
      ell(x, 0, -60, 5, 7, '#e7d48a'); glow(x, 0, -60, 16, 'rgba(255,230,150,0.6)');
    });
    sprite('column', 70, 140, 35, 120, (x) => {
      ell(x, 0, 6, 30, 11, 'rgba(6,20,22,0.5)');
      poly(x, [[-18, 2], [-18, -96], [18, -96], [18, 2]], '#86978f', '#2c3a3d', 1.5);
      poly(x, [[5, 2], [5, -96], [18, -96], [18, 2]], '#64756f');
      for (let i = -12; i <= 12; i += 8) line(x, [[i, -6], [i, -90]], 'rgba(40,60,60,0.45)', 1.5);
      poly(x, [[-24, -96], [-24, -108], [24, -108], [24, -96]], '#a9b5a9', '#2c3a3d');
      ell(x, -8, -40, 9, 18, 'rgba(90,150,90,0.55)');
    });
    sprite('brokenColumn', 70, 90, 35, 70, (x) => {
      ell(x, 0, 6, 30, 11, 'rgba(6,20,22,0.5)');
      poly(x, [[-18, 2], [-18, -42], [-6, -54], [4, -44], [18, -50], [18, 2]], '#86978f', '#2c3a3d', 1.5);
      poly(x, [[5, 2], [4, -44], [18, -50], [18, 2]], '#64756f');
      poly(x, [[24, 8], [30, -4], [46, -2], [42, 10]], '#7b8a84', '#2c3a3d');
    });
    sprite('wall', 90, 90, 45, 64, (x) => {
      ell(x, 0, 8, 40, 12, 'rgba(6,20,22,0.5)');
      for (let r = 0; r < 4; r++) for (let k = -2; k < 2; k++) {
        const bx = k * 18 + (r % 2) * 9, by = -r * 13;
        if (r === 3 && k === 1) continue;
        poly(x, [[bx, by], [bx + 17, by], [bx + 17, by - 12], [bx, by - 12]], r % 2 ? '#6e7d78' : '#7f8f87', '#2f3d3d', 1);
      }
      ell(x, -20, -40, 12, 5, 'rgba(100,160,100,0.7)');
    });
    sprite('shrine', 120, 150, 60, 110, (x) => {
      ell(x, 0, 8, 54, 20, 'rgba(6,20,22,0.5)');
      ell(x, 0, 2, 48, 18, '#3e5c5c'); ell(x, 0, -2, 40, 14, '#59777a');
      poly(x, [[-14, -4], [-10, -70], [10, -70], [14, -4]], '#8d9c95', '#2c3a3d', 1.5);
      poly(x, [[2, -4], [2, -70], [10, -70], [14, -4]], '#6c7b77');
      for (let i = 0; i < 3; i++) line(x, [[-8, -20 - i * 16], [8, -20 - i * 16]], '#d7c27c', 1.4);
    });
    sprite('standingStone', 60, 100, 30, 80, (x) => {
      ell(x, 0, 6, 24, 9, 'rgba(6,20,22,0.5)');
      poly(x, [[-14, 4], [-16, -50], [-4, -70], [12, -62], [14, 4]], '#7a8783', '#2c3a3d', 1.5);
      poly(x, [[-4, -70], [12, -62], [14, 4], [2, 4]], '#5c6966');
      line(x, [[-6, -40], [0, -48], [6, -40], [0, -32], [-6, -40]], '#9ff0d8', 1.6);
    });
    sprite('cauldron', 110, 110, 55, 74, (x) => {
      ell(x, 0, 12, 48, 15, 'rgba(6,20,22,0.5)');
      for (const dx of [-18, 0, 18]) line(x, [[dx, 10], [dx * 1.3, 22]], '#3a2f2a', 5);
      ell(x, 0, -8, 40, 30, '#2a2833'); ell(x, -8, -14, 26, 18, '#3d3b4a');
      ell(x, 0, -30, 40, 11, '#1b1a22');
      poly(x, [[-44, -32], [44, -32], [40, -24], [-40, -24]], '#4a4758', '#1b1a22');
      ell(x, 0, -31, 34, 8, '#59e0a4');
      ell(x, -10, -32, 12, 3, '#b2ffd6');
    });
    sprite('giantMushroom', 120, 140, 60, 110, (x) => {
      ell(x, 0, 6, 40, 12, 'rgba(6,20,22,0.5)');
      poly(x, [[-12, 4], [-10, -60], [10, -60], [12, 4]], '#e8dcc0', '#6d6450', 1.5);
      poly(x, [[2, 4], [2, -60], [10, -60], [12, 4]], '#c5b998');
      x.beginPath(); x.moveTo(-54, -56); x.bezierCurveTo(-50, -118, 50, -118, 54, -56); x.quadraticCurveTo(0, -40, -54, -56);
      x.fillStyle = '#b4579f'; x.fill(); x.strokeStyle = '#4a2048'; x.lineWidth = 2; x.stroke();
      x.beginPath(); x.moveTo(-50, -58); x.bezierCurveTo(-40, -104, 0, -112, 20, -100); x.quadraticCurveTo(-20, -82, -50, -58);
      x.fillStyle = '#d27ac0'; x.fill();
      for (const [dx, dy, r] of [[-26, -82, 7], [4, -96, 6], [26, -76, 8], [-6, -70, 5]]) ell(x, dx, dy, r, r * 0.7, '#ffe6f6');
    });
    sprite('deadTree', 90, 130, 45, 112, (x) => {
      ell(x, 0, 6, 30, 10, 'rgba(6,20,22,0.5)');
      poly(x, [[-8, 4], [-5, -70], [5, -74], [9, 4]], '#4a4038', '#1f1c19', 1.4);
      line(x, [[0, -50], [-26, -80], [-36, -78]], '#4a4038', 5);
      line(x, [[2, -64], [24, -96], [34, -100]], '#4a4038', 4);
      line(x, [[-14, -64], [-20, -96]], '#4a4038', 3);
      ell(x, -30, -80, 6, 3, 'rgba(160,200,90,0.6)');
    });
    sprite('barrel', 50, 60, 25, 46, (x) => {
      ell(x, 0, 4, 18, 7, 'rgba(6,20,22,0.5)');
      poly(x, [[-14, 0], [-16, -18], [-14, -36], [14, -36], [16, -18], [14, 0]], '#8a5a34', '#3b2618', 1.5);
      poly(x, [[4, 0], [5, -36], [14, -36], [16, -18], [14, 0]], '#6d4528');
      line(x, [[-16, -10], [16, -10]], '#c5a45e', 2.5); line(x, [[-16, -27], [16, -27]], '#c5a45e', 2.5);
      ell(x, 0, -36, 14, 5, '#a36f43');
      ell(x, 0, -36, 8, 3, '#7bf0b0');
    });
    sprite('crystalCluster', 60, 64, 30, 50, (x) => {
      ell(x, 0, 4, 22, 8, 'rgba(6,20,22,0.5)');
      for (const [dx, h, w, c] of [[-10, 26, 8, '#9c7cf0'], [10, 30, 8, '#b596ff'], [0, 42, 10, '#d1bcff']]) {
        poly(x, [[dx - w, 2], [dx - w * 0.8, -h * 0.7], [dx, -h], [dx + w * 0.8, -h * 0.7], [dx + w, 2]], c, '#3c2a70', 1.2);
        line(x, [[dx - 2, -h * 0.7], [dx - 1, -h * 0.2]], '#f4eaff', 1.4);
      }
    });
    sprite('chest', 70, 64, 35, 46, (x) => {
      ell(x, 0, 6, 30, 11, 'rgba(6,20,22,0.55)');
      poly(x, [[-25, -14], [17, -14], [28, -4], [28, 10], [-14, 18], [-25, 8]], '#7a4f2e', '#2a1d14', 1.5);
      poly(x, [[-25, -14], [-14, -4], [28, -4], [17, -14]], '#a8723f');
      poly(x, [[-25, -14], [-22, -28], [20, -28], [17, -14]], '#93603a', '#2a1d14', 1.4);
      poly(x, [[-22, -28], [-11, -18], [28, -18], [20, -28]], '#c08a4c');
      for (const dx of [-8, 14]) line(x, [[dx, -24], [dx, 14]], '#e0bf6c', 3.2);
      poly(x, [[2, -10], [10, -10], [10, 2], [2, 4]], '#ffd76a', '#8a5c20');
    });
    sprite('chestOpen', 70, 70, 35, 50, (x) => {
      ell(x, 0, 6, 30, 11, 'rgba(6,20,22,0.55)');
      poly(x, [[-25, -14], [17, -14], [28, -4], [28, 10], [-14, 18], [-25, 8]], '#6b4428', '#2a1d14', 1.5);
      ell(x, 1, -8, 20, 6, '#1a120c');
      poly(x, [[-25, -14], [-20, -40], [18, -40], [17, -14]], '#5a3a22', '#2a1d14', 1.4);
      line(x, [[-14, -14], [-11, -38]], '#a8894e', 2.5);
    });
    const MUSH = ['#c96fb4', '#e08a5a', '#7cb3e8', '#b2d66a'];
    MUSH.forEach((col, i) => sprite('mush' + i, 40, 40, 20, 30, (x) => {
      ell(x, 0, 3, 11, 4, 'rgba(6,20,22,0.4)');
      line(x, [[0, 2], [0, -12]], '#e9dfc5', 5);
      x.beginPath(); x.moveTo(-12, -9); x.bezierCurveTo(-11, -24, 11, -24, 12, -9); x.quadraticCurveTo(0, -4, -12, -9);
      x.fillStyle = col; x.fill(); x.strokeStyle = 'rgba(30,20,40,0.6)'; x.lineWidth = 1; x.stroke();
      ell(x, -4, -15, 2, 1.5, '#fff3e8'); ell(x, 5, -13, 1.6, 1.2, '#fff3e8');
    }));
    const CRYS = [['#66e0d9', '#2f97a8'], ['#b596ff', '#6544b8'], ['#ffb26b', '#b5602f'], ['#8be38a', '#3b8a4c']];
    CRYS.forEach(([a, b], i) => sprite('crys' + i, 40, 50, 20, 40, (x) => {
      ell(x, 0, 3, 12, 4, 'rgba(6,20,22,0.45)');
      poly(x, [[-7, 1], [-9, -16], [-2, -30], [6, -22], [8, -4], [1, 4]], a, '#173b44', 1);
      poly(x, [[-2, -30], [6, -22], [8, -4], [1, -10]], b);
      line(x, [[-4, -18], [-3, -6]], '#ffffff', 1.2);
    }));
    const FLOW = ['#ffd6f0', '#f6f0a8', '#a8d8ff', '#ffb0a0'];
    FLOW.forEach((col, i) => sprite('flower' + i, 30, 30, 15, 22, (x) => {
      line(x, [[0, 2], [0, -10]], '#3d7a4a', 1.5); line(x, [[0, -4], [5, -7]], '#3d7a4a', 1.5);
      for (let k = 0; k < 5; k++) { const a = (k / 5) * TAU; ell(x, Math.cos(a) * 3.2, -12 + Math.sin(a) * 2.6, 2.4, 2, col); }
      ell(x, 0, -12, 1.6, 1.6, '#ffe46a');
    }));
    sprite('pebble', 30, 20, 15, 12, (x) => { ell(x, 0, 2, 8, 3, 'rgba(6,20,22,0.35)'); ell(x, 0, 0, 7, 4.5, '#8c9a94'); ell(x, -2, -1.5, 3.5, 1.8, '#b6c3bb'); });
    sprite('fern', 50, 40, 25, 30, (x) => {
      for (let k = -3; k <= 3; k++) { const a = -Math.PI / 2 + k * 0.38; line(x, [[0, 2], [Math.cos(a) * 18, -4 + Math.sin(a) * 16]], k % 2 ? '#3f8a5a' : '#5aa871', 3); }
    });
    sprite('grass', 30, 24, 15, 20, (x) => {
      for (let k = -2; k <= 2; k++) line(x, [[k * 2, 2], [k * 4, -10 - Math.abs(k) * -1.5]], k % 2 ? '#4d9467' : '#6fb27e', 1.6);
    });
    sprite('herb', 40, 40, 20, 30, (x) => {
      for (let k = -2; k <= 2; k++) { const a = -Math.PI / 2 + k * 0.42; line(x, [[0, 2], [Math.cos(a) * 12, -2 + Math.sin(a) * 14]], '#66d39a', 3); }
      ell(x, 0, -14, 5, 5, '#c9ffe4'); ell(x, -6, -9, 3, 3, '#c9ffe4'); ell(x, 6, -9, 3, 3, '#c9ffe4');
    });
    sprite('bridge', 180, 90, 90, 45, (x) => {
      ell(x, 0, 16, 84, 22, 'rgba(5,20,30,0.45)');
      for (let i = -7; i <= 7; i++) {
        const bx = i * 11;
        poly(x, [[bx - 5, -24], [bx + 5, -24], [bx + 5, 24], [bx - 5, 24]], i % 2 ? '#8a6440' : '#9b7349', '#3a2818', 1);
      }
      line(x, [[-80, -26], [80, -26]], '#5c3f26', 5); line(x, [[-80, 26], [80, 26]], '#5c3f26', 5);
      for (const px of [-78, -26, 26, 78]) { poly(x, [[px - 4, -26], [px - 4, -44], [px + 4, -44], [px + 4, -26]], '#6d4c2f', '#2a1d14'); poly(x, [[px - 4, 26], [px - 4, 8], [px + 4, 8], [px + 4, 26]], '#6d4c2f', '#2a1d14'); }
      line(x, [[-78, -40], [78, -40]], '#7d5a38', 3); line(x, [[-78, 12], [78, 12]], '#7d5a38', 3);
    });
    sprite('thorn', 60, 40, 30, 26, (x) => {
      ell(x, 0, 4, 24, 8, 'rgba(30,10,20,0.45)');
      for (let k = 0; k < 9; k++) { const a = (k / 9) * TAU; line(x, [[Math.cos(a) * 6, Math.sin(a) * 3], [Math.cos(a) * 22, Math.sin(a) * 9 - 8]], k % 2 ? '#6e4a52' : '#8c6070', 3); }
      ell(x, 0, -2, 7, 4, '#4a2f3a');
    });
    sprite('portalBase', 150, 100, 75, 54, (x) => {
      ell(x, 0, 10, 68, 26, 'rgba(6,20,22,0.5)');
      ell(x, 0, 4, 62, 23, '#34484e'); ell(x, 0, 0, 54, 19, '#4d6668'); ell(x, 0, -1, 46, 15, '#20303a');
      for (let i = 0; i < 12; i++) { const a = (i / 12) * TAU; poly(x, [[Math.cos(a) * 52 - 4, Math.sin(a) * 18 - 2], [Math.cos(a) * 52 + 4, Math.sin(a) * 18 - 2], [Math.cos(a) * 52, Math.sin(a) * 18 - 9]], '#9aa8a0'); }
      for (const dx of [-58, 58]) { poly(x, [[dx - 8, 6], [dx - 7, -62], [dx, -70], [dx + 7, -62], [dx + 8, 6]], '#7a8a85', '#24323a', 1.4); line(x, [[dx, -50], [dx, -20]], '#a6f6ff', 1.6); }
    });
    applyArt();
  }

  // ------------------------------------------------------- ground canvas --
  const GS = 1.25; // ground canvas scale
  let ground = null;
  // Decorative forest floor around the playable map (World.OUTER units deep), half resolution: it sits under
  // dense trees and shade, and only exists so the camera never shows empty space.
  const OS = 0.5;
  let outer = null;
  const STREAM = () => World.STREAM;
  function buildOuter() {
    const M = World.OUTER; if (!M) return;
    outer = mk((W + 2 * M) * OS, (H + 2 * M) * OS);
    const c = outer.getContext('2d');
    c.scale(OS, OS); c.translate(M, M);
    c.fillStyle = '#1f4535'; c.fillRect(-M, -M, W + 2 * M, H + 2 * M);
    const pat = (k, sc) => { const im = ART.img['ground-' + k]; if (!im) return null; const p = c.createPattern(im, 'repeat'); p.setTransform(new DOMMatrix().scale(sc)); return p; };
    const grass = pat('grass', 0.42), moss = pat('moss', 0.42), stone = pat('stone', 0.36), dirt = pat('dirt', 0.42);
    if (grass) { c.fillStyle = grass; c.fillRect(-M, -M, W + 2 * M, H + 2 * M); }
    const r = World.mulberry(4242);
    for (let i = 0; i < 160; i++) {
      const sd = r() * 4 | 0, al = r(), dp = r() * M;
      const x = sd < 2 ? -M + al * (W + 2 * M) : sd === 2 ? -dp : W + dp;
      const y = sd === 0 ? -dp : sd === 1 ? H + dp : -M + al * (H + 2 * M);
      const rr = 70 + r() * 150;
      c.save(); c.globalAlpha = 0.4 + r() * 0.35; c.beginPath(); c.ellipse(x, y, rr, rr * 0.6, r() * 3, 0, TAU); c.clip();
      c.fillStyle = (r() < 0.25 && dirt) || moss || grass || '#2a5a44'; c.fillRect(x - rr, y - rr, rr * 2, rr * 2); c.restore();
    }
    c.fillStyle = 'rgba(6,24,18,0.32)'; c.fillRect(-M, -M, W + 2 * M, H + 2 * M); // canopy shade
    // the river leaves the map to the south
    // the river leaves the map to the south; the stream that feeds the waterfall comes from the north
    paintWaterBed(c, [{ P: World.RIVER_OUT_PATH, half: World.riverHalfAt }, { P: World.STREAM_PATH, half: () => 18 }], null, { stone, moss, dirt }, 5150);
    drawLip(c, stone, moss);
  }
  function buildGround() {
    ground = mk(W * GS, H * GS);
    const c = ground.getContext('2d');
    c.scale(GS, GS);
    // base: layered greens
    const bg = c.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#24503f'); bg.addColorStop(0.5, '#2c5d47'); bg.addColorStop(1, '#264f43');
    c.fillStyle = bg; c.fillRect(0, 0, W, H);
    const r = World.mulberry(99);
    // painted tiling textures (assets/incoming/ground.png), ~215 world units per tile
    const tex = (k, sc = 0.42) => {
      const im = ART.img['ground-' + k]; if (!im) return null;
      const pat = c.createPattern(im, 'repeat'); pat.setTransform(new DOMMatrix().scale(sc)); return pat;
    };
    const grass = tex('grass'), dirt = tex('dirt'), stone = tex('stone', 0.36), moss = tex('moss');
    if (grass) {
      c.fillStyle = grass; c.fillRect(0, 0, W, H);
      // break up the repeat: soft moss patches and light/dark variation
      for (let i = 0; i < 70; i++) {
        const x = r() * W, y = r() * H, rr = 60 + r() * 140;
        c.save(); c.globalAlpha = 0.35 + r() * 0.3; c.beginPath(); c.ellipse(x, y, rr, rr * 0.6, r() * 3, 0, TAU); c.clip();
        c.fillStyle = moss || grass; c.fillRect(x - rr, y - rr, rr * 2, rr * 2); c.restore();
      }
      for (let i = 0; i < 260; i++) {
        const x = r() * W, y = r() * H, rr = 40 + r() * 120;
        glow(c, x, y, rr, i % 3 ? 'rgba(6,24,18,0.22)' : 'rgba(150,200,120,0.08)');
      }
    }
    for (let i = 0; i < (grass ? 0 : 1400); i++) {
      const x = r() * W, y = r() * H, rr = 20 + r() * 90;
      const cols = ['rgba(64,120,84,0.16)', 'rgba(22,58,46,0.22)', 'rgba(88,140,90,0.12)', 'rgba(40,90,70,0.18)', 'rgba(110,130,70,0.08)'];
      ell(c, x, y, rr, rr * 0.55, cols[i % cols.length]);
    }
    for (let i = 0; i < (grass ? 0 : 5000); i++) {
      const x = r() * W, y = r() * H;
      line(c, [[x, y], [x + (r() - 0.5) * 4, y - 4 - r() * 4]], r() < 0.5 ? 'rgba(120,190,120,0.35)' : 'rgba(30,70,50,0.45)', 1.2);
    }
    // forest floor darkening at borders
    const edge = (x0, y0, x1, y1) => { const g = c.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, 'rgba(8,22,24,0.75)'); g.addColorStop(1, 'rgba(8,22,24,0)'); return g; };
    c.fillStyle = edge(0, 0, 0, 220); c.fillRect(0, 0, W, 220);
    c.fillStyle = edge(0, H, 0, H - 220); c.fillRect(0, H - 220, W, 220);
    c.fillStyle = edge(0, 0, 220, 0); c.fillRect(0, 0, 220, H);
    c.fillStyle = edge(W, 0, W - 220, 0); c.fillRect(W - 220, 0, 220, H);
    // hidden glades: soft moss light
    for (const gl of World.HIDDEN_GLADES) {
      if (moss) { c.save(); c.globalAlpha = 0.8; c.beginPath(); c.ellipse(gl.x, gl.y, gl.r, gl.r * 0.8, 0, 0, TAU); c.clip(); c.fillStyle = moss; c.fillRect(gl.x - gl.r, gl.y - gl.r, gl.r * 2, gl.r * 2); c.restore(); }
      glow(c, gl.x, gl.y, gl.r + 20, 'rgba(140,220,170,0.25)');
    }
    // bog
    const B = World.BOG;
    c.save(); c.translate(B.x, B.y);
    ell(c, 0, 0, B.rx + 26, B.ry + 18, 'rgba(30,40,24,0.55)');
    ell(c, 0, 0, B.rx, B.ry, '#2e3a25');
    if (moss) { c.save(); c.globalAlpha = 0.75; c.beginPath(); c.ellipse(0, 0, B.rx, B.ry, 0, 0, TAU); c.clip(); c.fillStyle = moss; c.fillRect(-B.rx, -B.ry, B.rx * 2, B.ry * 2); c.fillStyle = 'rgba(30,40,10,0.35)'; c.fillRect(-B.rx, -B.ry, B.rx * 2, B.ry * 2); c.restore(); }
    for (let i = 0; i < 60; i++) { const a = r() * TAU, d = r(); ell(c, Math.cos(a) * B.rx * d * 0.9, Math.sin(a) * B.ry * d * 0.9, 8 + r() * 22, 4 + r() * 10, r() < 0.5 ? 'rgba(110,130,50,0.45)' : 'rgba(60,80,30,0.5)'); }
    c.restore();
    // paths
    for (const p of World.PATHS) {
      line(c, p, 'rgba(20,24,14,0.4)', 66);
      line(c, p, dirt ? 'rgba(60,44,28,0.85)' : '#7a6a4f', 54);
      if (dirt) { line(c, p, dirt, 48); c.save(); c.globalAlpha = 0.25; line(c, p, 'rgba(255,230,180,1)', 18); c.restore(); continue; }
      line(c, p, '#8f7d5d', 40);
      // cobbles
      for (let i = 0; i < p.length - 1; i++) {
        const [ax, ay] = p[i], [bx, by] = p[i + 1];
        const len = Math.hypot(bx - ax, by - ay), n = Math.floor(len / 16);
        for (let k = 0; k < n; k++) {
          const t = k / n, x = ax + (bx - ax) * t + (r() - 0.5) * 30, y = ay + (by - ay) * t + (r() - 0.5) * 30;
          ell(c, x, y, 6 + r() * 5, 4 + r() * 3, r() < 0.5 ? '#a8977a' : '#9a8868');
          ell(c, x - 1, y - 1, 3 + r() * 2, 2, 'rgba(220,210,180,0.25)');
        }
      }
    }
    // ruins floor
    for (const ru of World.RUINS) {
      if (stone) {
        c.save(); c.beginPath(); c.ellipse(ru.x, ru.y, ru.r, ru.r * 0.8, 0, 0, TAU); c.clip();
        c.fillStyle = stone; c.fillRect(ru.x - ru.r, ru.y - ru.r, ru.r * 2, ru.r * 2);
        const g = c.createRadialGradient(ru.x, ru.y, ru.r * 0.5, ru.x, ru.y, ru.r); g.addColorStop(0, 'rgba(8,20,16,0)'); g.addColorStop(1, 'rgba(8,20,16,0.6)');
        c.fillStyle = g; c.fillRect(ru.x - ru.r, ru.y - ru.r, ru.r * 2, ru.r * 2); c.restore();
        continue;
      }
      c.save(); c.translate(ru.x, ru.y);
      for (let i = 0; i < 70; i++) {
        const a = r() * TAU, d = r() * ru.r * 0.9, x = Math.cos(a) * d, y = Math.sin(a) * d * 0.8;
        poly(c, [[x - 14, y - 8], [x + 14, y - 8], [x + 14, y + 8], [x - 14, y + 8]], r() < 0.5 ? 'rgba(120,130,120,0.55)' : 'rgba(95,105,100,0.55)', 'rgba(40,50,50,0.4)', 1);
      }
      c.restore();
    }
    // arena
    const circ = ART.img['lm-circle'];
    if (circ) {
      ell(c, CX, CY + 8, ARENA_R + 44, (ARENA_R + 44) * 0.95, 'rgba(6,16,18,0.55)');
      const cw = (ARENA_R + 34) * 2, ch = cw * circ.height / circ.width;
      c.drawImage(circ, CX - cw / 2, CY - ch / 2, cw, ch);
    }
    c.save(); c.translate(CX, CY);
    if (circ) c.globalAlpha = 0;
    ell(c, 0, 0, ARENA_R + 40, ARENA_R + 40, 'rgba(10,22,26,0.5)');
    ell(c, 0, 0, ARENA_R + 18, ARENA_R + 18, '#4a5b5e');
    ell(c, 0, 0, ARENA_R, ARENA_R, '#3b4b50');
    for (let ring = 1; ring <= 3; ring++) {
      const rr = ARENA_R * (ring / 3.3);
      c.beginPath(); c.arc(0, 0, rr, 0, TAU); c.strokeStyle = 'rgba(30,40,44,0.8)'; c.lineWidth = 3; c.stroke();
    }
    for (let i = 0; i < 24; i++) { const a = (i / 24) * TAU; line(c, [[Math.cos(a) * ARENA_R * 0.3, Math.sin(a) * ARENA_R * 0.3], [Math.cos(a) * ARENA_R, Math.sin(a) * ARENA_R]], 'rgba(30,40,44,0.6)', 2); }
    c.beginPath(); c.arc(0, 0, ARENA_R * 0.62, 0, TAU); c.strokeStyle = 'rgba(217,194,122,0.55)'; c.lineWidth = 3; c.stroke();
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * TAU, x = Math.cos(a) * ARENA_R * 0.62, y = Math.sin(a) * ARENA_R * 0.62;
      c.save(); c.translate(x, y); c.rotate(a);
      line(c, [[-6, -6], [0, 6], [6, -6]], 'rgba(230,210,140,0.7)', 2);
      c.restore();
    }
    ell(c, 0, 0, 48, 48, '#2c393e');
    c.beginPath(); c.arc(0, 0, 40, 0, TAU); c.strokeStyle = 'rgba(125,252,216,0.4)'; c.lineWidth = 2; c.stroke();
    c.restore();
    c.globalAlpha = 1;
    // cauldron sanctums: mossy circles
    for (const cd of World.CAULDRONS) {
      ell(c, cd.x, cd.y + 8, 92, 56, 'rgba(14,30,30,0.35)');
      ell(c, cd.x, cd.y + 6, 80, 48, '#3d5a52');
      if (stone) { c.save(); c.beginPath(); c.ellipse(cd.x, cd.y + 6, 78, 46, 0, 0, TAU); c.clip(); c.fillStyle = stone; c.fillRect(cd.x - 80, cd.y - 44, 160, 100); c.fillStyle = 'rgba(20,60,50,0.25)'; c.fillRect(cd.x - 80, cd.y - 44, 160, 100); c.restore(); }
      c.beginPath(); c.ellipse(cd.x, cd.y + 6, 66, 38, 0, 0, TAU); c.strokeStyle = 'rgba(170,240,200,0.35)'; c.lineWidth = 2; c.stroke();
    }
    // riverbed, banks and the pond under the waterfall
    paintWaterBed(c, [{ P: World.RIVER_PATH, half: World.riverHalfAt }], World.POND, { stone, moss, dirt }, 7321);
    drawLip(c, stone, moss);
  }

  // ------------------------------------------------------------------ water --
  // The river is painted once into the ground: a damp dark margin, a muddy pebble shore, shallow green
  // water at the edges that deepens to blue in the middle, rocks and reeds along the banks. Banks wobble
  // a little on each side so the water never looks like a ruler line. The moving surface (flow streaks,
  // foam along the banks, glints) is drawn every frame by drawWater().
  const bankNoise = (s, side) => Math.sin(s / 23 + side * 2.1) * 4.5 + Math.sin(s / 9.7 + side * 5.3) * 2.2 + Math.sin(s / 61 + side) * 3;
  // how far the muddy shore reaches past the water: wide gravel bars in places, almost none in others
  const shoreW = (s, side) => 13 + 9 * Math.sin(s / 53 + side * 1.7) + 4 * Math.sin(s / 17 + side * 4.1);
  function ribbon(c, P, half) {
    c.beginPath();
    for (let i = 0; i < P.length; i++) { const p = P[i], h = half(p, 1); c.lineTo(p.x + p.nx * h, p.y + p.ny * h); }
    for (let i = P.length - 1; i >= 0; i--) { const p = P[i], h = half(p, -1); c.lineTo(p.x - p.nx * h, p.y - p.ny * h); }
    c.closePath();
  }
  function blob(c, x, y, rx, ry, extra, seed) {
    c.beginPath();
    for (let i = 0; i <= 64; i++) {
      const a = (i / 64) * TAU, n = Math.sin(a * 5 + seed) * 3 + Math.sin(a * 11 + seed * 2) * 1.5;
      c.lineTo(x + Math.cos(a) * (rx + extra + n), y + Math.sin(a) * (ry + extra * 0.7 + n * 0.7));
    }
    c.closePath();
  }
  function blurred(c, px, draw) { c.save(); c.filter = `blur(${Math.max(1, px * GS).toFixed(1)}px)`; draw(); c.restore(); }
  function rockAt(c, x, y, rx, ry, stone, moss) {
    ell(c, x + rx * 0.18, y + ry * 0.45, rx * 1.05, ry * 0.7, 'rgba(6,14,14,0.45)');
    ell(c, x, y, rx, ry, '#55605a');
    c.save(); c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, TAU); c.clip();
    if (stone) { c.fillStyle = stone; c.fillRect(x - rx, y - ry, rx * 2, ry * 2); }
    const g = c.createLinearGradient(x - rx, y - ry, x + rx * 0.6, y + ry);
    g.addColorStop(0, 'rgba(255,240,210,0.28)'); g.addColorStop(0.5, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(6,16,20,0.55)');
    c.fillStyle = g; c.fillRect(x - rx, y - ry, rx * 2, ry * 2);
    if (moss && rx > 9) { c.globalAlpha = 0.85; c.beginPath(); c.ellipse(x - rx * 0.2, y - ry * 0.55, rx * 0.7, ry * 0.42, 0, 0, TAU); c.clip(); c.fillStyle = moss; c.fillRect(x - rx, y - ry, rx * 2, ry); }
    c.restore();
  }
  function reeds(c, x, y, r, n) {
    for (let i = 0; i < n; i++) {
      const bx = x + (r() - 0.5) * 14, h = 12 + r() * 16, lean = (r() - 0.5) * 8;
      c.beginPath(); c.moveTo(bx, y); c.quadraticCurveTo(bx + lean * 0.3, y - h * 0.6, bx + lean, y - h);
      c.strokeStyle = r() < 0.5 ? '#5f8f3e' : '#7aa64a'; c.lineWidth = 1.6; c.lineCap = 'round'; c.stroke();
      if (r() < 0.25) ell(c, bx + lean, y - h - 3, 1.6, 4, '#6b4a2a'); // a cattail head here and there
    }
  }
  /**
   * Paint river paths (and optionally the pond) into a ground canvas.
   * rivers: [{ P: path from World.splinePath, half: s => half-width }]
   */
  function paintWaterBed(c, rivers, pond, tx, seed) {
    const r = World.mulberry(seed);
    const { stone, moss, dirt } = tx;
    const shape = (extra, noisy = true, shore = false) => {
      for (const R of rivers) { ribbon(c, R.P, (p, side) => R.half(p.s) + (shore ? Math.max(4, shoreW(p.s, side)) + extra : extra) + (noisy ? bankNoise(p.s, side) * (1 + extra / 30) : 0)); c.fill(); }
      if (pond) { blob(c, pond.x, pond.y, pond.rx, pond.ry, extra + (shore ? 14 : 0), 3); c.fill(); }
    };
    // 1. damp, darker ground soaking out from the water
    blurred(c, 14, () => { c.fillStyle = 'rgba(10,24,18,0.7)'; shape(18, true, true); });
    // 2. muddy shore with scattered pebbles
    blurred(c, 2, () => {
      c.fillStyle = '#4f4b38'; shape(0, true, true);
      if (dirt) { c.save(); c.globalAlpha = 0.75; c.fillStyle = dirt; shape(0, true, true); c.restore(); }
      c.fillStyle = 'rgba(24,26,18,0.28)'; shape(0, true, true);
    });
    const edgeDots = (fn) => {
      for (const R of rivers) for (let i = 0; i < R.P.length; i++) { const p = R.P[i]; for (const side of [1, -1]) fn(p, side, R.half(p.s) + bankNoise(p.s, side)); }
      if (pond) for (let i = 0; i < 90; i++) { const a = (i / 90) * TAU, nx = Math.cos(a), ny = Math.sin(a); fn({ x: pond.x, y: pond.y, nx, ny, s: i * 13, rx: pond.rx, ry: pond.ry }, 1, 0); }
    };
    const at = (p, side, h, d) => (p.rx ? [p.x + p.nx * (p.rx + d), p.y + p.ny * (p.ry + d * 0.7)] : [p.x + p.nx * (h + d) * side, p.y + p.ny * (h + d) * side]);
    edgeDots((p, side, h) => {
      const n = r() < 0.35 ? 0 : r() < 0.6 ? 1 : 1 + (r() * 4 | 0), reach = p.rx ? 14 : Math.max(4, shoreW(p.s, side));
      for (let k = 0; k < n; k++) {
        const [x, y] = at(p, side, h, 1 + r() * r() * reach), rr = 0.8 + r() * r() * 4, v = 80 + r() * 80 | 0;
        ell(c, x + 0.6, y + 0.8, rr, rr * 0.7, 'rgba(10,14,12,0.5)');
        ell(c, x, y, rr, rr * 0.72, `rgb(${v},${v + 4},${v - 6})`);
        ell(c, x - rr * 0.3, y - rr * 0.3, rr * 0.4, rr * 0.25, 'rgba(255,250,230,0.35)');
      }
    });
    // 3. water: shallow greenish edge, deepening to blue in the middle
    c.fillStyle = '#3d7d6c'; shape(1, true);
    blurred(c, 9, () => {
      c.fillStyle = '#1f5d70';
      for (const R of rivers) { ribbon(c, R.P, (p) => R.half(p.s) * 0.72); c.fill(); }
      if (pond) { ell(c, pond.x, pond.y, pond.rx * 0.78, pond.ry * 0.74, '#1d5a6c'); }
    });
    blurred(c, 12, () => {
      c.fillStyle = '#0e3550';
      for (const R of rivers) { ribbon(c, R.P, (p) => R.half(p.s) * 0.38); c.fill(); }
      if (pond) { ell(c, pond.x, pond.y + 6, pond.rx * 0.5, pond.ry * 0.46, '#0f3550'); }
    });
    // stones seen through the shallows
    edgeDots((p, side, h) => {
      if (r() > 0.22) return;
      const [x, y] = at(p, side, h, -6 - r() * 10), rr = 2 + r() * 4;
      ell(c, x, y, rr, rr * 0.65, 'rgba(120,150,130,0.22)');
    });
    // wet dark line where water meets the shore, and a faint bright film just inside it
    c.lineJoin = 'round';
    for (const R of rivers) {
      for (const side of [1, -1]) {
        for (const [d, col, w] of [[0, 'rgba(8,18,16,0.55)', 2.4], [-3, 'rgba(170,225,215,0.18)', 1.5]]) {
          c.beginPath();
          R.P.forEach((p, i) => { const h = R.half(p.s) + bankNoise(p.s, side) + d; const x = p.x + p.nx * h * side, y = p.y + p.ny * h * side; i ? c.lineTo(x, y) : c.moveTo(x, y); });
          c.strokeStyle = col; c.lineWidth = w; c.stroke();
        }
      }
    }
    if (pond) { blob(c, pond.x, pond.y, pond.rx, pond.ry, 0, 3); c.strokeStyle = 'rgba(8,18,16,0.55)'; c.lineWidth = 2.4; c.stroke(); }
    // grass tufts hanging over the outer edge of the shore, so the bank melts into the meadow
    edgeDots((p, side, h) => {
      if (r() < 0.45) return;
      const [x, y] = at(p, side, h, (p.rx ? 16 : Math.max(4, shoreW(p.s, side))) + 1 + r() * 4);
      for (let k = 0; k < 4; k++) {
        const a = -Math.PI / 2 + (r() - 0.5) * 1.4, l = 4 + r() * 7;
        c.beginPath(); c.moveTo(x + (r() - 0.5) * 6, y); c.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l);
        c.strokeStyle = r() < 0.5 ? 'rgba(70,120,60,0.9)' : 'rgba(96,150,70,0.85)'; c.lineWidth = 1.4; c.stroke();
      }
    });
    // 4. rocks and reeds along the banks (fewer near bridges so the crossings stay clear)
    for (const R of rivers) {
      let next = 40 + r() * 60;
      for (const p of R.P) {
        if (p.s < next) continue;
        next = p.s + 55 + r() * 110;
        const side = r() < 0.5 ? 1 : -1, h = R.half(p.s) + bankNoise(p.s, side);
        if (World.onBridge(p.x, p.y, 40)) continue;
        const [x, y] = at(p, side, h, 6 + r() * 10);
        if (r() < 0.55) {
          rockAt(c, x, y, 9 + r() * 12, 6 + r() * 7, stone, moss);
          if (r() < 0.5) rockAt(c, x + (r() - 0.5) * 24, y + 6 + r() * 6, 5 + r() * 6, 4 + r() * 3, stone, moss);
        } else reeds(c, x, y + 4, r, 5 + (r() * 5 | 0));
        if (r() < 0.25) { // a stone sitting in the water, with a little foam on the upstream side
          const [wx, wy] = at(p, side, h, -10 - r() * 8);
          rockAt(c, wx, wy, 6 + r() * 5, 4 + r() * 3, stone, null);
        }
      }
    }
    if (pond) for (let i = 0; i < 7; i++) {
      const a = 0.4 + (i / 7) * (Math.PI - 0.8) + r() * 0.2; // around the lower rim, away from the falls
      const x = pond.x + Math.cos(a) * (pond.rx + 12), y = pond.y + Math.sin(a) * (pond.ry + 9);
      if (i % 2) reeds(c, x, y + 3, r, 6); else rockAt(c, x, y, 8 + r() * 9, 6 + r() * 5, stone, moss);
    }
  }
  /** Mossy boulders forming the ledge the waterfall pours over (gap in the middle for the water). */
  function drawLip(c, stone, moss) {
    const WF = World.WATERFALL, gap = WF.w / 2 - 4, r = World.mulberry(911);
    const rocks = [];
    for (let i = 0; i < 30; i++) {
      const side = i % 2 ? 1 : -1, k = Math.floor(i / 2);
      const x = WF.x + side * (gap + 14 + k * 16 + r() * 10), y = -34 + r() * 70 + k * 1.5;
      rocks.push([x, y, 20 + r() * 16 - k * 0.4, 13 + r() * 9]);
    }
    rocks.sort((a, b) => a[1] - b[1]);
    for (const [x, y, rx, ry] of rocks) {
      ell(c, x + 3, y + 6, rx, ry * 0.8, 'rgba(8,18,16,0.45)');
      ell(c, x, y, rx, ry, '#4a5a5a');
      if (stone) { c.save(); c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, TAU); c.clip(); c.fillStyle = stone; c.fillRect(x - rx, y - ry, rx * 2, ry * 2);
        const g = c.createLinearGradient(x - rx, y - ry, x + rx, y + ry); g.addColorStop(0, 'rgba(255,240,210,0.18)'); g.addColorStop(1, 'rgba(6,16,20,0.45)'); c.fillStyle = g; c.fillRect(x - rx, y - ry, rx * 2, ry * 2); c.restore(); }
      c.beginPath(); c.ellipse(x, y, rx, ry, 0, 0, TAU); c.strokeStyle = 'rgba(16,26,26,0.8)'; c.lineWidth = 1.5; c.stroke();
      if (moss) { c.save(); c.beginPath(); c.ellipse(x - rx * 0.15, y - ry * 0.45, rx * 0.75, ry * 0.45, 0, 0, TAU); c.clip(); c.fillStyle = moss; c.fillRect(x - rx, y - ry, rx * 2, ry); c.restore(); }
    }
  }

  // ---------------------------------------------------------- particles --
  // Particles live in a fixed pool (no per-frame allocation, hard cap): active ones are POOL[0..nP).
  const MAX_P = 720;
  const POOL = Array.from({ length: MAX_P }, () => ({}));
  let nP = 0;
  const TEXTS = [];
  // Ambient and status emitters roll Math.random() < p once per rendered frame; p was tuned at 60 fps.
  // render() sets EMIT = frame time * 60, so they emit at the same rate per second at any refresh rate.
  let EMIT = 1, lastRenderT = null;
  /**
   * Shared feel state. app.js reads hitstop/slowmo (freeze or slow the presentation), zoomPunch (camera)
   * and sets reduced (reduced-motion setting: no shake/flash/hit-stop, fewer particles).
   */
  const fx = { shake: 0, flash: 0, flashCol: '#fff', hitstop: 0, slowmo: 0, zoomPunch: 0, reduced: false, t: 0 };
  function addShake(v) { if (!fx.reduced) fx.shake = Math.min(1, fx.shake + v); }
  function hitstop(sec) { if (!fx.reduced) fx.hitstop = Math.max(fx.hitstop, sec); }
  function flash(a, col) { if (!fx.reduced) { fx.flash = Math.max(fx.flash, a); fx.flashCol = col; } }
  function punch(v) { if (!fx.reduced) fx.zoomPunch = Math.min(0.12, fx.zoomPunch + v); }
  function part(x, y, o) {
    const p = nP < MAX_P ? POOL[nP++] : POOL[(Math.random() * MAX_P) | 0]; // saturated: recycle a random one
    p.x = x; p.y = y; p.vx = 0; p.vy = 0; p.life = 0.6; p.max = 0.6; p.size = 3; p.color = '#fff'; p.add = true;
    p.grav = 0; p.drag = 0.9; p.kind = 'dot'; p.r0 = 0; p.r1 = 0; p.w = 1; p.rot = Math.random() * TAU; p.vr = 0; p.floor = 0;
    if (o) for (const k in o) p[k] = o[k];
    if (p.max < p.life) p.max = p.life;
    return p;
  }
  function burst(x, y, color, n = 12, speed = 160, o = {}) {
    if (fx.reduced) n = Math.ceil(n * 0.4);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * TAU, sp = speed * (0.3 + Math.random() * 0.7);
      const l = (o.life || 0.5) * (0.6 + Math.random() * 0.6);
      const p = part(x, y, o); // the slot part() filled (a recycled one once the pool is full)
      p.vx = Math.cos(a) * sp; p.vy = Math.sin(a) * sp * (o.flat ? 0.6 : 1) - (o.up || 0);
      p.life = l; p.max = l; p.size = (o.size || 3) * (0.6 + Math.random() * 0.8); p.color = color;
      p.vr = (Math.random() - 0.5) * 14;
      if (o.floor) p.floor = y + (o.floor || 0) + Math.random() * 10;
    }
  }
  function ring(x, y, r, color, life = 0.45, w = 4) { part(x, y, { kind: 'ring', r0: r * 0.2, r1: r, life, max: life, color, w }); }
  /** Floating text. big=true for callouts. Pops in (overshoot) then drifts and fades. */
  function text(x, y, s, color, size = 16, life = 0.9, big = false) {
    if (TEXTS.length > 70) TEXTS.shift();
    TEXTS.push({ x: x + (Math.random() - 0.5) * 16, y, s, color, size, life, max: life, vy: big ? -28 : -70, vx: (Math.random() - 0.5) * 30, big });
  }
  const easeOutBack = (k) => { const c1 = 1.9; return 1 + (c1 + 1) * Math.pow(k - 1, 3) + c1 * Math.pow(k - 1, 2); };
  function updateFX(dt) {
    fx.t += dt;
    if (fx.hitstop > 0) { fx.hitstop -= dt; return; } // freeze-frame: nothing moves
    fx.slowmo = Math.max(0, fx.slowmo - dt);
    const sdt = fx.slowmo > 0 ? dt * 0.35 : dt;
    for (let i = 0; i < nP; i++) {
      const p = POOL[i];
      p.life -= sdt;
      if (p.life <= 0) { POOL[i] = POOL[nP - 1]; POOL[nP - 1] = p; nP--; i--; continue; }
      p.x += p.vx * sdt; p.y += p.vy * sdt; p.vy += p.grav * sdt; p.rot += p.vr * sdt;
      if (p.floor && p.y > p.floor) { p.y = p.floor; p.vy *= -0.35; p.vx *= 0.6; p.vr *= 0.5; }
      const d = Math.pow(p.drag, sdt * 10); p.vx *= d; if (!p.grav) p.vy *= d;
    }
    for (let i = TEXTS.length - 1; i >= 0; i--) {
      const t = TEXTS[i]; t.life -= sdt; t.y += t.vy * sdt; t.x += t.vx * sdt; t.vy *= Math.pow(0.08, sdt); t.vx *= Math.pow(0.05, sdt);
      if (t.life <= 0) TEXTS.splice(i, 1);
    }
    fx.shake = Math.max(0, fx.shake - dt * 2.4);
    fx.flash = Math.max(0, fx.flash - dt * 2.5);
    fx.zoomPunch = Math.max(0, fx.zoomPunch - dt * 0.35);
  }
  function drawParticles(c, add) {
    for (let i = 0; i < nP; i++) {
      const p = POOL[i];
      if (!!p.add !== add || !inView(p.x, p.y, 40)) continue;
      const k = p.life / p.max;
      c.globalAlpha = Math.min(1, k * 1.4);
      switch (p.kind) {
        case 'ring': {
          const r = p.r1 + (p.r0 - p.r1) * (k * k);
          c.beginPath(); c.ellipse(p.x, p.y, r, r * 0.62, 0, 0, TAU); c.strokeStyle = p.color; c.lineWidth = p.w * k + 0.5; c.stroke();
          break;
        }
        case 'spark': line(c, [[p.x, p.y], [p.x - p.vx * 0.045, p.y - p.vy * 0.045]], p.color, p.size * k + 0.5); break;
        case 'leaf': c.save(); c.translate(p.x, p.y); c.rotate(p.rot); ell(c, 0, 0, p.size, p.size * 0.45, p.color); c.restore(); break;
        case 'chunk': {
          c.save(); c.translate(p.x, p.y); c.rotate(p.rot);
          const z = p.size * (0.5 + 0.5 * Math.min(1, k * 2));
          c.fillStyle = p.color; c.fillRect(-z / 2, -z / 2, z, z);
          c.fillStyle = 'rgba(255,255,255,0.25)'; c.fillRect(-z / 2, -z / 2, z, z * 0.35);
          c.restore(); break;
        }
        case 'shard': {
          c.save(); c.translate(p.x, p.y); c.rotate(Math.atan2(p.vy, p.vx));
          poly(c, [[p.size * 1.6, 0], [-p.size, -p.size * 0.5], [-p.size, p.size * 0.5]], p.color); c.restore(); break;
        }
        case 'star': {
          const z = p.size * (0.6 + 0.4 * Math.sin(p.rot * 3));
          c.fillStyle = p.color;
          c.beginPath(); c.moveTo(p.x, p.y - z * 2); c.lineTo(p.x + z * 0.4, p.y - z * 0.4); c.lineTo(p.x + z * 2, p.y); c.lineTo(p.x + z * 0.4, p.y + z * 0.4);
          c.lineTo(p.x, p.y + z * 2); c.lineTo(p.x - z * 0.4, p.y + z * 0.4); c.lineTo(p.x - z * 2, p.y); c.lineTo(p.x - z * 0.4, p.y - z * 0.4); c.closePath(); c.fill();
          break;
        }
        case 'img': { // painted flash: pops to full size, then fades
          const z = p.size * (1.25 - 0.6 * k * k), w = z * 2, h = w * p.img.height / p.img.width;
          c.globalAlpha = Math.min(1, k * 1.8);
          c.save(); c.translate(p.x, p.y); c.rotate(p.rot); c.drawImage(p.img, -w / 2, -h / 2, w, h); c.restore();
          break;
        }
        default: { const z = p.size * (0.4 + k * 0.6); ell(c, p.x, p.y, z, z, p.color); }
      }
    }
    c.globalAlpha = 1;
  }
  function drawTexts(c) {
    for (const t of TEXTS) {
      const k = t.life / t.max, age = t.max - t.life;
      const pop = age < 0.16 ? 0.4 + 0.6 * easeOutBack(age / 0.16) + (t.big ? 0.25 : 0.15) * (1 - age / 0.16) : 1;
      const sz = t.size * pop;
      c.globalAlpha = Math.min(1, k * 2.2);
      c.font = `${sz.toFixed(1)}px "Lilita One", "Trebuchet MS", system-ui, sans-serif`;
      c.textAlign = 'center';
      c.lineJoin = 'round';
      c.lineWidth = t.big ? 6 : 4.5; c.strokeStyle = 'rgba(10,14,22,0.9)'; c.strokeText(t.s, t.x, t.y);
      c.fillStyle = t.color; c.fillText(t.s, t.x, t.y);
      if (t.big || t.size >= 20) { c.globalAlpha *= 0.5; c.fillStyle = '#ffffff'; c.fillText(t.s, t.x, t.y - sz * 0.06); }
    }
    c.globalAlpha = 1;
  }

  // ---------------------------------------------- element-flavoured bursts --
  const MONSTER_COL = { slime: '#7ee08a', imp: '#b07ad8', golem: '#a69a86', eliteGolem: '#c4a36a', eliteImp: '#d08aff', boss: '#7dfcd8' };
  const BURST_ART = { ember: 'fx-explosion', frost: 'fx-frostBurst', bramble: 'fx-splash', vesper: 'fx-vortex', sol: 'fx-starburst' };
  function elementBurst(kind, x, y, scale = 1) {
    const n = (v) => Math.max(1, Math.round(v * scale));
    const bi = ART.img[BURST_ART[kind]];
    if (bi) part(x, y, { kind: 'img', img: bi, size: 34 * scale, life: 0.32, max: 0.32, add: true, rot: (Math.random() - 0.5) * 0.6 });
    switch (kind) {
      case 'ember':
        burst(x, y, '#ffb347', n(8), 190 * scale, { kind: 'spark', life: 0.35, size: 2.5 });
        burst(x, y, '#ff6a2a', n(5), 90 * scale, { life: 0.5, size: 3.5, up: 50 });
        burst(x, y - 4, 'rgba(60,40,40,0.6)', n(2), 40, { add: false, life: 0.8, size: 6, up: 40 });
        break;
      case 'frost':
        burst(x, y, '#c8f4ff', n(7), 200 * scale, { kind: 'shard', life: 0.4, size: 3 });
        burst(x, y, '#ffffff', n(4), 60, { kind: 'star', life: 0.45, size: 2.2 });
        break;
      case 'bramble':
        burst(x, y, '#7cc36a', n(6), 140 * scale, { kind: 'leaf', add: false, life: 0.7, size: 3.5, drag: 0.8, grav: 120 });
        burst(x, y, '#c8ff8a', n(5), 120 * scale, { life: 0.35, size: 2.2 });
        break;
      case 'vesper':
        ring(x, y, 26 * scale, '#c59bff', 0.3, 3);
        burst(x, y, '#e9d6ff', n(6), 140 * scale, { kind: 'star', life: 0.5, size: 2.4 });
        break;
      case 'sol':
        burst(x, y, '#fff1a0', n(9), 240 * scale, { kind: 'spark', life: 0.3, size: 2.8 });
        ring(x, y, 22 * scale, '#ffe08a', 0.25, 3);
        break;
      default:
        burst(x, y, FX_COLORS[kind] || '#ffffff', n(7), 150 * scale, { kind: 'spark', life: 0.32, size: 2.5 });
    }
  }
  function chunks(x, y, color, n, speed, size = 6) {
    burst(x, y, color, n, speed, { kind: 'chunk', add: false, life: 1.1, size, grav: 520, up: 160, floor: 16, drag: 0.97 });
  }

  // ---------------------------------------------------------- characters --
  function drawWizardArt(c, p, t, opt, b) {
    const moving = p.moving;
    const ph = t + p.id * 1.7;
    const step = moving ? Math.sin(ph * 12) : 0;
    const cast0 = Math.min(1, (p.castT || 0) / 0.3);
    const hurtK = Math.min(1, (p.hurtT || 0) / 0.16), dashK = p.dashT > 0 ? 1 : 0;
    const breathe = Math.sin(ph * 2.4);
    const dir = b.flipped ? -1 : 1;
    const live = !opt.ghost && !opt.portrait;
    const mo = live ? motion('p' + p.id, p.x, p.y, t, null, p.hurtT || 0, dir) : null;
    // idle flourish: after standing still a while, a wizard twirls the staff and bounces on the toes
    let flourish = 0;
    if (mo && !moving && cast0 < 0.05) {
      const idle = t - mo.movedAt - 1.8 - (p.id % 3) * 0.6;
      const cyc = idle > 0 ? idle % 5.2 : 9;
      if (cyc < 1) flourish = Math.sin(cyc * Math.PI);
    }
    const cast = Math.max(cast0, flourish * 0.65);
    const bob = moving ? Math.abs(step) * 4.6 : flourish * 6;
    // footfalls kick up a little dust
    if (mo && moving && !fx.reduced) {
      const f = step > 0 ? 1 : -1;
      if (f !== mo.foot) { mo.foot = f; burst(p.x - dir * 4, p.y + 1, 'rgba(196,184,150,0.55)', 2, 26, { add: false, life: 0.38, size: 2.6, flat: true, up: 14 }); }
    }
    const turnK = mo ? mo.turn : 1;
    const sx = (1 + hurtK * 0.16 - cast * 0.05 + dashK * 0.14) * (0.18 + 0.82 * turnK);
    const sy = 1 - hurtK * 0.13 + cast * 0.08 - dashK * 0.12;
    const lean = (step * 0.05 + cast * 0.12 + dashK * 0.2 - (mo ? mo.recoil : 0) * 0.14) * dir;
    const rigA = { ph, step, mv: moving ? 1 : 0, cast, recoil: cast > 0.5 ? (1 - cast) : 0, trail: (moving ? 4.5 : 0) + dashK * 7, breathe };
    if (mo) mo.lift = bob;
    c.save();
    c.translate(p.x - (mo ? mo.recoil : 0) * 5 * dir, p.y);
    if (opt.scale) c.scale(opt.scale, opt.scale);
    if (!opt.portrait && opt.ringColor) { c.beginPath(); c.ellipse(0, 3, 29, 12, 0, 0, TAU); c.strokeStyle = opt.ringColor; c.lineWidth = 2.2; c.stroke(); }
    if (p.dashT > 0 && !opt.ghost) c.globalAlpha = 0.8;
    if (opt.ghost) c.globalAlpha = opt.ghost;
    c.translate(0, -bob);
    const wfl = mo ? mo.flash : 0;
    drawRig(c, b, wizardRig(rigA), 4, 6, sx, sy, lean * 0.6, b.white, opt.ghost ? 0 : wfl * 0.7 + cast0 * 0.2, dir);
    if (cast > 0.05 && !opt.ghost) {
      const h = HEROES[p.hero % 5];
      c.save(); c.globalCompositeOperation = 'lighter';
      glowRGB(c, dir * b.ww * 0.36, -b.hw * 0.66, 22 + cast * 16, hexRGB(h.color), 0.8 * cast);
      if (flourish > 0.3 && Math.random() < 0.3 * EMIT && !fx.reduced) part(p.x + dir * b.ww * 0.36 + (Math.random() - 0.5) * 16, p.y - bob - b.hw * 0.7, { kind: 'star', vy: -30, life: 0.6, max: 0.6, size: 2, color: h.light || '#fff2b8' });
      c.restore();
    }
    c.restore();
  }

  // ---- frame-animated wizards (tools/slice-heroes.py): one atlas per wizard, every pose anchored at the feet.
  // Each frame is baked like the old single painted wizard (form shading, bevel, rim light, projected shadow)
  // and drawn through the same mesh rig, so the cloak and head still sway between frames. Frames are baked
  // a few per render, only for wizards that are on screen. The painted single image (drawWizardArt) stays
  // as the fallback while an atlas is missing.
  const ANIM = {}, ANIM_RES = 2.2, ANIM_QUEUE = [];
  function bakeAnims() {
    const man = window.ART_MANIFEST || {};
    for (const h of HEROES) {
      const m = man['heroAnim-' + h.key], im = ART.img['heroAnim-' + h.key];
      if (!m || !im || !m.frames) continue;
      const idx = {}; m.frames.forEach((n, i) => { idx[n] = i; });
      ANIM[h.key] = { im, m, k: HERO_H / m.body, idx, baked: new Map(), bb: [], queued: false };
    }
  }
  /** tight box of one frame's opaque pixels, in cell pixels */
  function frameBox(A, i) {
    if (A.bb[i]) return A.bb[i];
    const { cw, ch, cols } = A.m, cv = mk(cw, ch), x = cv.getContext('2d', { willReadFrequently: true });
    x.drawImage(A.im, (i % cols) * cw, Math.floor(i / cols) * ch, cw, ch, 0, 0, cw, ch);
    const d = x.getImageData(0, 0, cw, ch).data;
    let x0 = cw, y0 = ch, x1 = 0, y1 = 0;
    for (let y = 0; y < ch; y++) for (let xx = 0; xx < cw; xx++) if (d[(y * cw + xx) * 4 + 3] > 8) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < x0) { x0 = 0; y0 = 0; x1 = cw - 1; y1 = ch - 1; }
    return (A.bb[i] = { x0, y0, x1: x1 + 1, y1: y1 + 1 });
  }
  function bakeFrame(A, i, flip) {
    const { cw, ch, cols, ax, ay } = A.m, k = A.k, bb = frameBox(A, i), pad = 6;
    const l = (ax - bb.x0) * k, r = (bb.x1 - ax) * k, up = (ay - bb.y0) * k, dn = Math.max(0, (bb.y1 - ay) * k);
    const w = l + r + pad * 2, h = up + dn + pad * 2, ox = pad + (flip ? r : l), oy = pad + up;
    const cv = mk(Math.ceil(w * ANIM_RES), Math.ceil(h * ANIM_RES)), x = cv.getContext('2d');
    x.scale(ANIM_RES, ANIM_RES); x.imageSmoothingQuality = 'high';
    x.translate(ox, oy); if (flip) x.scale(-1, 1);
    x.drawImage(A.im, (i % cols) * cw + bb.x0, Math.floor(i / cols) * ch + bb.y0, bb.x1 - bb.x0, bb.y1 - bb.y0, -l, -up, l + r, up + dn);
    const b = { c: cv, w, h, ox, oy, hw: HERO_H, ww: Math.max(l, r) * 2, flipped: flip, frame: i };
    volume(b, 1);
    // the projected shadow is blurred anyway, so it is kept at a third of the resolution
    const sc = mk(Math.ceil(cv.width / 3), Math.ceil(cv.height / 3)), sx = sc.getContext('2d');
    sx.filter = 'blur(1.5px)'; sx.drawImage(cv, 0, 0, sc.width, sc.height); sx.filter = 'none';
    sx.globalCompositeOperation = 'source-in'; sx.fillStyle = 'rgb(4,12,18)'; sx.fillRect(0, 0, sc.width, sc.height);
    b.cast = sc;
    b.white = silhouette(b, '#ffffff'); // hit-flash overlay, made now instead of on the first hit mid-fight
    return b;
  }
  function animFrame(A, i, flip) {
    const id = i * 2 + (flip ? 1 : 0);
    let b = A.baked.get(id);
    if (b) return b;
    if (!A.queued) { // first sight of this wizard: queue every frame, both facings
      A.queued = true;
      for (let j = 0; j < A.m.frames.length; j++) for (const f of [false, true]) if (!f || !NOFLIP(A.m.frames[j])) ANIM_QUEUE.push([A, j, f]);
    }
    const idle = A.idx.idle * 2 + (flip ? 1 : 0);
    if (!A.baked.has(idle)) A.baked.set(idle, bakeFrame(A, A.idx.idle, flip));
    if (i === A.idx.idle) return A.baked.get(idle);
    ANIM_QUEUE.unshift([A, i, flip]); // wanted now: bake it next
    return A.baked.get(idle);
  }
  function bakeQueued(n) {
    while (n > 0 && ANIM_QUEUE.length) {
      const [A, i, f] = ANIM_QUEUE.shift(), id = i * 2 + (f ? 1 : 0);
      if (A.baked.has(id)) continue;
      A.baked.set(id, bakeFrame(A, i, f)); n--;
    }
  }
  /**
   * Bake wizard animation frames ahead of time (loading screen, queue or match countdown), so the first sight
   * of a wizard mid-fight does not queue ~40 bakes that then run 2 per frame. Bakes until budgetMs has passed
   * (always at least one frame per call), frame by frame across the wizards (idle and steps first).
   * heroes: optional array of hero indices (0-4) to warm; default all five.
   * Returns true once every frame of those wizards is baked, false while art is loading or work remains.
   */
  function prewarm(budgetMs = 8, heroes) {
    if (!ART.actors) return false; // painted art still loading: call again later
    const list = [];
    for (const i of heroes && heroes.length ? heroes : [0, 1, 2, 3, 4]) { const A = ANIM[HEROES[((i | 0) % 5 + 5) % 5].key]; if (A && !list.includes(A)) list.push(A); }
    const t0 = performance.now();
    const n = list.reduce((m, A) => Math.max(m, A.m.frames.length), 0);
    for (let j = 0; j < n; j++) {
      for (const A of list) {
        if (j >= A.m.frames.length) continue;
        for (const f of [false, true]) {
          if (f && NOFLIP(A.m.frames[j])) continue;
          const id = j * 2 + (f ? 1 : 0);
          if (A.baked.has(id)) continue;
          A.baked.set(id, bakeFrame(A, j, f));
          if (performance.now() - t0 >= budgetMs) return false;
        }
      }
    }
    return true;
  }
  function animWhite(b) { return b.white || (b.white = silhouette(b, '#ffffff')); }
  // Engine pose codes -> frames. Only frames that show the same action for all five wizards are used:
  // the sheets' "item" cell is a potion for some wizards and a chest for others, and the "shield" cell only
  // fits Sol's ability, so neither is used. Healing and chests keep the normal frames plus their effects.
  //   1 spell -> cast, 2 ability -> swirl, 3 Ultimate -> gather (channel) then swirl, 4 flask -> cast, 6 kill -> victory
  const POSE_OF = [null, 'cast', 'ult', 'ult', 'cast', null, 'victory'];
  const ACTION_POSES = new Set(['cast', 'ult', 'victory', 'dash', 'hurt', 'channel', 'down']);
  // frames that form a real step cycle: they swap sharply and the rig does not add a stride on top
  const WALK = new Set(['stepA', 'stepB', 'idle', 'wS', 'wS2', 'wS3']);
  const NOFLIP = (n) => n[0] === 'w' || n === 'sideR' || n === 'sideL'; // drawn for one direction only
  const STRIDE = 30; // world units per step: the walk cycle follows the distance actually covered
  function wizardPose(p) {
    if (p.fallen) return 'down';
    if (p.pose && POSE_OF[p.pose]) return POSE_OF[p.pose];
    if (p.castT > 0) return 'cast';
    if (p.dashT > 0) return 'dash';
    if (p.hurtT > 0.04) return 'hurt';
    if (p.extracting > 0) return 'channel';
    return p.moving ? 'walk' : 'idle';
  }
  // Facing: each wizard keeps a body angle (screen space, 0 = right, PI/2 = toward the camera) that turns
  // toward where it walks or aims at a fixed speed. While it turns, the view comes from that angle (side,
  // three quarter, front, three quarter, side, back), so an about face passes through the views facing the
  // camera instead of flipping like a card. Walking uses the three quarter walk cycle in every direction
  // except up the screen, which shows the back.
  const TURN_SPEED = 17; // radians per second
  const wrapA = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  function viewOf(a) {
    const d = ((a * 180 / Math.PI) % 360 + 360) % 360;
    if (d < 22.5 || d >= 337.5) return ['sideR', 1];
    if (d < 67.5) return ['q', 1];
    if (d < 112.5) return ['front', 1];
    if (d < 157.5) return ['q', -1];
    if (d < 202.5) return ['sideL', -1];
    return ['back', Math.cos(a) < 0 ? -1 : 1];
  }
  function drawWizardAnim(c, p, t, opt, A) {
    let pose = opt.ghost ? 'dash' : wizardPose(p);
    const live = !opt.ghost && !opt.portrait && !p.fallen;
    const key = 'p' + p.id;
    const prev = live ? MOTION.get(key) : null;
    // walk phase: advance by the distance covered, so feet plant instead of sliding
    let wph = (t + p.id * 0.37) * 6.5;
    if (prev) {
      const dtm = Math.min(0.1, Math.max(0, t - (prev.vt != null ? prev.vt : t)));
      const d = prev.vx != null ? Math.hypot(p.x - prev.vx, p.y - prev.vy) : 0;
      if (dtm > 0) prev.vel = (prev.vel || 0) * 0.6 + Math.min(420, d / dtm) * 0.4;
      prev.wph = (prev.wph || 0) + (p.moving ? Math.max(prev.vel || 0, 90) * dtm / STRIDE : 0);
      prev.vx = p.x; prev.vy = p.y; prev.vt = t;
      wph = prev.wph;
    }
    const moving = p.moving && !p.fallen;
    const walkFrame = ['stepA', 'idle', 'stepB', 'idle'][Math.floor(wph * 2) % 4];
    // a quick spell or flask thrown on the move keeps the legs walking: turn toward the target and thrust
    // the staff (rig) instead of sliding along frozen in the standing cast pose
    const shotOnMove = pose === 'cast' && moving && !opt.ghost;
    if (shotOnMove) pose = 'walk';
    // the Ultimate gathers power for a moment, then releases
    if (prev) { if (p.pose === 3) { if (prev.ultAt == null) prev.ultAt = t; } else prev.ultAt = null; }
    if (pose === 'ult' && prev && p.pose === 3 && t - prev.ultAt < 0.26) pose = 'channel';
    const acting = ACTION_POSES.has(pose);
    if (prev && (acting || shotOnMove)) prev.fightUntil = t + 0.8;
    const fighting = acting || (prev && t < (prev.fightUntil || 0));
    const aim = p.aim != null ? p.aim : p.face || 0;
    const want = fighting ? aim : (p.face != null ? p.face : aim);
    let dir = Math.cos(want) < 0 ? -1 : 1, view = 'q';
    if (prev && !acting) {
      const dt = Math.min(0.1, Math.max(0, t - (prev.faT != null ? prev.faT : t)));
      let fa = prev.fa != null ? prev.fa : want, target = want;
      if (!moving && !fighting && t - prev.movedAt > 0.8) target = Math.cos(fa) >= 0 ? Math.PI / 4 : Math.PI * 3 / 4; // idle: face the camera
      let diff = wrapA(target - fa);
      if (Math.abs(diff) > 2.6) { // about face: go the way that passes the front view
        const way = Math.cos(fa) >= 0 ? 1 : -1;
        if (Math.sign(diff) !== way) diff -= Math.sign(diff) * 2 * Math.PI;
      }
      const step = TURN_SPEED * dt;
      fa = Math.abs(diff) <= step ? target : fa + Math.sign(diff) * step;
      prev.fa = wrapA(fa); prev.faT = t;
      [view, dir] = viewOf(prev.fa);
      if (moving) {
        // walking: one of 8 directions from the body angle (0 = east, 2 = south toward the camera)
        const sec = ((Math.round(prev.fa / (Math.PI / 4)) % 8) + 8) % 8;
        view = ['wE', 'q', 'wS', 'q', 'wW', 'wNW', 'wN', 'wNE'][sec];
        dir = sec === 3 || sec === 4 || sec === 5 ? -1 : sec === 2 || sec === 6 ? (prev.qdir || 1) : 1;
      }
      prev.qdir = dir;
    } else if (prev) {
      prev.fa = dir > 0 ? Math.PI / 4 : Math.PI * 3 / 4; prev.faT = t; prev.qdir = dir;
    } else if (!acting && !opt.portrait && Math.sin(want) < -0.6) view = 'back';
    const mo = live ? motion(key, p.x, p.y, t, null, p.hurtT || 0, dir) : null;
    const sCycle = ['wS', 'wS2', 'wS3', 'wS2'][Math.floor(wph * 2) % 4];
    if (pose === 'walk') pose = view === 'q' ? walkFrame : view === 'wS' ? sCycle : view;
    else if (!acting && view !== 'q') pose = view; // front, side and back views are single frames: the rig walks them
    const i = A.idx[pose] != null ? A.idx[pose] : A.idx.idle;
    const b = animFrame(A, i, NOFLIP(pose) ? false : dir < 0);
    // pose changes: blend from the last frame (not between walk steps, which should snap), and give actions
    // a quick stretch so they land
    if (mo && mo.curB !== b) {
      const cyc = moving && WALK.has(pose) && WALK.has(mo.pose || '');
      mo.prevB = mo.curB && !cyc ? mo.curB : null; mo.swapT = t;
      if (acting && mo.pose !== pose) mo.popT = t;
      mo.curB = b; mo.pose = pose;
    }
    const ph = t + p.id * 1.7;
    const stepWave = moving ? Math.sin(wph * Math.PI) : 0; // alternates every step
    const bob = moving ? Math.abs(Math.sin(wph * Math.PI)) * 3.4 : 0;
    // footfalls kick up a little dust
    if (mo && moving && !fx.reduced) {
      const f = Math.floor(wph) % 2 ? 1 : -1;
      if (f !== mo.foot) { mo.foot = f; burst(p.x - dir * 4, p.y + 1, 'rgba(196,184,150,0.55)', 2, 26, { add: false, life: 0.38, size: 2.6, flat: true, up: 14 }); }
    }
    const hurtK = Math.min(1, (p.hurtT || 0) / 0.16), dashK = p.dashT > 0 ? 1 : 0;
    const pop = mo ? Math.max(0, 1 - (t - (mo.popT || -9)) / 0.2) : 0;
    const popS = Math.sin(pop * Math.PI); // up and back down
    const breathe = moving || acting ? 0 : Math.sin(ph * 2.4) * 0.018;
    const sx = 1 + hurtK * 0.12 - popS * 0.05 + dashK * 0.1 - breathe * 0.5;
    const sy = 1 - hurtK * 0.1 + popS * 0.07 - dashK * 0.08 + breathe;
    const fwd = view === 'q' || view === 'sideR' || view === 'sideL' || view === 'wE' || view === 'wW' ? 1 : 0;
    const lean = ((moving ? 0.05 * fwd : 0) + stepWave * 0.03 + dashK * 0.16 + popS * 0.05 - (mo ? mo.recoil : 0) * 0.12) * dir;
    const rigA = { ph, step: moving && !WALK.has(pose) && !acting ? stepWave * 0.8 : 0, mv: moving ? 1 : 0, cast: shotOnMove ? Math.min(1, (p.castT || 0) / 0.16) * 0.8 : 0, recoil: 0, trail: (moving ? 3 : 0) + dashK * 6, breathe: Math.sin(ph * 2.4) };
    if (mo) mo.lift = bob + dashK * 8;
    const rig = wizardRig(rigA), fl = mo && !opt.ghost ? mo.flash : 0;
    c.save();
    c.translate(p.x - (mo ? mo.recoil : 0) * 4 * dir, p.y);
    if (opt.scale) c.scale(opt.scale, opt.scale);
    if (!opt.portrait && opt.ringColor) { c.beginPath(); c.ellipse(0, 3, 29, 12, 0, 0, TAU); c.strokeStyle = opt.ringColor; c.lineWidth = 2.2; c.stroke(); }
    if (p.dashT > 0 && !opt.ghost) c.globalAlpha = 0.85;
    if (opt.ghost) c.globalAlpha = opt.ghost;
    if (opt.alpha != null) c.globalAlpha *= opt.alpha;
    c.translate(0, -bob);
    drawRig(c, b, rig, 4, 6, sx, sy, lean, fl > 0.02 ? animWhite(b) : null, fl * 0.7, dir);
    const blend = mo && mo.prevB ? 1 - (t - mo.swapT) / 0.08 : 0;
    if (blend > 0) {
      c.globalAlpha *= blend;
      const pb = mo.prevB;
      drawRig(c, pb, rig, 4, 6, sx, sy, lean, null, 0, pb.flipped ? -1 : 1);
    }
    c.restore();
  }

  function drawWizard(c, p, t, opt = {}) {
    const h = HEROES[p.hero % 5];
    if (ANIM[h.key] && !DEBUG.flatWizards) return drawWizardAnim(c, p, t, opt, ANIM[h.key]);
    {
      const aimA = p.aim != null ? p.aim : p.face || 0;
      const left = Math.cos(aimA) < 0;
      const hb = ART.baked['hero-' + h.key + (left ? 'L' : 'R')];
      if (hb) { hb.flipped = left; return drawWizardArt(c, p, t, opt, hb); }
    }
    const moving = p.moving;
    const walk = moving ? Math.sin(t * 11 + p.id * 2) : 0;
    const bob = moving ? Math.abs(walk) * 2.5 : Math.sin(t * 2.4 + p.id) * 0.8;
    const aim = p.aim != null ? p.aim : p.face || 0;
    const flip = Math.cos(aim) < 0 ? -1 : 1;
    const cast = Math.min(1, (p.castT || 0) / 0.3);
    c.save();
    c.translate(p.x, p.y);
    if (opt.scale) c.scale(opt.scale, opt.scale);
    if (!opt.portrait) {
      ell(c, 0, 3, 20, 8, 'rgba(5,15,20,0.55)');
      if (opt.ringColor) { c.beginPath(); c.ellipse(0, 3, 24, 10, 0, 0, TAU); c.strokeStyle = opt.ringColor; c.lineWidth = 2.2; c.stroke(); }
    }
    if (p.dashT > 0 && !opt.ghost) c.globalAlpha = 0.75;
    if (opt.ghost) c.globalAlpha = opt.ghost;
    // squash & stretch (anchored at the feet): hurt squashes, casting and dashing stretch, idle breathes
    const hurtK = Math.min(1, (p.hurtT || 0) / 0.16), castK = cast, dashK = p.dashT > 0 ? 1 : 0;
    const breathe = moving ? Math.abs(walk) * 0.05 : Math.sin(t * 2.4 + p.id) * 0.025;
    const sx = 1 + hurtK * 0.2 - castK * 0.05 + dashK * 0.18 - breathe * 0.5;
    const sy = 1 - hurtK * 0.16 + castK * 0.08 - dashK * 0.14 + breathe;
    c.scale(flip * sx, sy);
    c.translate(0, -bob);
    const robe = h.dark, accent = h.color, light = h.light;
    const skin = '#f0c9a0';
    // feet
    ell(c, -7 + walk * 3, 0, 6, 3.6, '#262a33'); ell(c, 8 - walk * 3, 0, 6, 3.6, '#262a33');
    switch (h.key) {
      case 'ember': {
        // short flared robe + cape
        poly(c, [[-14, -30], [12, -30], [20, -2], [-20, -2]], robe, '#2a1414', 1.6);
        poly(c, [[-14, -30], [-2, -30], [-6, -2], [-20, -2]], accent);
        poly(c, [[-12, -30], [-26, -6], [-18, -4], [-8, -24]], '#c2402f', '#2a1414', 1.2);
        line(c, [[-14, -14], [14, -14]], '#ffd08a', 3);
        // head + flame hair
        ell(c, 0, -40, 13, 12, skin);
        const fl = Math.sin(t * 14 + p.id) * 2;
        poly(c, [[-14, -42], [-18, -58 + fl], [-8, -52], [-4, -68 - fl], [4, -54], [12, -66 + fl], [14, -44], [6, -50], [-6, -48]], '#ff7a3a', '#7a2214', 1.3);
        poly(c, [[-8, -50], [-4, -62 - fl], [2, -52], [8, -60 + fl], [10, -46]], '#ffd27a');
        ell(c, 5, -40, 2, 2.6, '#1d1a22'); ell(c, -3, -40, 2, 2.6, '#1d1a22');
        line(c, [[1, -34], [4, -33]], '#a0503a', 1.4);
        // staff with flame
        const sa = -0.4 - cast * 0.9;
        c.save(); c.translate(12, -22); c.rotate(sa);
        line(c, [[0, 14], [0, -26]], '#5d3a22', 3.4);
        glow(c, 0, -30, 16, 'rgba(255,140,60,0.7)');
        poly(c, [[-5, -26], [0, -40 - fl], [5, -26]], '#ffb24a');
        c.restore();
        break;
      }
      case 'frost': {
        // tall long robe + crystal hood
        poly(c, [[-12, -34], [12, -34], [18, 0], [-18, 0]], robe, '#132238', 1.6);
        poly(c, [[2, -34], [12, -34], [18, 0], [6, 0]], '#4f86c4');
        line(c, [[-16, -4], [16, -4]], '#cdefff', 3);
        poly(c, [[-12, -32], [0, -26], [12, -32], [0, -20]], '#e6fbff', '#5a8ab8', 1);
        ell(c, 0, -42, 12, 11.5, skin);
        poly(c, [[-15, -38], [-12, -56], [0, -78], [12, -56], [15, -38], [8, -50], [-8, -50]], '#cfefff', '#3d6a98', 1.5);
        poly(c, [[0, -78], [12, -56], [15, -38], [6, -48]], '#8fc8ec');
        ell(c, 5, -41, 2, 2.6, '#1d2a3a'); ell(c, -3, -41, 2, 2.6, '#1d2a3a');
        // crystal staff
        c.save(); c.translate(13, -20); c.rotate(-0.25 - cast * 0.9);
        line(c, [[0, 18], [0, -30]], '#b9d6e8', 3);
        poly(c, [[0, -48], [-6, -36], [0, -28], [6, -36]], '#bff4ff', '#4f8fb8', 1);
        glow(c, 0, -38, 16, 'rgba(160,235,255,0.6)');
        c.restore();
        break;
      }
      case 'bramble': {
        // wide stout robe + leafy cloak + big mushroom hat
        poly(c, [[-16, -28], [16, -28], [22, -1], [-22, -1]], robe, '#13301e', 1.6);
        for (let i = 0; i < 5; i++) poly(c, [[-20 + i * 9, -4], [-15 + i * 9, -16], [-11 + i * 9, -4]], i % 2 ? '#5aa35d' : '#7cc36a');
        line(c, [[-18, -14], [18, -14]], '#c9a86a', 3);
        // satchel
        ell(c, -14, -12, 6, 7, '#8a6a3a');
        ell(c, 0, -38, 13, 12, '#e8c196');
        ell(c, 5, -38, 2, 2.6, '#1c2a1c'); ell(c, -3, -38, 2, 2.6, '#1c2a1c');
        c.beginPath(); c.moveTo(-26, -44); c.bezierCurveTo(-24, -72, 24, -72, 26, -44); c.quadraticCurveTo(0, -38, -26, -44);
        c.fillStyle = '#8a3f2e'; c.fill(); c.strokeStyle = '#3a1810'; c.lineWidth = 1.6; c.stroke();
        for (const [dx, dy, r] of [[-12, -56, 4], [6, -62, 3.4], [16, -50, 3]]) ell(c, dx, dy, r, r * 0.75, '#ffe6c8');
        line(c, [[-18, -46], [-26, -40]], '#6fbf5a', 3);
        // gnarled staff with seed bulb
        c.save(); c.translate(15, -18); c.rotate(-0.15 - cast * 0.8);
        line(c, [[0, 18], [2, -6], [-2, -18], [1, -30]], '#6a4a2a', 3.6);
        ell(c, 1, -34, 6, 6, '#a8eb6a'); glow(c, 1, -34, 14, 'rgba(170,240,110,0.55)');
        c.restore();
        break;
      }
      case 'vesper': {
        // slim hooded figure, star mantle, floating orb
        poly(c, [[-10, -34], [10, -34], [14, -2], [-14, -2]], '#2c2048', '#120b24', 1.6);
        poly(c, [[-14, -34], [14, -34], [20, -16], [0, -10], [-20, -16]], robe, '#120b24', 1.2);
        for (const [sx, sy] of [[-8, -24], [6, -20], [-2, -14], [10, -28]]) ell(c, sx, sy, 1.2, 1.2, '#f0e2ff');
        ell(c, 0, -42, 11, 11, '#d9b8a8');
        // hood
        c.beginPath(); c.moveTo(-14, -34); c.quadraticCurveTo(-16, -60, 2, -62); c.quadraticCurveTo(16, -58, 22, -44); c.quadraticCurveTo(14, -50, 12, -36); c.closePath();
        c.fillStyle = robe; c.fill(); c.strokeStyle = '#120b24'; c.lineWidth = 1.5; c.stroke();
        ell(c, 4, -41, 2.2, 1.6, '#c59bff'); ell(c, -3, -41, 2.2, 1.6, '#c59bff');
        // floating orb + crescent
        const oy = -46 + Math.sin(t * 3 + p.id) * 4;
        glow(c, 22, oy, 18, 'rgba(197,155,255,0.7)');
        ell(c, 22, oy, 5.5, 5.5, '#e9d6ff');
        c.beginPath(); c.arc(22, oy, 9 + cast * 4, -1.2, 1.2); c.strokeStyle = '#c59bff'; c.lineWidth = 1.6; c.stroke();
        break;
      }
      case 'sol': {
        // armored robe, sun halo, shield + lance
        poly(c, [[-15, -32], [15, -32], [19, -1], [-19, -1]], '#f3e3b8', '#5a3e18', 1.6);
        poly(c, [[-15, -32], [15, -32], [13, -18], [-13, -18]], robe);
        line(c, [[-17, -8], [17, -8]], '#d4a640', 3);
        // halo
        c.save(); c.translate(0, -44); c.rotate(t * 0.6);
        for (let i = 0; i < 10; i++) { const a = (i / 10) * TAU; poly(c, [[Math.cos(a) * 15, Math.sin(a) * 15], [Math.cos(a + 0.15) * 22, Math.sin(a + 0.15) * 22], [Math.cos(a + 0.3) * 15, Math.sin(a + 0.3) * 15]], '#ffd166'); }
        c.restore();
        glow(c, 0, -44, 26, 'rgba(255,220,120,0.35)');
        ell(c, 0, -44, 12, 11.5, '#e6b890');
        ell(c, 0, -52, 13, 5, '#ffe08a');
        ell(c, 5, -43, 2, 2.6, '#2a1d10'); ell(c, -3, -43, 2, 2.6, '#2a1d10');
        // shield
        poly(c, [[-24, -28], [-12, -30], [-11, -12], [-18, -4], [-25, -12]], '#d4a640', '#5a3e18', 1.4);
        ell(c, -18, -18, 3.4, 3.4, '#fff4c9');
        // lance
        c.save(); c.translate(13, -20); c.rotate(-0.6 - cast * 0.7);
        line(c, [[0, 16], [0, -34]], '#c6a15a', 3);
        poly(c, [[0, -46], [-4, -34], [4, -34]], '#fff4c9', '#a07a30', 1);
        c.restore();
        break;
      }
    }
    c.restore();
  }

  // per-entity motion tracker for sprite walk cycles (snapshots carry no velocity for monsters)
  // per-entity motion tracker (snapshots carry no monster velocity): speed, last state, attack lunge
  const MOTION = new Map();
  function motion(id, x, y, t, state, hurt, dir) {
    let mo = MOTION.get(id);
    if (!mo) { mo = { x, y, sp: 0, seen: t, state, lunge: -9, hurt: 0, flashAt: -9, flash: 0, dir, turnT: -9, movedAt: t, lift: 0, foot: 0 }; MOTION.set(id, mo); }
    const d = Math.hypot(x - mo.x, y - mo.y);
    mo.sp = mo.sp * 0.8 + Math.min(1, d / 2.5) * 0.2;
    if (d > 0.4 || state === 'windup') mo.movedAt = t;
    if (dir && mo.dir && dir !== mo.dir) mo.turnT = t;
    if (dir) mo.dir = dir;
    if (mo.state === 'windup' && state !== 'windup') mo.lunge = t;
    if (hurt != null) {
      if (hurt > (mo.hurt || 0) + 0.01 && t - (mo.flashAt || -9) > 0.14) mo.flashAt = t;
      mo.hurt = hurt;
    }
    mo.flash = Math.max(0, 1 - (t - (mo.flashAt || -9)) / 0.09);
    mo.turn = Math.min(1, (t - mo.turnT) / 0.16);
    mo.recoil = Math.max(0, 1 - (t - (mo.flashAt || -9)) / 0.16);
    mo.x = x; mo.y = y; mo.seen = t; mo.state = state;
    if (MOTION.size > 200) for (const [k, v] of MOTION) if (t - v.seen > 2) MOTION.delete(k);
    return mo;
  }
  // Defeated wizards stay down for a moment (frame-animated wizards only), then fade.
  const FALLEN = [], LAST_WIZ = new Map();
  function trackFallen(players, t) {
    for (const p of players) {
      const was = LAST_WIZ.get(p.id);
      if (was && was.alive && !p.alive && ANIM[HEROES[p.hero % 5].key] && was.x != null) FALLEN.push({ p: Object.assign({}, was, { fallen: true, moving: false, pose: 0, castT: 0, dashT: 0, hurtT: 0 }), t0: t });
      LAST_WIZ.set(p.id, { ...p });
    }
    while (FALLEN.length > 8) FALLEN.shift();
  }
  // Death dissolve: monsters that vanish from the snapshot flash white, swell and sink away.
  const CORPSES = [];
  const LAST_MON = new Map();
  function trackDeaths(monsters, t) {
    const seen = new Set();
    for (const m of monsters) {
      if (!m.alive) continue;
      seen.add(m.id);
      LAST_MON.set(m.id, { kind: m.kind === 'boss' && m.wardBroken ? 'bossBroken' : m.kind, x: m.x, y: m.y, face: m.face, t });
    }
    for (const [id, m] of LAST_MON) {
      if (seen.has(id)) continue;
      LAST_MON.delete(id);
      if (t - m.t < 0.5 && CORPSES.length < 24) {
        const b = ART.baked[m.kind + (Math.cos(m.face || 0) < 0 ? 'L' : 'R')];
        if (b) CORPSES.push({ b, x: m.x, y: m.y, t0: t, dur: m.kind.startsWith('boss') ? 1.6 : 0.55 });
      }
    }
  }
  function drawCorpse(c, k, t) {
    const q = (t - k.t0) / k.dur;
    if (q >= 1) return false;
    c.save(); c.translate(k.x, k.y);
    c.globalAlpha = 1 - q;
    const sw = 1 + q * 0.35, sh = 1 - q * 0.55;
    drawWarped(c, k.b, (h) => ({ dx: Math.sin(h * 20 + t * 30) * q * 6 * h, s: 1 + q * h * 0.4 }), sw, sh, 0, k.b.white, 1 - q * 0.5);
    c.restore();
    return true;
  }
  const SIGILS = [['sigilFlame', '#ff8a4c'], ['sigilFrost', '#8eeaff'], ['sigilLeaf', '#b4f06e'], ['sigilStar', '#ffe08a']];
  const BOSS_FX = new Map(); // id -> {broken}
  function drawSigils(c, m, t, b, front) {
    const RH = b.ringH || b.hw;
    const cy = -RH * 0.64, rx = RH * 0.46, ry = RH * 0.13;
    const size = RH * 0.17 * (m.enraged ? 1.08 : 1);
    for (let i = 0; i < 4; i++) {
      const a = t * 0.9 + (i / 4) * TAU;
      const isFront = Math.sin(a) > 0;
      if (isFront !== front) continue;
      const sp = ART.sig && ART.sig[SIGILS[i][0]]; if (!sp) continue;
      const x = Math.cos(a) * rx, y = cy + Math.sin(a) * ry - Math.sin(t * 2 + i) * 4;
      const k = 0.82 + 0.18 * Math.sin(a); // depth scale
      c.save(); c.globalCompositeOperation = 'lighter'; glow(c, x, y, size * 0.9 * k, hexA(SIGILS[i][1], 0.45)); c.restore();
      c.drawImage(sp, x - size * k / 2, y - size * k / 2, size * k, size * k);
    }
  }
  const MON_IDLE = { slime: 3.1, imp: 4.2, eliteImp: 5, golem: 5.4, eliteGolem: 6, boss: 8 };
  function drawMonsterArt(c, m, t, b) {
    const hurtK = Math.min(1, (m.hurtT || 0) / 0.16);
    const wind = m.state === 'windup' ? m.windup || 0 : 0;
    const dir = Math.cos(m.face || 0) < 0 ? -1 : 1;
    const mo = motion('m' + m.id, m.x, m.y, t, m.state, m.hurtT || 0, dir);
    const mv = mo.sp;
    const ph = t + m.id * 1.37;
    const lungeK = Math.max(0, 1 - (t - mo.lunge) / 0.22);
    let sx = 1, sy = 1, rot = 0, lift = 0, dx = 0;
    // idle moves: a creature left alone for a moment does something in character (period per kind, MON_IDLE)
    let act = 0, actQ = 9;
    if (m.state !== 'windup' && mv < 0.15) {
      const idle = t - mo.movedAt - 1.2 - (m.id % 4) * 0.45, per = MON_IDLE[m.kind] || 5;
      actQ = idle > 0 ? (idle % per) / 0.9 : 9;
      if (actQ < 1) act = Math.sin(actQ * Math.PI);
    }
    switch (m.kind) {
      case 'slime': { // jelly: hop while moving, wobble wave, swell before the lunge
        const hop = Math.abs(Math.sin(ph * 7)) * mv;
        // idle: crouch, big bounce, splat on landing
        const crouch = actQ < 1 ? Math.max(0, Math.sin(Math.min(1, actQ * 3) * Math.PI)) * (actQ < 0.34 ? 1 : 0) : 0;
        const jump = actQ < 1 && actQ > 0.25 ? Math.sin(((actQ - 0.25) / 0.75) * Math.PI) : 0;
        sx = 1 + Math.sin(ph * 6) * 0.06 * (1 - mv) + wind * 0.25 - hop * 0.1 + crouch * 0.22 - jump * 0.12; sy = 1 / sx; lift = hop * 12 + jump * 22;
        if (mo.jump > 0.2 && jump <= 0.05 && !fx.reduced) ring(m.x, m.y, 26, 'rgba(150,230,140,0.6)', 0.35, 3);
        mo.jump = jump;
        break;
      }
      case 'imp': case 'eliteImp': { // hover + wingbeat: the wing band widens and narrows
        const fast = m.kind === 'imp';
        lift = 6 + Math.sin(ph * (fast ? 7 : 4.5)) * 4;
        const flap = Math.sin(ph * (fast ? 16 : 10));
        rot = Math.sin(ph * 2.2) * 0.04 + mv * 0.1 * dir;
        sx = 1 + wind * 0.12; sy = 1 + wind * 0.12;
        // idle: a playful swoop out and back with a barrel tilt
        dx = act * 16 * dir; lift += act * 10; rot += act * 0.35 * dir;
        break;
      }
      case 'golem': case 'eliteGolem': { // heavy stomp: body rocks, fists swing, feet shuffle
        const step = Math.sin(ph * 5);
        rot = step * 0.05 * mv - wind * 0.12;
        lift = Math.abs(step) * 3 * mv;
        sy = 1 + Math.sin(ph * 1.7) * 0.015 + wind * 0.1; sx = 1 - wind * 0.04;
        if (mv > 0.3 && !fx.reduced) { const f = step > 0 ? 1 : -1; if (f !== mo.foot) { mo.foot = f; burst(m.x + f * b.ww * 0.18, m.y + 2, 'rgba(170,158,130,0.55)', 3, 40, { add: false, life: 0.45, size: 3.4, flat: true, up: 10 }); } }
        // idle: rear back and slam the ground
        if (actQ < 1) { const up = actQ < 0.6 ? Math.sin((actQ / 0.6) * Math.PI / 2) : Math.max(0, 1 - (actQ - 0.6) / 0.12); sy *= 1 + up * 0.07; rot -= up * 0.08 * dir; }
        if (actQ < 0.66) mo.slam = false;
        else if (actQ < 1 && !mo.slam) { mo.slam = true; if (!fx.reduced) { ring(m.x, m.y, b.ww * 0.55, 'rgba(200,180,130,0.7)', 0.4, 4); chunks(m.x + dir * b.ww * 0.3, m.y, '#8a8070', 5, 120, 4); } }
        break;
      }
      default: { // boss: slow breathing, roots and moss sway, lumbering stride, rears up on windup
        const step = Math.sin(ph * 3);
        sy = 1 + Math.sin(ph * 1.6) * 0.02 + wind * 0.08; sx = 1 - wind * 0.03;
        rot = step * 0.025 * mv - wind * 0.07;
        if (mv > 0.3 && !fx.reduced) { const f = step > 0 ? 1 : -1; if (f !== mo.foot) { mo.foot = f; burst(m.x + f * b.ww * 0.14, m.y + 4, 'rgba(150,140,120,0.55)', 5, 60, { add: false, life: 0.6, size: 5, flat: true, up: 12 }); } }
        // idle: the Warden rears up, looming over the arena, then settles
        sy *= 1 + act * 0.06; rot -= act * 0.04 * dir;
      }
    }
    const hk = mo.flash * (m.kind === 'boss' ? 0.4 : 1);
    sx *= 1 + hk * 0.12; sy *= 1 - hk * 0.1;
    sx *= 0.18 + 0.82 * mo.turn;                                     // turning around reads as a quick spin
    dx += dir * lungeK * (m.kind === 'boss' ? 22 : 12) - dir * mo.recoil * (m.kind === 'boss' ? 2 : 7);
    rot -= dir * mo.recoil * 0.12;
    mo.lift = lift; mo.dx = dx;
    c.save();
    c.translate(m.x + dx, m.y);
    const isBoss = m.kind === 'boss';
    if (isBoss) {
      const fxs = BOSS_FX.get(m.id) || { broken: m.wardBroken };
      if (m.wardBroken && !fxs.broken) { // the ward shatters: each sigil bursts in its element colour
        for (let i = 0; i < 4; i++) { const a = t * 0.9 + (i / 4) * TAU; burst(m.x + Math.cos(a) * (b.ringH || b.hw) * 0.46, m.y - (b.ringH || b.hw) * 0.64 + Math.sin(a) * (b.ringH || b.hw) * 0.13, SIGILS[i][1], 22, 260); }
        addShake(0.5); flash(0.4, '#ffffff');
      }
      fxs.broken = m.wardBroken; BOSS_FX.set(m.id, fxs);
      if (!m.wardBroken) {
        c.save(); c.globalCompositeOperation = 'lighter';
        const RH = b.ringH || b.hw;
        glowRGB(c, 0, -RH * 0.5, RH * 0.62, '170,150,255', 0.2 + Math.sin(t * 3) * 0.05);
        c.beginPath(); c.ellipse(0, -RH * 0.64, RH * 0.46, RH * 0.13, 0, 0, TAU);
        c.strokeStyle = 'rgba(255,230,170,0.35)'; c.lineWidth = 2; c.stroke();
        c.restore();
        drawSigils(c, m, t, b, false);
      }
    }
    if (m.enraged) { c.save(); c.globalCompositeOperation = 'lighter'; glowRGB(c, 0, -b.hw * 0.42, b.hw * 0.5, '255,70,50', 0.22 + Math.sin(t * 8) * 0.08); c.restore(); }
    c.save();
    c.translate(0, -lift);
    const fl = mo.flash * (m.kind === 'boss' ? 0.45 : m.kind.startsWith('elite') ? 0.55 : 0.75);
    const over = fl > 0.02 ? b.white : wind > 0.05 || m.enraged ? b.red : null;
    const overA = fl > 0.02 ? fl : wind > 0.05 ? wind * 0.4 * (0.7 + 0.3 * Math.sin(t * 30)) : m.enraged ? 0.12 + Math.sin(t * 6) * 0.06 : 0;
    const mk2 = isBoss ? 'boss' : m.kind, mesh = MESH[mk2] || [6, 7];
    const rigA = { ph, step: Math.sin(ph * (m.kind === 'slime' ? 7 : isBoss ? 3 : 5)), mv, wind, lunge: lungeK, flap: Math.sin(ph * (m.kind === 'imp' ? 16 : 10)) };
    const rigF = monsterRig(mk2, rigA);
    drawRig(c, b, rigF, mesh[0], mesh[1], sx, sy, rot * 0.5, over, overA, dir);
    const blend = mo.prevB && mo.curB === b ? 1 - (t - mo.swapT) / 0.1 : 0;
    if (blend > 0) { c.globalAlpha *= blend; drawRig(c, mo.prevB, rigF, mesh[0], mesh[1], sx, sy, rot * 0.5, null, 0, dir); }
    c.restore();
    if (isBoss && !m.wardBroken) drawSigils(c, m, t, b, true);
    if (isBoss && m.staggerT > 0) for (let i = 0; i < 3; i++) { const a = t * 6 + (i / 3) * TAU; ell(c, Math.cos(a) * 28, -b.hw * 0.78 + Math.sin(a) * 7, 3.5, 3.5, '#fff6a0'); }
    c.restore();
  }

  // Monsters turn like the wizards: a body angle eases toward where they face, and the view follows it
  // (side, front, side, back), so they turn around through the front instead of flipping like a card.
  function monsterView(m, t) {
    const k = m.kind === 'bossBroken' ? 'boss' : m.kind;
    if (!ART.baked[`mv:${k}:front`]) return null;
    const mo = MOTION.get('m' + m.id), target = m.face || 0;
    let fa = target;
    if (mo) {
      fa = mo.fa != null ? mo.fa : target;
      const dt = Math.min(0.1, Math.max(0, t - (mo.faT || t)));
      let diff = wrapA(target - fa);
      if (Math.abs(diff) > 2.6) { const way = Math.cos(fa) >= 0 ? 1 : -1; if (Math.sign(diff) !== way) diff -= Math.sign(diff) * 2 * Math.PI; }
      const step = (k === 'boss' || k.startsWith('elite') ? 7 : 10) * dt;
      fa = wrapA(Math.abs(diff) <= step ? target : fa + Math.sign(diff) * step);
      mo.fa = fa; mo.faT = t;
    }
    const d = ((fa * 180 / Math.PI) % 360 + 360) % 360;
    const v = d < 45 || d >= 315 ? 'sideR' : d < 135 ? 'front' : d < 225 ? 'sideL' : 'back';
    const b = ART.baked[`mv:${k}:${v}`];
    if (mo && b && mo.curB !== b) { if (mo.curB) { mo.prevB = mo.curB; mo.swapT = t; } mo.curB = b; }
    return b;
  }

  function drawMonster(c, m, t) {
    const viewB = monsterView(m, t);
    if (viewB) return drawMonsterArt(c, m, t, viewB);
    const artB = ART.baked[(m.kind === 'boss' && (m.wardBroken || ART.sig) ? 'bossBroken' : m.kind) + (Math.cos(m.face || 0) < 0 ? 'L' : 'R')];
    if (artB) return drawMonsterArt(c, m, t, artB);
    const hurt = m.hurtT > 0;
    c.save();
    c.translate(m.x, m.y);
    const wind = m.state === 'windup' ? m.windup : 0;
    const flip = Math.cos(m.face || 0) < 0 ? -1 : 1;
    switch (m.kind) {
      case 'dummy': { // training dummy: a straw sack on a post, wobbling when struck
        const wob = Math.sin(t * 22) * m.hurtT * 0.9;
        ell(c, 0, 4, 18, 6, 'rgba(5,15,20,0.5)');
        c.rotate(wob);
        c.fillStyle = '#5a3a1e'; c.fillRect(-3.5, -50, 7, 54);
        c.fillStyle = '#6e4825'; c.fillRect(-22, -44, 44, 6);
        ell(c, 0, -30, 15, 19, '#c9a868'); ell(c, -4, -36, 8, 9, 'rgba(255,240,200,0.35)');
        c.strokeStyle = '#7a5a2c'; c.lineWidth = 1.5; c.beginPath(); c.ellipse(0, -30, 15, 19, 0, 0, Math.PI * 2); c.stroke();
        ell(c, 0, -29, 9, 9, '#c0392b'); ell(c, 0, -29, 6, 6, '#f3e7d0'); ell(c, 0, -29, 3, 3, '#c0392b');
        ell(c, 0, -55, 10, 9, '#c9a868'); c.beginPath(); c.ellipse(0, -55, 10, 9, 0, 0, Math.PI * 2); c.stroke();
        c.strokeStyle = '#8a6a34'; c.beginPath(); c.moveTo(-14, -12); c.lineTo(14, -12); c.stroke();
        break;
      }
      case 'slime': {
        const sq = wind ? 1 + wind * 0.35 : 1 + Math.sin(t * 6 + m.id) * 0.08;
        ell(c, 0, 4, 20, 7, 'rgba(5,15,20,0.5)');
        c.scale(sq, 1 / sq);
        ell(c, 0, -12, 21, 18, 'rgba(110,200,110,0.9)');
        ell(c, -6, -18, 10, 7, 'rgba(210,255,200,0.6)');
        ell(c, 0, -10, 9, 7, 'rgba(60,140,70,0.6)');
        ell(c, -6, -14, 2.6, 3.4, '#123020'); ell(c, 6, -14, 2.6, 3.4, '#123020');
        break;
      }
      case 'imp': {
        const hover = Math.sin(t * 7 + m.id) * 3;
        ell(c, 0, 4, 14, 5, 'rgba(5,15,20,0.5)');
        c.translate(0, -18 + hover); c.scale(flip, 1);
        const flap = Math.sin(t * 20 + m.id) * 0.5;
        for (const s of [-1, 1]) poly(c, [[s * 6, -4], [s * (24 + flap * 6), -16 - flap * 6], [s * 20, 2], [s * 10, 4]], '#6a2c6e', '#2a0e2c', 1);
        ell(c, 0, 0, 11, 12, '#a04aa0');
        poly(c, [[-8, -8], [-12, -20], [-3, -10]], '#d9a0e0'); poly(c, [[8, -8], [12, -20], [3, -10]], '#d9a0e0');
        ell(c, 4, -2, 2.6, 2.2, '#ffe86a'); ell(c, -3, -2, 2.6, 2.2, '#ffe86a');
        if (wind) glow(c, 12, 0, 18 + wind * 10, 'rgba(255,110,170,0.8)');
        break;
      }
      case 'golem': case 'eliteGolem': {
        const s = m.kind === 'eliteGolem' ? 1.45 : 1;
        ell(c, 0, 4, 28 * s, 9 * s, 'rgba(5,15,20,0.55)');
        c.scale(s * flip, s);
        const lift = wind * 10;
        poly(c, [[-18, 0], [-22, -30], [-10, -44], [12, -44], [22, -28], [18, 0]], '#7a7464', '#2a2620', 1.8);
        poly(c, [[2, -44], [12, -44], [22, -28], [18, 0], [4, 0]], '#5f5a4d');
        ell(c, -6, -36, 10, 4, 'rgba(110,170,100,0.85)');
        // arms
        poly(c, [[-22, -30 - lift], [-34, -20 - lift], [-30, -6 - lift], [-20, -10 - lift]], '#8a8473', '#2a2620', 1.4);
        poly(c, [[22, -30 - lift], [34, -20 - lift], [30, -6 - lift], [20, -10 - lift]], '#8a8473', '#2a2620', 1.4);
        ell(c, 4, -30, 3.4, 2.4, m.kind === 'eliteGolem' ? '#ff9a4a' : '#7dfcd8');
        glow(c, 4, -30, 12, m.kind === 'eliteGolem' ? 'rgba(255,150,70,0.7)' : 'rgba(125,252,216,0.6)');
        line(c, [[-10, -20], [-2, -14], [8, -18]], m.kind === 'eliteGolem' ? '#ffb070' : '#7dfcd8', 1.6);
        if (m.kind === 'eliteGolem') for (let i = 0; i < 4; i++) poly(c, [[-16 + i * 10, -44], [-12 + i * 10, -56], [-8 + i * 10, -44]], '#6aa04a', '#2a4020');
        break;
      }
      case 'eliteImp': {
        const hover = Math.sin(t * 5 + m.id) * 4;
        ell(c, 0, 6, 22, 7, 'rgba(5,15,20,0.5)');
        c.translate(0, -28 + hover); c.scale(flip * 1.5, 1.5);
        const flap = Math.sin(t * 14) * 0.5;
        for (const s of [-1, 1]) poly(c, [[s * 6, -4], [s * (28 + flap * 6), -22 - flap * 8], [s * 24, 0], [s * 12, 6]], '#8a1f6a', '#2a0820', 1);
        ell(c, 0, 0, 12, 14, '#c0428f');
        poly(c, [[-8, -12], [-6, -22], [-2, -14], [0, -24], [2, -14], [6, -22], [8, -12]], '#ffd86a', '#8a5a10', 1);
        ell(c, 4, -2, 2.6, 2.2, '#fff'); ell(c, -3, -2, 2.6, 2.2, '#fff');
        if (wind) glow(c, 0, 0, 24 + wind * 16, 'rgba(255,90,209,0.7)');
        break;
      }
      case 'boss': {
        const breathe = Math.sin(t * 1.6) * 2;
        ell(c, 0, 6, 64, 20, 'rgba(5,15,20,0.6)');
        if (!m.wardBroken) {
          c.save();
          c.globalAlpha = 0.35 + Math.sin(t * 3) * 0.08;
          c.beginPath(); c.ellipse(0, -60, 78, 92, 0, 0, TAU);
          const wg = c.createRadialGradient(0, -60, 20, 0, -60, 92);
          wg.addColorStop(0, 'rgba(180,150,255,0)'); wg.addColorStop(0.8, 'rgba(180,150,255,0.25)'); wg.addColorStop(1, 'rgba(230,210,255,0.7)');
          c.fillStyle = wg; c.fill();
          c.restore();
          for (let i = 0; i < 6; i++) { const a = t * 0.8 + (i / 6) * TAU; ell(c, Math.cos(a) * 72, -60 + Math.sin(a) * 84, 3, 3, '#e8dcff'); }
        }
        c.scale(flip, 1);
        const lift = wind * 12;
        // body: hollow tree-spirit with lantern core
        poly(c, [[-40, 0], [-46, -50], [-30, -96], [0, -108 + breathe], [30, -96], [46, -50], [40, 0]], '#3d3a46', '#14121a', 2.4);
        poly(c, [[0, -108 + breathe], [30, -96], [46, -50], [40, 0], [10, 0]], '#2c2a34');
        for (let i = 0; i < 5; i++) line(c, [[-30 + i * 14, -8], [-26 + i * 12, -60]], 'rgba(20,18,26,0.7)', 2);
        // antlers
        for (const s of [-1, 1]) {
          line(c, [[s * 18, -100], [s * 34, -136], [s * 52, -150]], '#cfc2a0', 5);
          line(c, [[s * 30, -128], [s * 18, -148]], '#cfc2a0', 4);
          line(c, [[s * 42, -142], [s * 60, -138]], '#cfc2a0', 3.5);
        }
        // arms
        poly(c, [[-44, -60 - lift], [-70, -40 - lift], [-64, -12 - lift], [-46, -20]], '#4a4655', '#14121a', 1.8);
        poly(c, [[44, -60 - lift], [70, -40 - lift], [64, -12 - lift], [46, -20]], '#4a4655', '#14121a', 1.8);
        // lantern core
        const core = m.enraged ? '#ff6a5a' : '#7dfcd8';
        glow(c, 0, -56, 40 + wind * 20, m.enraged ? 'rgba(255,100,80,0.75)' : 'rgba(125,252,216,0.7)');
        poly(c, [[-14, -70], [14, -70], [16, -42], [-16, -42]], '#1a1820', core, 2);
        ell(c, 0, -56, 8, 10, core);
        // eyes
        ell(c, -10, -88, 4, 2.4, core); ell(c, 10, -88, 4, 2.4, core);
        if (m.staggerT > 0) for (let i = 0; i < 3; i++) { const a = t * 6 + (i / 3) * TAU; ell(c, Math.cos(a) * 24, -124 + Math.sin(a) * 6, 3, 3, '#fff6a0'); }
        break;
      }
    }
    if (hurt) {
      c.globalCompositeOperation = 'lighter';
      glow(c, 0, -m.r, m.r * 1.6, 'rgba(255,255,255,0.55)');
      c.globalCompositeOperation = 'source-over';
    }
    c.restore();
  }

  function statusFX(c, e, t) {
    const st = e.st || {};
    const y0 = e.y - (e.kind === 'boss' ? 120 : e.kind && e.kind !== 'wizard' ? 40 : 56);
    if (st.burn && Math.random() < 0.3 * EMIT) part(e.x + (Math.random() - 0.5) * 20, e.y - 20, { vy: -60, life: 0.5, max: 0.5, size: 3, color: '#ff9a4a' });
    if (st.poison && Math.random() < 0.25 * EMIT) part(e.x + (Math.random() - 0.5) * 20, e.y - 16, { vy: -30, life: 0.7, max: 0.7, size: 3, color: '#a7e05f', add: false });
    if (st.slow) { c.globalAlpha = 0.5; ell(c, e.x, e.y + 2, (e.r || 16) + 8, 6, 'rgba(150,230,255,0.6)'); c.globalAlpha = 1; }
    if (st.root) {
      for (let i = 0; i < 6; i++) { const a = (i / 6) * TAU; line(c, [[e.x + Math.cos(a) * 18, e.y + Math.sin(a) * 6], [e.x + Math.cos(a) * 10, e.y - 18 + Math.sin(a + t) * 3]], '#6fbf5a', 3); }
    }
    if (st.blind) { for (let i = 0; i < 3; i++) { const a = t * 4 + (i / 3) * TAU; ell(c, e.x + Math.cos(a) * 14, y0 + 6 + Math.sin(a) * 4, 2.5, 2.5, '#fff6c0'); } }
    if (e.shield > 0) {
      c.save(); c.globalAlpha = 0.6;
      c.beginPath(); c.ellipse(e.x, e.y - 24, 26, 34, 0, 0, TAU); c.strokeStyle = '#ffe9a0'; c.lineWidth = 2.5; c.stroke();
      glow(c, e.x, e.y - 24, 34, 'rgba(255,230,150,0.25)');
      c.restore();
    }
    if (st.hot && Math.random() < 0.2 * EMIT) part(e.x + (Math.random() - 0.5) * 24, e.y - 10, { vy: -50, life: 0.6, max: 0.6, size: 3, color: '#b4f06e' });
  }

  function hpBar(c, x, y, w, hp, max, col, shield = 0) {
    c.fillStyle = 'rgba(10,14,20,0.8)'; c.fillRect(x - w / 2 - 1, y - 1, w + 2, 6);
    c.fillStyle = col; c.fillRect(x - w / 2, y, (w * Math.max(0, hp)) / max, 4);
    if (shield > 0) { c.fillStyle = '#ffe9a0'; c.fillRect(x - w / 2, y - 3, Math.min(w, (w * shield) / max), 2); }
  }

  // ------------------------------------------------------------- shots ---
  const trails = new Map();
  const SHOT_ART = { ember: 'fx-fireball', meteor: 'fx-fireball', frost: 'fx-iceShard', bramble: 'fx-venomBolt', poison: 'fx-venomBolt', vesper: 'fx-arcaneOrb', hex: 'fx-arcaneOrb', curse: 'fx-arcaneOrb', sol: 'fx-lance', imp: 'fx-voidOrb', hexwing: 'fx-voidOrb' };
  function drawShot(c, s, t) {
    const col = FX_COLORS[s.fx] || '#fff';
    let tr = trails.get(s.id);
    if (!tr) { tr = []; trails.set(s.id, tr); }
    if (!tr.length || Math.hypot(tr[tr.length - 1][0] - s.x, tr[tr.length - 1][1] - s.y) > 4) tr.push([s.x, s.y]);
    if (tr.length > 9) tr.shift();
    tr.seen = t;
    c.globalCompositeOperation = 'lighter';
    for (let i = 1; i < tr.length; i++) {
      const k = i / tr.length;
      c.globalAlpha = k * 0.55;
      line(c, [tr[i - 1], tr[i]], col, s.r * 1.6 * k);
    }
    c.globalAlpha = 1;
    const a = Math.atan2(s.vy, s.vx);
    const fxi = ART.img[SHOT_ART[s.fx]];
    if (fxi) { // painted bolt (vfx.png), drawn additively; its head sits on the projectile
      glowRGB(c, s.x, s.y, s.r * 2.4, hexRGB(col), 0.45);
      const w = s.r * (s.fx === 'sol' ? 13 : 10), h = w * fxi.height / fxi.width;
      c.save(); c.translate(s.x, s.y); c.rotate(a); c.drawImage(fxi, -w * 0.86, -h / 2, w, h); c.restore();
      c.globalCompositeOperation = 'source-over';
      return;
    }
    glowRGB(c, s.x, s.y, s.r * 3.2, hexRGB(col), 0.65);
    c.globalCompositeOperation = 'source-over';
    c.save(); c.translate(s.x, s.y); c.rotate(a);
    if (s.fx === 'frost') { poly(c, [[10, 0], [-6, -4], [-10, 0], [-6, 4]], '#e6fbff', '#7fe3ff', 1); }
    else if (s.fx === 'sol') { line(c, [[-14, 0], [10, 0]], '#fffbe0', 3.4); }
    else if (s.fx === 'bramble') { ell(c, 0, 0, s.r * 0.8, s.r * 0.6, '#5f9a3a'); ell(c, -1, -1, s.r * 0.45, s.r * 0.35, '#d6ff9a'); }
    else if (s.fx === 'warden') { ell(c, 0, 0, s.r, s.r, '#d8fff4'); }
    else { ell(c, 0, 0, s.r * 0.75, s.r * 0.75, '#fff6e0'); }
    c.restore();
  }
  function pruneTrails(t) { for (const [id, tr] of trails) if (t - tr.seen > 0.3) trails.delete(id); }

  // ------------------------------------------------------------ zones etc --
  function drawTelegraph(c, tg, t) {
    const k = tg.k;
    const col = tg.soft ? '190,150,255' : tg.rock ? '230,200,140' : '255,90,70';
    c.save();
    if (tg.shape === 'circle' || tg.shape === 'ring') {
      c.beginPath(); c.ellipse(tg.x, tg.y, tg.r, tg.r * 0.62, 0, 0, TAU);
      c.fillStyle = `rgba(${col},${0.12 + k * 0.12})`; c.fill();
      c.strokeStyle = `rgba(${col},0.85)`; c.lineWidth = 2; c.stroke();
      c.beginPath(); c.ellipse(tg.x, tg.y, tg.r * k, tg.r * 0.62 * k, 0, 0, TAU);
      c.fillStyle = `rgba(${col},0.28)`; c.fill();
      const edge = k > 0.82 ? 0.6 + 0.4 * Math.sin(t * 40) : 0.85;
      c.beginPath(); c.ellipse(tg.x, tg.y, tg.r, tg.r * 0.62, 0, 0, TAU);
      c.setLineDash([10, 6]); c.lineDashOffset = -t * 30; c.strokeStyle = k > 0.82 ? `rgba(255,255,255,${edge})` : `rgba(${col},${edge})`; c.lineWidth = 3; c.stroke(); c.setLineDash([]);
      if (tg.rock) { c.globalAlpha = k; ell(c, tg.x, tg.y - 200 * (1 - k) - 30, 14 + k * 6, 12 + k * 5, '#8a7d66'); }
    } else if (tg.shape === 'line') {
      c.translate(tg.x, tg.y - 14); c.rotate(tg.a);
      c.fillStyle = `rgba(${col},${0.1 + k * 0.2})`; c.fillRect(0, -tg.w / 2, tg.len, tg.w);
      c.fillStyle = `rgba(${col},0.4)`; c.fillRect(0, -tg.w / 2, tg.len * k, tg.w);
      c.strokeStyle = k > 0.82 ? 'rgba(255,255,255,0.9)' : `rgba(${col},0.85)`; c.lineWidth = 2; c.strokeRect(0, -tg.w / 2, tg.len, tg.w);
    } else if (tg.shape === 'cone') {
      c.translate(tg.x, tg.y - 10);
      c.beginPath(); c.moveTo(0, 0); c.arc(0, 0, tg.len, tg.a - tg.spread / 2, tg.a + tg.spread / 2); c.closePath();
      c.fillStyle = `rgba(${col},${0.08 + k * 0.18})`; c.fill();
      c.strokeStyle = k > 0.82 ? 'rgba(255,255,255,0.9)' : `rgba(${col},0.8)`; c.lineWidth = 2.5; c.stroke();
      c.beginPath(); c.moveTo(0, 0); c.arc(0, 0, tg.len * k, tg.a - tg.spread / 2, tg.a + tg.spread / 2); c.closePath();
      c.fillStyle = `rgba(${col},0.25)`; c.fill();
    }
    c.restore();
  }

  function drawZone(c, z, t, me) {
    const k = z.total ? 1 - z.t / z.total : 0;
    c.save();
    if (z.kind === 'meteor') {
      c.beginPath(); c.ellipse(z.x, z.y, z.r, z.r * 0.62, 0, 0, TAU);
      c.fillStyle = `rgba(255,120,50,${0.12 + k * 0.2})`; c.fill(); c.strokeStyle = 'rgba(255,170,90,0.9)'; c.lineWidth = 2.5; c.stroke();
      const my = z.y - 500 * (1 - k);
      c.globalCompositeOperation = 'lighter';
      glow(c, z.x + 120 * (1 - k), my, 40, 'rgba(255,140,60,0.9)');
      ell(c, z.x + 120 * (1 - k), my, 16, 16, '#ffe0a0');
    } else if (z.kind === 'blizzard') {
      c.beginPath(); c.ellipse(z.x, z.y, z.r, z.r * 0.62, 0, 0, TAU);
      c.fillStyle = 'rgba(170,230,255,0.18)'; c.fill(); c.strokeStyle = 'rgba(200,245,255,0.6)'; c.lineWidth = 2; c.stroke();
      if (inView(z.x, z.y, z.r)) for (let i = 0; i < 3; i++) if (Math.random() < 0.8 * EMIT) part(z.x + (Math.random() - 0.5) * z.r * 2, z.y - 60 + (Math.random() - 0.5) * z.r, { vx: -40, vy: 90, life: 0.8, max: 0.8, size: 2.5, color: '#f0fbff', add: false });
    } else if (z.kind === 'rift') {
      c.globalCompositeOperation = 'lighter';
      for (let i = 0; i < 3; i++) {
        c.beginPath(); c.ellipse(z.x, z.y, z.r * (1 - ((t * 0.8 + i / 3) % 1)), z.r * 0.62 * (1 - ((t * 0.8 + i / 3) % 1)), 0, 0, TAU);
        c.strokeStyle = 'rgba(190,140,255,0.6)'; c.lineWidth = 2; c.stroke();
      }
      glow(c, z.x, z.y - 10, 50 + k * 40, 'rgba(120,60,220,0.8)');
      ell(c, z.x, z.y - 10, 12, 12, '#1a0b30');
    } else if (z.kind === 'trap') {
      c.globalAlpha = z.owner === me ? 0.9 : 0.55;
      blit(c, 'thorn', z.x, z.y, 0.8);
      c.beginPath(); c.ellipse(z.x, z.y, z.r, z.r * 0.6, 0, 0, TAU); c.strokeStyle = 'rgba(170,240,110,0.5)'; c.setLineDash([4, 5]); c.lineWidth = 1.5; c.stroke(); c.setLineDash([]);
    } else if (z.kind === 'burst') {
      c.globalCompositeOperation = 'lighter';
      glow(c, z.x, z.y - 10, 80, 'rgba(255,140,60,0.5)');
    } else if (z.kind === 'overgrowth') {
      c.beginPath(); c.ellipse(z.x, z.y, z.r, z.r * 0.62, 0, 0, TAU); c.fillStyle = 'rgba(140,230,100,0.14)'; c.fill();
    }
    c.restore();
  }

  // Hex Flasks: your own flask is the potion you picked (same bottle as the HUD); anyone else's is a plain
  // silver bottle, because the element is secret (Verified: encrypted, not even the server knows it).
  const FLASK_EL = ['Ember', 'Frost', 'Venom', 'Arcane'];
  const FLASK_RGB = ['255,122,69', '127,227,255', '168,235,106', '197,155,255'];
  function flaskElement(f) {
    if (f.el != null) return f.el;
    if (f.mine && f.aid != null && typeof window !== 'undefined' && window.Game && Game.hexElement) return Game.hexElement(f.aid);
    return null;
  }
  function drawFlask(c, f, t) {
    const el = flaskElement(f), rgb = el != null ? FLASK_RGB[el] : '225,232,240';
    c.save();
    c.translate(f.x, f.y);
    if (f.state === 'flying') {
      const im = el != null && ART.img['flask-' + FLASK_EL[el]];
      c.save(); c.globalCompositeOperation = 'lighter'; glowRGB(c, 0, 0, 18, rgb, 0.55); c.restore();
      if (!fx.reduced && Math.random() < 0.5 * EMIT) part(f.x + (Math.random() - 0.5) * 8, f.y + (Math.random() - 0.5) * 8, { vy: 10, life: 0.35, max: 0.35, size: 2.2, color: `rgb(${rgb})` });
      c.rotate(t * 12);
      if (im) { const h = 26, w = (h * im.width) / im.height; c.drawImage(im, -w / 2, -h * 0.58, w, h); }
      else {
        poly(c, [[-4, -8], [4, -8], [7, 6], [-7, 6]], '#59606c', '#1d2128', 1.2);
        ell(c, 0, 2, 5, 4, '#dfe6ee');
        line(c, [[0, -8], [0, -12]], '#c9a86a', 3);
      }
    } else {
      c.globalCompositeOperation = 'lighter';
      const k = (t * 1.6) % 1;
      for (let i = 0; i < 3; i++) {
        const a = t * 3 + (i / 3) * TAU;
        glowRGB(c, Math.cos(a) * 22, Math.sin(a) * 10, 12, rgb, 0.8);
      }
      c.beginPath(); c.ellipse(0, 14, 30 * (0.5 + k), 12 * (0.5 + k), 0, 0, TAU); c.strokeStyle = `rgba(${rgb},${1 - k})`; c.lineWidth = 2; c.stroke();
      c.globalCompositeOperation = 'source-over';
      if (f.pending) {
        // Sealed brew: bubbling vapour column + progress ring while the confidential computation runs
        // (encryption, block inclusion and decryption can take ~30-60 s on Sepolia).
        c.globalCompositeOperation = 'lighter';
        for (let i = 0; i < 5; i++) {
          const ph = (t * 0.7 + i / 5) % 1;
          glowRGB(c, Math.sin(t * 2 + i * 1.7) * 6, -8 - ph * 46, 7 * (1 - ph) + 2, '190,130,255', 0.55 * (1 - ph));
        }
        c.globalCompositeOperation = 'source-over';
        const prog = Math.min(1, (f.wait || 0) / 60);
        c.strokeStyle = 'rgba(30,14,56,0.85)'; c.lineWidth = 4; c.beginPath(); c.arc(0, -26, 14, 0, TAU); c.stroke();
        c.strokeStyle = '#d8b4ff'; c.lineWidth = 3; c.beginPath(); c.arc(0, -26, 14, -Math.PI / 2, -Math.PI / 2 + TAU * (0.08 + 0.92 * prog)); c.stroke();
        if (f.mine) {
          c.font = '800 11px Nunito, system-ui'; c.textAlign = 'center'; c.fillStyle = '#e6d2ff';
          c.fillText(f.wait > 2 ? `SEALED · ${Math.round(f.wait)}s` : 'SEALED', 0, -46);
        }
        c.fillStyle = 'rgba(20,10,40,0.8)'; c.beginPath(); c.arc(0, -26, 10, 0, TAU); c.fill();
        c.strokeStyle = '#e6d2ff'; c.lineWidth = 1.6;
        c.beginPath(); c.arc(0, -29, 3.5, Math.PI, 0); c.stroke();
        c.fillStyle = '#e6d2ff'; c.fillRect(-4.5, -29, 9, 7);
      }
    }
    c.restore();
  }

  // a herb's rising mote: soft green glow with a bright core, baked once (was a glow plus a path per mote)
  let MOTE = null;
  function herbMote() {
    if (MOTE) return MOTE;
    MOTE = mk(40, 40);
    const g = MOTE.getContext('2d');
    g.globalAlpha = 0.8; g.drawImage(glowSprite('170,255,200', '170,255,200'), 0, 0, 40, 40); g.globalAlpha = 1;
    g.beginPath(); g.arc(20, 20, 5.6, 0, TAU); g.fillStyle = 'rgb(235,255,240)'; g.fill();
    return MOTE;
  }
  function drawPickup(c, q, t) {
    const b = Math.sin(t * 3 + q.id) * 2.5;
    if (q.kind === 'reagent') {
      if (q.herb) {
        // herbs shine so they read as "pick me up": a breathing green glow, rising motes and a twinkle
        const pulse = 0.5 + 0.5 * Math.sin(t * 3.2 + q.id * 1.7);
        c.globalCompositeOperation = 'lighter';
        glowRGB(c, q.x, q.y - 12, 30 + pulse * 10, '120,255,170', 0.2 + pulse * 0.25);
        const mote = herbMote();
        for (let k = 0; k < 3; k++) {
          const ph = (t * 0.55 + k / 3 + q.id * 0.13) % 1;
          const mx = q.x + Math.sin(ph * 6 + k * 2.1 + q.id) * 11, my = q.y - 8 - ph * 38;
          c.globalAlpha = 1 - ph;
          c.drawImage(mote, mx - 5, my - 5, 10, 10);
        }
        c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
        blit(c, 'herb', q.x, q.y, 0.9 + pulse * 0.05);
        const gl = (t * 0.8 + q.id * 0.29) % 1;
        if (gl < 0.22) {
          const z = Math.sin((gl / 0.22) * Math.PI) * 8, sx = q.x + 8, sy = q.y - 24;
          c.save(); c.globalCompositeOperation = 'lighter';
          line(c, [[sx - z, sy], [sx + z, sy]], '#eaffef', 1.6); line(c, [[sx, sy - z], [sx, sy + z]], '#eaffef', 1.6);
          c.restore();
        }
      } else { ell(c, q.x, q.y + 3, 6, 2.5, 'rgba(0,0,0,0.3)'); ell(c, q.x, q.y - 6 + b, 5, 5, '#8ef0b8'); ell(c, q.x - 1.5, q.y - 7.5 + b, 2, 2, '#e8fff2'); }
    } else if (q.kind === 'essence') {
      ell(c, q.x, q.y + 3, 7, 3, 'rgba(0,0,0,0.3)');
      c.save(); c.translate(q.x, q.y - 10 + b); c.rotate(t * 1.4 + q.id);
      poly(c, [[0, -8], [6, 0], [0, 8], [-6, 0]], '#ffd76a', '#8a5c20', 1);
      poly(c, [[0, -8], [6, 0], [0, 0]], '#fff2b8');
      c.restore();
      const gl = (t * 1.3 + q.id * 0.37) % 1;
      if (gl < 0.18) { c.save(); c.globalCompositeOperation = 'lighter'; const z = Math.sin((gl / 0.18) * Math.PI) * 7; line(c, [[q.x - z, q.y - 12 + b], [q.x + z, q.y - 12 + b]], '#fff8d0', 1.5); line(c, [[q.x, q.y - 12 + b - z], [q.x, q.y - 12 + b + z]], '#fff8d0', 1.5); c.restore(); }
    } else if (q.kind === 'potion') {
      ell(c, q.x, q.y + 3, 7, 3, 'rgba(0,0,0,0.3)');
      poly(c, [[q.x - 5, q.y - 16 + b], [q.x + 5, q.y - 16 + b], [q.x + 8, q.y - 2 + b], [q.x - 8, q.y - 2 + b]], '#e05a7a', '#4a1020', 1.2);
      line(c, [[q.x, q.y - 16 + b], [q.x, q.y - 20 + b]], '#c9a86a', 3);
    }
  }

  function drawPortal(c, p, open, t, active) {
    const painted = !!(S.portalClosed && ART.img.portal);
    blit(c, painted && !open ? 'portalClosed' : 'portalBase', p.x, p.y);
    if (painted) {
      if (!open) return;
      // painted rune ring: add a living vortex + light column over it
      c.save(); c.translate(p.x, p.y - 16);
      c.globalCompositeOperation = 'lighter';
      const boost = active ? 1.8 : 1;
      glow(c, 0, 0, 80 * boost, `rgba(110,240,230,${active ? 0.55 : 0.38})`);
      for (let i = 0; i < 3; i++) {
        c.save(); c.scale(1, 0.62); c.rotate(t * (1.4 + i * 0.4) * boost * (i % 2 ? -1 : 1));
        c.beginPath(); c.arc(0, 0, 34 - i * 9, 0, TAU * 0.7);
        c.strokeStyle = `rgba(${170 + i * 25},255,245,${0.6 - i * 0.12})`; c.lineWidth = 3; c.stroke();
        c.restore();
      }
      const ch = (active ? 170 : 110) * (0.85 + 0.15 * Math.sin(t * 4));
      const gr = c.createLinearGradient(0, 0, 0, -ch);
      gr.addColorStop(0, `rgba(150,255,240,${active ? 0.4 : 0.22})`); gr.addColorStop(1, 'rgba(150,255,240,0)');
      c.fillStyle = gr; c.beginPath(); c.ellipse(0, -ch / 2, 30, ch / 2, 0, 0, TAU); c.fill();
      c.restore();
      if (inView(p.x, p.y, 60) && Math.random() < (active ? 0.9 : 0.4) * EMIT) part(p.x + (Math.random() - 0.5) * 70, p.y - 14, { vy: active ? -160 : -70, life: 1, max: 1, size: 2.5, color: '#bff6ff', kind: active ? 'spark' : 'dot' });
      return;
    }
    if (open) {
      c.save(); c.translate(p.x, p.y - 30);
      c.globalCompositeOperation = 'lighter';
      const boost = active ? 1.8 : 1;
      glow(c, 0, 0, 90 * boost, `rgba(120,230,255,${active ? 0.6 : 0.45})`);
      for (let i = 0; i < 4; i++) {
        c.save(); c.rotate(t * (1.2 + i * 0.3) * boost * (i % 2 ? -1 : 1));
        c.beginPath(); c.ellipse(0, 0, 44 - i * 8, 30 - i * 5, 0, 0, TAU * 0.75);
        c.strokeStyle = `rgba(${150 + i * 20},240,255,${0.75 - i * 0.12})`; c.lineWidth = 3; c.stroke();
        c.restore();
      }
      ell(c, 0, 0, 16, 22, 'rgba(230,255,255,0.75)');
      c.restore();
      if (inView(p.x, p.y, 60) && Math.random() < (active ? 0.9 : 0.4) * EMIT) part(p.x + (Math.random() - 0.5) * 80, p.y - 10, { vy: active ? -160 : -70, life: 1, max: 1, size: 2.5, color: '#bff6ff', kind: active ? 'spark' : 'dot' });
    } else {
      c.save(); c.globalAlpha = 0.5;
      c.beginPath(); c.ellipse(p.x, p.y - 30, 34, 26, 0, 0, TAU); c.strokeStyle = 'rgba(150,180,200,0.4)'; c.setLineDash([5, 7]); c.lineWidth = 2; c.stroke(); c.setLineDash([]);
      c.restore();
    }
  }

  // ------------------------------------------------------------- lighting --
  // Darkness overlay with light holes, rendered at quarter area (half width/height) from a cached
  // falloff sprite and scaled up: lighting is soft, so the lower resolution is invisible.
  let lightCanvas = null, lightHole = null;
  const LIGHT_RES = 0.5;
  // shakeX/shakeY: this frame's screen shake (device px), so the light pools move with the shaken world
  function lighting(c, lights, w, h, cam, phase, t, shakeX = 0, shakeY = 0) {
    const lw = Math.max(1, Math.ceil(w * LIGHT_RES)), lh = Math.max(1, Math.ceil(h * LIGHT_RES));
    if (!lightCanvas || lightCanvas.width !== lw || lightCanvas.height !== lh) lightCanvas = mk(lw, lh);
    if (!lightHole) {
      lightHole = mk(64, 64);
      const g2 = lightHole.getContext('2d'), gr = g2.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(0.5, 'rgba(0,0,0,0.55)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
      g2.fillStyle = gr; g2.fillRect(0, 0, 64, 64);
    }
    const l = lightCanvas.getContext('2d');
    l.globalCompositeOperation = 'source-over'; l.globalAlpha = 1;
    l.clearRect(0, 0, lw, lh);
    const dark = phase === 'panic' ? 'rgba(30,8,40,0.5)' : phase === 'boss' || phase === 'extract' ? 'rgba(12,14,40,0.42)' : 'rgba(10,18,42,0.34)';
    l.fillStyle = dark; l.fillRect(0, 0, lw, lh);
    l.globalCompositeOperation = 'destination-out';
    const z = cam.z * LIGHT_RES, offX = lw / 2 + shakeX * LIGHT_RES, offY = lh / 2 + shakeY * LIGHT_RES;
    for (const L of lights) {
      const sx = (L.x - cam.x) * z + offX, sy = (L.y - cam.y) * z + offY, r = L.r * z;
      if (sx < -r || sy < -r || sx > lw + r || sy > lh + r) continue;
      l.globalAlpha = L.a || 0.9;
      l.drawImage(lightHole, sx - r, sy - r, r * 2, r * 2);
    }
    l.globalAlpha = 1;
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(lightCanvas, 0, 0, w, h);
    c.restore();
  }

  // --------------------------------------------------------------- render --
  const visibleBounds = { x0: 0, y0: 0, x1: 0, y1: 0 };
  let VIG = null; // cached low-HP vignette gradient {g, w, h}
  function inView(x, y, pad = 120) { return x > visibleBounds.x0 - pad && x < visibleBounds.x1 + pad && y > visibleBounds.y0 - pad && y < visibleBounds.y1 + pad * 2; }
  /** does the world box [x0,x1] x [y0,y1] touch the view? */
  function boxInView(x0, y0, x1, y1) { return x1 > visibleBounds.x0 && x0 < visibleBounds.x1 && y1 > visibleBounds.y0 && y0 < visibleBounds.y1; }
  // how far a zone / telegraph reaches from its centre, so the whole shape is culled only when off screen
  // (the meteor falls in from 500 up and 120 to the right; a rock telegraph drops from 230 up)
  const zoneReach = (z) => (z.r || 0) + (z.kind === 'meteor' ? 560 : 100);
  const tgReach = (tg) => Math.max(tg.r || 0, (tg.len || 0) + (tg.w || 0)) + (tg.rock ? 260 : 40);
  // obstacle kind -> sprite, and how tall it stands (actors behind it make it see-through)
  const OBST_SPRITE = { pillar: 'pillar', column: 'column', brokenColumn: 'brokenColumn', wall: 'wall', shrine: 'shrine', crystalBig: 'crystalBig', cauldron: 'cauldron', standingStone: 'standingStone', boulder: 'boulder', giantMushroom: 'giantMushroom', deadTree: 'deadTree', rock: 'rock' };
  const OBST_TALL = { pillar: 120, column: 110, shrine: 90, crystalBig: 100, giantMushroom: 110, deadTree: 110, standingStone: 70, boulder: 60 };

  /**
   * Renders one frame.
   * frame = { snap, cam:{x,y,z}, w, h (device px), dpr, t, me, settings, extras }
   */
  function render(c, frame) {
    const { snap, cam, w, h, t, me } = frame;
    if (!ground) { buildSprites(); buildGround(); buildOuter(); ART.groundDirty = false; } else if (ART.groundDirty) { ART.groundDirty = false; buildGround(); buildOuter(); }
    pruneTrails(t);
    // frame time for the per-frame random emitters (see EMIT); 1/60 on the first frame
    const fdt = lastRenderT == null ? 1 / 60 : Math.min(0.1, Math.max(0, t - lastRenderT));
    lastRenderT = t; EMIT = fdt * 60;
    const shakeOn = frame.settings.shake && !fx.reduced;
    const shakeX = shakeOn ? (Math.random() - 0.5) * fx.shake * 16 : 0;
    const shakeY = shakeOn ? (Math.random() - 0.5) * fx.shake * 16 : 0;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = '#10261d'; c.fillRect(0, 0, w, h);
    BASE.z = cam.z; BASE.ox = w / 2 - cam.x * cam.z + shakeX; BASE.oy = h / 2 - cam.y * cam.z + shakeY;
    c.setTransform(cam.z, 0, 0, cam.z, BASE.ox, BASE.oy);
    // the world rect actually on screen: the shake moves the world by shakeX/shakeY device px
    visibleBounds.x0 = cam.x - w / 2 / cam.z - shakeX / cam.z; visibleBounds.x1 = cam.x + w / 2 / cam.z - shakeX / cam.z;
    visibleBounds.y0 = cam.y - h / 2 / cam.z - shakeY / cam.z; visibleBounds.y1 = cam.y + h / 2 / cam.z - shakeY / cam.z;
    // outer forest floor, then the playable ground on top
    if (outer && (visibleBounds.x0 < 0 || visibleBounds.y0 < 0 || visibleBounds.x1 > W || visibleBounds.y1 > H)) {
      const M = World.OUTER;
      const ox0 = Math.max(-M, visibleBounds.x0), oy0 = Math.max(-M, visibleBounds.y0), ox1 = Math.min(W + M, visibleBounds.x1), oy1 = Math.min(H + M, visibleBounds.y1);
      // only the strips outside the map (the opaque ground covers the rest); each reaches e units under the
      // ground's edge (at least 2 device px), so the ground's anti-aliased border still blends over forest floor
      const e = Math.max(1, 2 / cam.z);
      const strip = (x0, y0, x1, y1) => { if (x1 > x0 && y1 > y0) c.drawImage(outer, (x0 + M) * OS, (y0 + M) * OS, (x1 - x0) * OS, (y1 - y0) * OS, x0, y0, x1 - x0, y1 - y0); };
      if (oy0 < 0) strip(ox0, oy0, ox1, Math.min(oy1, e)); // top, corners included
      if (oy1 > H) strip(ox0, Math.max(oy0, H - e), ox1, oy1); // bottom, corners included
      const my0 = Math.max(oy0, 0), my1 = Math.min(oy1, H);
      if (ox0 < 0) strip(ox0, my0, Math.min(ox1, e), my1); // left
      if (ox1 > W) strip(Math.max(ox0, W - e), my0, ox1, my1); // right
    }
    // ground
    const sx0 = Math.max(0, visibleBounds.x0), sy0 = Math.max(0, visibleBounds.y0);
    const sx1 = Math.min(W, visibleBounds.x1), sy1 = Math.min(H, visibleBounds.y1);
    if (sx1 > sx0 && sy1 > sy0) c.drawImage(ground, sx0 * GS, sy0 * GS, (sx1 - sx0) * GS, (sy1 - sy0) * GS, sx0, sy0, sx1 - sx0, sy1 - sy0);
    drawWater(c, t);
    const brImg = ART.img['lm-bridge'];
    for (const b of World.BRIDGES) {
      if (!inView(b.x, b.y)) continue;
      if (brImg) {
        const bw = b.len + 70, bh = bw * brImg.height / brImg.width * (b.w / 62); // art was drawn for 62 px decks
        c.save(); c.translate(b.x, b.y); c.rotate(b.angle); c.drawImage(brImg, -bw / 2, -bh * 0.62, bw, bh); c.restore();
      } else blit(c, 'bridge', b.x, b.y, 1, 1, b.angle);
    }
    // bog bubbles
    if (inView(World.BOG.x, World.BOG.y, 220) && Math.random() < 0.3 * EMIT) {
      const a = Math.random() * TAU, d = Math.random();
      part(World.BOG.x + Math.cos(a) * World.BOG.rx * d * 0.8, World.BOG.y + Math.sin(a) * World.BOG.ry * d * 0.8, { kind: 'ring', r0: 2, r1: 9, life: 0.8, max: 0.8, color: 'rgba(170,200,90,0.6)', add: false, w: 1.5 });
    }
    // flat items: zones/telegraphs/thorn hazards/portal bases
    const portalsOpen = snap.phase === 'extract' || snap.phase === 'panic';
    for (const th of World.THORNS) if (inView(th.x, th.y)) blit(c, 'thorn', th.x, th.y, 1, snap.thorns && snap.thorns[th.id] === 0 ? 0.35 : 1);
    for (const z of snap.zones) if (inView(z.x, z.y, zoneReach(z))) drawZone(c, z, t, me);
    for (const tg of snap.telegraphs) if (inView(tg.x, tg.y, tgReach(tg))) drawTelegraph(c, tg, t);
    for (const pp of World.PORTALS) if (inView(pp.x, pp.y)) drawPortal(c, pp, portalsOpen, t, snap.players.some((p) => p.extracting > 0 && p.x != null && Math.hypot(p.x - pp.x, p.y - pp.y) < 100));
    // cauldron glow pools
    for (const cd of World.CAULDRONS) if (inView(cd.x, cd.y)) { c.save(); c.globalCompositeOperation = 'lighter'; glow(c, cd.x, cd.y - 20, 110, 'rgba(90,240,170,0.18)'); c.restore(); }

    // y-sorted drawables
    const list = [];
    for (const d of World.DECOR) if (inView(d.x, d.y, 40)) list.push({ y: d.y - 4, d, k: 'decor' });
    for (const tr of World.TREES) if (inView(tr[0], tr[1], 140)) list.push({ y: tr[1], tr, k: 'tree' });
    for (const tr of World.BORDER_TREES) if (inView(tr[0], tr[1], 140)) list.push({ y: tr[1], tr, k: 'border' });
    if (World.OUTER_TREES) {
      for (const tr of World.OUTER_TREES) if (inView(tr[0], tr[1], 170)) list.push({ y: tr[1], tr, k: 'outer' });
      for (const d of World.OUTER_DECOR) if (inView(d.x, d.y, 40)) list.push({ y: d.y - 4, d, k: 'decor' });
    }
    for (const o of World.OBSTACLES) if (o.kind !== 'tree' && inView(o.x, o.y, 140)) list.push({ y: o.y, o, k: 'obst' });
    for (const b of World.BUSHES) if (inView(b.x, b.y, 80)) list.push({ y: b.y + 6, b, k: 'bush' });
    const broken = new Set(snap.destructibles);
    for (const d of World.DESTRUCTIBLES) if (!broken.has(d.id) && inView(d.x, d.y)) list.push({ y: d.y, o: d, k: 'destr' });
    for (const ch of World.CHESTS) if (inView(ch.x, ch.y)) list.push({ y: ch.y, ch, k: 'chest' });
    for (const q of snap.pickups) if (inView(q.x, q.y)) list.push({ y: q.y - 2, q, k: 'pickup' });
    for (const m of snap.monsters) if (m.alive && inView(m.x, m.y, 200)) list.push({ y: m.y, m, k: 'monster' });
    for (const p of snap.players) if (p.alive && !p.extracted && !p.concealed && p.x != null && inView(p.x, p.y)) list.push({ y: p.y, p, k: 'wizard' });
    trackFallen(snap.players, t);
    for (const f of FALLEN) if (inView(f.p.x, f.p.y)) list.push({ y: f.p.y - 1, f, k: 'fallen' });
    trackDeaths(snap.monsters, t);
    bakeQueued(fx.reduced ? 1 : 2);
    // corpses: finished ones are dropped here (also those that dissolved off screen), visible ones drawn
    let nCorpse = 0;
    for (const k of CORPSES) {
      if ((t - k.t0) / k.dur >= 1) continue;
      CORPSES[nCorpse++] = k;
      if (inView(k.x, k.y, 260)) list.push({ y: k.y, cp: k, k: 'corpse' });
    }
    CORPSES.length = nCorpse;
    list.sort((a, b) => a.y - b.y);

    const mePl = snap.players[me];
    const actors = snap.players.filter((p) => p.alive && !p.extracted && p.x != null).concat(snap.monsters.filter((m) => m.alive));
    const behind = (x, y, wdt, hgt) => actors.some((e) => Math.abs(e.x - x) < wdt && e.y < y - 4 && e.y > y - hgt);

    // dash afterimages: at most one per wizard every 1/60 s (every frame at 60 fps), aged by real time; a
    // ghost is born one 60 fps frame old, as when it was aged by 1/60 per frame before its first draw
    for (const p of snap.players) {
      if (!(p.dashT > 0 && p.alive && !p.concealed && p.x != null) || GHOSTS.length >= 48) continue;
      const next = GHOST_NEXT.get(p.id);
      if (next != null && t < next - 0.004) continue; // a few ms early is fine: frame times jitter
      GHOST_NEXT.set(p.id, next != null && t - next < 1 / 60 ? next + 1 / 60 : t + 1 / 60);
      GHOSTS.push({ p: Object.assign({}, p, { dashT: 0, hurtT: 0 }), t0: t - 1 / 60 });
    }
    for (let i = GHOSTS.length - 1; i >= 0; i--) {
      const gh = GHOSTS[i], life = 0.28 - (t - gh.t0);
      if (life <= 0) { GHOSTS.splice(i, 1); continue; }
      if (!inView(gh.p.x, gh.p.y)) continue;
      drawWizard(c, gh.p, t, { ghost: (life / 0.28) * 0.35 });
    }
    // ground shadows for every actor first, so no shadow ever lies on top of another character
    for (const it of list) {
      if (it.k === 'monster') {
        const m = it.m, mo = MOTION.get('m' + m.id);
        const b = (mo && mo.curB) || ART.baked[(m.kind === 'boss' && (m.wardBroken || ART.sig) ? 'bossBroken' : m.kind) + (Math.cos(m.face || 0) < 0 ? 'L' : 'R')];
        if (b) castShadow(c, b, m.x + (mo ? mo.dx || 0 : 0), m.y, mo ? 0.18 + 0.82 * mo.turn : 1, mo ? mo.lift : 0, 1);
      } else if (it.k === 'wizard') {
        const mo = MOTION.get('p' + it.p.id);
        const p = it.p, b = (mo && mo.curB) || ART.baked['hero-' + HEROES[p.hero % 5].key + (Math.cos(p.aim != null ? p.aim : p.face || 0) < 0 ? 'L' : 'R')];
        if (b) castShadow(c, b, p.x, p.y, mo ? 0.18 + 0.82 * mo.turn : 1, mo ? mo.lift : 0, p.dashT > 0 ? 0.6 : 1);
      }
    }
    for (const it of list) {
      switch (it.k) {
        case 'decor': {
          const d = it.d;
          const sway = d.kind === 'grass' || d.kind === 'fern' || d.kind === 'flower' ? Math.sin(t * 1.8 + d.seed * 9) * 0.08 : 0;
          const name = d.kind === 'mushroom' ? 'mush' + d.hue : d.kind === 'crystal' ? 'crys' + d.hue : d.kind === 'flower' ? 'flower' + d.hue : d.kind;
          blitSway(c, name, d.x, d.y, d.s, 1, sway);
          break;
        }
        case 'outer': {
          const [x, y, s, pal, v] = it.tr;
          blitSway(c, pal ? `tree${v % 4}_${v % 2}` : 'borderTree', x, y, s, 1, Math.sin(t * 0.8 + x * 0.013) * 0.016);
          break;
        }
        case 'tree': case 'border': {
          const [x, y, s, pal] = it.tr;
          const name = it.k === 'border' ? 'borderTree' : `tree${pal % 4}_${(Math.floor(x) + Math.floor(y)) % 2}`;
          const a = behind(x, y, 46 * s, 150 * s) ? 0.42 : 1;
          blitSway(c, name, x, y, s, a, Math.sin(t * 0.9 + x * 0.01) * 0.018);
          break;
        }
        case 'obst': {
          const o = it.o;
          const tall = OBST_TALL[o.kind] || 50;
          const a = behind(o.x, o.y, o.r + 14, tall) ? 0.45 : 1;
          blit(c, OBST_SPRITE[o.kind] || 'rock', o.x, o.y, 1, a);
          if (o.kind === 'cauldron') {
            for (let i = 0; i < 2; i++) if (Math.random() < 0.15 * EMIT) part(o.x + (Math.random() - 0.5) * 50, o.y - 52, { vy: -40, life: 0.9, max: 0.9, size: 4, color: '#7dffbf' });
          }
          if (o.kind === 'shrine') {
            const bob = Math.sin(t * 2) * 4;
            c.save(); c.globalCompositeOperation = 'lighter'; glow(c, o.x, o.y - (ART.img.shrine ? 40 : 90) + bob * (ART.img.shrine ? 0.3 : 1), ART.img.shrine ? 34 : 40, ART.img.shrine ? 'rgba(255,200,120,0.45)' : 'rgba(140,240,200,0.6)'); c.restore();
            if (!ART.img.shrine) poly(c, [[o.x, o.y - 112 + bob], [o.x - 10, o.y - 92 + bob], [o.x, o.y - 76 + bob], [o.x + 10, o.y - 92 + bob]], '#a2f0cd', '#e8fff4', 1);
          }
          break;
        }
        case 'bush': {
          const b = it.b;
          const inside = mePl && !mePl.concealed && mePl.x != null && Math.hypot(mePl.x - b.x, mePl.y - b.y) < b.r;
          blit(c, 'bush', b.x, b.y, b.r / 46, inside ? 0.5 : 1, Math.sin(t * 1.2 + b.x) * 0.02);
          break;
        }
        case 'destr': blit(c, it.o.kind, it.o.x, it.o.y); break;
        case 'chest': {
          const ch = it.ch;
          const st = snap.chests[ch.id];
          const open = st && st.open;
          const since = open && chestOpenAt[ch.id] != null ? fx.t - chestOpenAt[ch.id] : 99;
          if (!open) {
            const pulse = 0.5 + 0.5 * Math.sin(t * 3 + ch.id);
            c.save(); c.globalCompositeOperation = 'lighter';
            glowRGB(c, ch.x, ch.y - 10, (ch.hidden ? 48 : 36) + pulse * 8, '255,215,110', 0.28 + pulse * 0.18);
            c.restore();
            if (Math.random() < 0.04 * EMIT && !fx.reduced) part(ch.x + (Math.random() - 0.5) * 34, ch.y - 10 - Math.random() * 24, { kind: 'star', vy: -26, life: 0.8, max: 0.8, size: 2.2, color: '#fff2b8' });
            // tiny anticipation wobble
            const wob = Math.sin(t * 9 + ch.id) * (pulse > 0.92 ? 0.05 : 0);
            blit(c, 'chest', ch.x, ch.y, 1, 1, wob);
          } else if (since < 1.4) {
            // lid pop: squash, lid flies up and tumbles, golden beam fades
            const k = since / 1.4;
            const sq = since < 0.18 ? 1 + 0.18 * Math.sin((since / 0.18) * Math.PI) : 1;
            c.save(); c.translate(ch.x, ch.y); c.scale(sq, 2 - sq); blit(c, 'chestOpen', 0, 0); c.restore();
            c.save(); c.globalCompositeOperation = 'lighter';
            const bh = 160 * Math.min(1, since * 6), ba = (1 - k) * 0.55;
            const gr = c.createLinearGradient(ch.x, ch.y - 10, ch.x, ch.y - 10 - bh);
            gr.addColorStop(0, `rgba(255,225,140,${ba})`); gr.addColorStop(1, 'rgba(255,225,140,0)');
            c.fillStyle = gr; c.fillRect(ch.x - 16, ch.y - 10 - bh, 32, bh);
            glowRGB(c, ch.x, ch.y - 14, 50, '255,220,130', ba);
            c.restore();
            const lt = Math.min(since, 0.9);
            const ly = ch.y - 24 - 220 * lt + 420 * lt * lt, lx = ch.x + 40 * lt;
            if (since < 0.9) { c.save(); c.translate(lx, ly); c.rotate(lt * 7); c.globalAlpha = 1 - since / 0.9; poly(c, [[-15, -5], [15, -5], [13, 5], [-13, 5]], '#8a5a2a', '#3a2410', 1.4); line(c, [[-15, 0], [15, 0]], '#e0b050', 2); c.restore(); }
          } else blit(c, 'chestOpen', ch.x, ch.y);
          break;
        }
        case 'pickup': drawPickup(c, it.q, t); break;
        case 'corpse': if (!drawCorpse(c, it.cp, t)) CORPSES.splice(CORPSES.indexOf(it.cp), 1); break;
        case 'fallen': {
          const f = it.f, age = t - f.t0;
          if (age > 2.4) { FALLEN.splice(FALLEN.indexOf(f), 1); break; }
          drawWizard(c, f.p, t, { alpha: Math.min(1, (2.4 - age) / 0.8) });
          break;
        }
        case 'monster': {
          const m = it.m;
          drawMonster(c, m, t);
          statusFX(c, m, t);
          const big = m.kind === 'boss' || m.kind.startsWith('elite');
          const mb = ART.baked[m.kind + 'R'];
          const top = mb ? mb.oy + 8 : big ? 86 : m.r * 2 + 18;
          if (!big && m.hp < m.maxHp) hpBar(c, m.x, m.y - top, 34, m.hp, m.maxHp, '#ff6a6a');
          if (big && m.kind !== 'boss') {
            hpBar(c, m.x, m.y - top, 70, m.hp, m.maxHp, '#ff9a4a');
            c.font = '800 12px Nunito, system-ui'; c.textAlign = 'center'; c.lineWidth = 3; c.strokeStyle = 'rgba(10,14,22,0.85)';
            c.strokeText(m.name, m.x, m.y - top - 6); c.fillStyle = '#ffd9a8'; c.fillText(m.name, m.x, m.y - top - 6);
          }
          break;
        }
        case 'wizard': {
          const p = it.p;
          const mine = p.id === me;
          drawWizard(c, p, t, { ringColor: mine ? '#b8ffcf' : p.human ? 'rgba(255,255,255,0.35)' : null });
          if (p.hurtT > 0) { c.save(); c.globalCompositeOperation = 'lighter'; glow(c, p.x, p.y - 34, 42, 'rgba(255,120,120,0.6)'); c.restore(); }
          statusFX(c, p, t);
          if (p.inBush && mine) { c.save(); c.globalAlpha = 0.9; c.font = '800 11px Nunito, system-ui'; c.textAlign = 'center'; c.fillStyle = '#b8ffcf'; c.fillText('HIDDEN', p.x, p.y + 22); c.restore(); }
          const hcol = mine ? '#7dff9a' : '#ff6a6a';
          hpBar(c, p.x, p.y - 104, 50, p.hp, p.maxHp, hcol, p.shield);
          c.font = '800 12px Nunito, system-ui'; c.textAlign = 'center';
          c.lineWidth = 3; c.strokeStyle = 'rgba(10,14,22,0.85)';
          const label = p.name + (p.control === 'bot' ? ' · AUTO' : p.human ? '' : '');
          c.strokeText(label, p.x, p.y - 112); c.fillStyle = mine ? '#d6ffe0' : p.human ? '#ffffff' : '#ffe6c8'; c.fillText(label, p.x, p.y - 112);
          if (p.extracting > 0) {
            // portal swirl: converging motes + runic progress ring
            c.save(); c.globalCompositeOperation = 'lighter';
            glowRGB(c, p.x, p.y - 30, 50 + p.extracting * 40, '190,246,255', 0.25 + p.extracting * 0.35);
            for (let i = 0; i < 10; i++) {
              const a = t * (3 + p.extracting * 6) + (i / 10) * TAU, rr = 70 * (1 - ((t * 1.5 + i / 10) % 1));
              ell(c, p.x + Math.cos(a) * rr, p.y - 30 + Math.sin(a) * rr * 0.6, 2.4, 2.4, '#e8fdff');
            }
            c.restore();
            // big progress ring with a dark track and the percentage, so the escape reads at a glance
            const R = 58, cy = p.y - 40;
            c.beginPath(); c.arc(p.x, cy, R, 0, TAU); c.strokeStyle = 'rgba(8,20,28,0.7)'; c.lineWidth = 11; c.stroke();
            c.beginPath(); c.arc(p.x, cy, R, -Math.PI / 2, -Math.PI / 2 + TAU * p.extracting);
            c.save(); c.shadowColor = '#7fe9ff'; c.shadowBlur = 14;
            c.strokeStyle = '#bff6ff'; c.lineWidth = 8; c.lineCap = 'round'; c.stroke(); c.lineCap = 'butt'; c.restore();
            c.font = '900 18px Nunito, system-ui'; c.textAlign = 'center'; c.lineWidth = 4; c.strokeStyle = 'rgba(6,16,24,0.9)';
            const pct = Math.round(p.extracting * 100) + '%';
            c.strokeText(pct, p.x, cy + R + 24); c.fillStyle = '#e8fdff'; c.fillText(pct, p.x, cy + R + 24);
          }
          break;
        }
      }
    }
    // flasks + shots above props
    for (const f of snap.flasks) if (inView(f.x, f.y, 100)) drawFlask(c, f, t);
    for (const s of snap.shots) if (inView(s.x, s.y)) drawShot(c, s, t);
    drawParticles(c, false);
    c.save(); c.globalCompositeOperation = 'lighter'; drawParticles(c, true); c.restore();

    // ambient fireflies
    outerHaze(c);
    ambient(c, t);

    // panic ring
    if (snap.phase === 'panic' || snap.ringR < 1400) drawRing(c, snap.ringR, t);

    // lights
    const lights = [];
    for (const p of snap.players) if (p.alive && !p.extracted && p.x != null && !p.concealed) lights.push({ x: p.x, y: p.y - 20, r: p.id === me ? 260 : 150 });
    for (const s of snap.shots) lights.push({ x: s.x, y: s.y, r: 70, a: 0.7 });
    for (const o of World.OBSTACLES) if (o.kind === 'crystalBig' || o.kind === 'cauldron' || o.kind === 'shrine' || o.kind === 'pillar') lights.push({ x: o.x, y: o.y - 40, r: 140, a: 0.7 });
    for (const pp of World.PORTALS) lights.push({ x: pp.x, y: pp.y - 30, r: portalsOpen ? 220 : 90 });
    for (const d of World.DECOR) if (d.kind === 'crystal' || (d.kind === 'mushroom' && d.hue === 2)) lights.push({ x: d.x, y: d.y - 10, r: 60, a: 0.55 });
    for (const m of snap.monsters) if (m.alive && (m.kind === 'boss' || m.kind.startsWith('elite'))) lights.push({ x: m.x, y: m.y - 50, r: 200 });
    for (const z of snap.zones) lights.push({ x: z.x, y: z.y, r: z.r * 1.4, a: 0.7 });
    for (const q of snap.pickups) if (q.herb && inView(q.x, q.y)) lights.push({ x: q.x, y: q.y - 12, r: 80, a: 0.75 }); // herbs light their spot
    lights.push({ x: CX, y: CY, r: 200, a: 0.5 });
    lighting(c, lights, w, h, cam, snap.phase, t, shakeX, shakeY);

    BASE.z = cam.z; BASE.ox = w / 2 - cam.x * cam.z + shakeX; BASE.oy = h / 2 - cam.y * cam.z + shakeY;
    c.setTransform(cam.z, 0, 0, cam.z, BASE.ox, BASE.oy);
    // additive glows on top of lighting for magic sources
    c.save(); c.globalCompositeOperation = 'lighter';
    for (const s of snap.shots) if (inView(s.x, s.y)) glowRGB(c, s.x, s.y, 26, hexRGB(FX_COLORS[s.fx] || '#ffffff'), 0.35);
    for (const d of World.DECOR) if (d.kind === 'crystal' && inView(d.x, d.y)) glowRGB(c, d.x, d.y - 12, 22, '140,240,230', 0.22);
    for (const q of snap.pickups) if (q.herb && inView(q.x, q.y)) { // a breathing halo above the darkness, so herbs call you over
      const p = 0.5 + 0.5 * Math.sin(t * 3.2 + q.id * 1.7);
      glowRGB(c, q.x, q.y - 14, 26 + p * 14, '130,255,175', 0.28 + p * 0.3);
    }
    c.restore();
    drawSteals(c, snap);
    drawTexts(c);
    // aim reticle + flask target marker
    if (frame.extras) frame.extras(c);
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (fx.flash > 0) { c.globalAlpha = fx.flash * 0.35; c.fillStyle = fx.flashCol; c.fillRect(0, 0, w, h); c.globalAlpha = 1; }
    // low-HP vignette pulsing with the heartbeat
    if (mePl && mePl.alive && !mePl.extracted && mePl.hp != null && mePl.hp < mePl.maxHp * 0.3) {
      const danger = 1 - mePl.hp / (mePl.maxHp * 0.3);
      const beat = Math.pow(Math.max(0, Math.sin(t * 7.2)), 6);
      const a = 0.25 + danger * 0.3 + beat * (fx.reduced ? 0 : 0.2);
      // one gradient per canvas size with a full-alpha outer stop, faded by globalAlpha: the inner stop is
      // transparent, so this equals an outer stop of alpha a (premultiplied or not)
      if (!VIG || VIG.w !== w || VIG.h !== h) {
        const g = c.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.max(w, h) * 0.72);
        g.addColorStop(0, 'rgba(120,0,10,0)'); g.addColorStop(1, 'rgba(150,0,16,1)');
        VIG = { g, w, h };
      }
      c.globalAlpha = Math.max(0, Math.min(1, a)); c.fillStyle = VIG.g; c.fillRect(0, 0, w, h); c.globalAlpha = 1;
    }
    // cinematic letterbox (boss intro)
    if (frame.cinema > 0) {
      const bh = h * 0.1 * Math.min(1, frame.cinema);
      c.fillStyle = '#05080a'; c.fillRect(0, 0, w, bh); c.fillRect(0, h - bh, w, bh);
    }
  }

  // Point on a river path at distance s, shifted across the stream by u (-1 left bank .. 1 right bank).
  function riverPoint(P, s, u, half) {
    let i = Math.min(P.length - 2, Math.max(0, Math.floor(s / 12)));
    while (i > 0 && P[i].s > s) i--;
    while (i < P.length - 2 && P[i + 1].s < s) i++;
    const a = P[i], b = P[i + 1], k = Math.max(0, Math.min(1, (s - a.s) / ((b.s - a.s) || 1)));
    const x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k, h = half(s) * u;
    return [x + a.nx * h, y + a.ny * h];
  }
  // Flow streaks: short bright ripples drifting downstream at different speeds and positions, faster in
  // the middle of the stream than near the banks, like real current.
  const STREAKS = [];
  let RIVER_BOX = null, WF_GRAD = null; // river bounding box; the waterfall's two constant gradients (world space)
  const WF_STREAK_COL = [0, 1, 2, 3].map((k) => `rgba(255,255,255,${0.22 + k * 0.08})`);
  function streaksFor(P, n, seed) {
    const r = World.mulberry(seed), L = P[P.length - 1].s, out = [];
    for (let i = 0; i < n; i++) { const u = (r() * 2 - 1) * 0.75; out.push({ u, s0: r() * L, len: 14 + r() * 30, sp: (46 + r() * 22) * (1 - Math.abs(u) * 0.55), a: 0.12 + r() * 0.2, L }); }
    return out;
  }
  function flowLayer(c, P, half, list, t) {
    // one stroke colour, each streak's alpha as globalAlpha (same result as an rgba() string per streak)
    c.lineCap = 'round'; c.strokeStyle = 'rgb(200,240,240)'; c.lineWidth = 1.6;
    for (const k of list) {
      const s = (k.s0 + t * k.sp) % k.L;
      const [x0, y0] = riverPoint(P, s, k.u, half);
      if (!inView(x0, y0, 40)) continue;
      const [x1, y1] = riverPoint(P, s + k.len * 0.5, k.u + Math.sin(s * 0.05) * 0.04, half);
      const [x2, y2] = riverPoint(P, s + k.len, k.u, half);
      const fade = Math.min(1, s / 60, (k.L - s) / 60);
      c.beginPath(); c.moveTo(x0, y0); c.quadraticCurveTo(x1, y1, x2, y2);
      c.globalAlpha = k.a * fade; c.stroke();
    }
    c.globalAlpha = 1;
  }
  function bankFoam(c, P, half, t) {
    c.save(); c.setLineDash([6, 14, 3, 18]); c.lineWidth = 1.8; c.lineJoin = 'round';
    for (const side of [1, -1]) {
      c.beginPath();
      let first = true;
      for (const p of P) {
        if (!inView(p.x, p.y, 80)) { first = true; continue; }
        const h = (half(p.s) + bankNoise(p.s, side) - 3) * side;
        const x = p.x + p.nx * h, y = p.y + p.ny * h;
        if (first) { c.moveTo(x, y); first = false; } else c.lineTo(x, y);
      }
      c.lineDashOffset = -t * 30 * side;
      c.strokeStyle = 'rgba(225,248,245,0.32)'; c.stroke();
    }
    c.restore();
  }
  function drawWater(c, t) {
    const RP = World.RIVER_OUT_PATH, half = World.riverHalfAt;
    if (!STREAKS.length) { STREAKS.push(streaksFor(RP, 140, 31), streaksFor(World.STREAM_PATH, 24, 57)); }
    if (!RIVER_BOX) { // bounding box of the river, for skipping the sheen when it is off screen
      RIVER_BOX = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      for (const p of RP) { const h = Math.abs(half(p.s)) + 4; RIVER_BOX.x0 = Math.min(RIVER_BOX.x0, p.x - h); RIVER_BOX.x1 = Math.max(RIVER_BOX.x1, p.x + h); RIVER_BOX.y0 = Math.min(RIVER_BOX.y0, p.y - h); RIVER_BOX.y1 = Math.max(RIVER_BOX.y1, p.y + h); }
    }
    c.save();
    // a faint moving sheen over the whole surface, so the water never sits still
    if (boxInView(RIVER_BOX.x0, RIVER_BOX.y0, RIVER_BOX.x1, RIVER_BOX.y1)) {
      c.globalAlpha = 0.06 + Math.sin(t * 0.7) * 0.025;
      c.fillStyle = 'rgba(150,215,220,1)';
      ribbon(c, RP, (p) => half(p.s) - 2); c.fill();
      c.globalAlpha = 1;
    }
    flowLayer(c, RP, half, STREAKS[0], t);
    bankFoam(c, RP, half, t);
    if (World.OUTER && visibleBounds.y0 < 0) { flowLayer(c, World.STREAM_PATH, () => 18, STREAKS[1], t * 1.4); bankFoam(c, World.STREAM_PATH, () => 18, t * 1.4); }
    // glints where the moonlight catches the ripples
    for (let i = 0; i < 26; i++) {
      const s = (i * 157.3 + t * 20) % RP[RP.length - 1].s, u = Math.sin(i * 12.9) * 0.6;
      const [x, y] = riverPoint(RP, s, u, half);
      const a = Math.max(0, Math.sin(t * 2.3 + i * 1.7));
      if (a > 0.6 && inView(x, y, 20)) { c.globalAlpha = (a - 0.6) * 1.6; ell(c, x, y, 3.2, 1.1, 'rgb(235,252,255)'); c.globalAlpha = 1; }
    }
    c.restore();
    const P2 = World.POND;
    // pond sheen and ripples (the ripples reach 100 x 42 around a point 20 above the centre)
    const pr = Math.max(P2.rx, P2.ry, 110);
    if (boxInView(P2.x - pr, P2.y - 20 - pr, P2.x + pr, P2.y + pr)) {
      ell(c, P2.x, P2.y, P2.rx * 0.95, P2.ry * 0.92, `rgba(150,215,220,${0.06 + Math.sin(t * 0.7) * 0.025})`);
      for (let i = 0; i < 3; i++) {
        const k = (t * 0.4 + i / 3) % 1;
        c.beginPath(); c.ellipse(P2.x, P2.y - 20, 30 + k * 70, 12 + k * 30, 0, 0, TAU);
        c.strokeStyle = `rgba(190,240,250,${0.35 * (1 - k)})`; c.lineWidth = 2; c.stroke();
      }
    }
    // waterfall: a curved, shaded sheet from the rock lip into the pond, with foam where it lands
    const WF = World.WATERFALL, top = -4, bot = P2.y - P2.ry * 0.5, hw = WF.w / 2 - 8;
    if (inView(WF.x, (top + bot) / 2, 120)) {
      c.save();
      c.beginPath();
      c.moveTo(WF.x - hw, top);
      c.bezierCurveTo(WF.x - hw - 4, top + 24, WF.x - hw - 2, bot - 22, WF.x - hw - 12, bot);
      c.lineTo(WF.x + hw + 12, bot);
      c.bezierCurveTo(WF.x + hw + 2, bot - 22, WF.x + hw + 4, top + 24, WF.x + hw, top);
      c.closePath();
      if (!WF_GRAD) { // world-space gradients with fixed stops: built once, valid under any camera transform
        const g = c.createLinearGradient(0, top, 0, bot);
        g.addColorStop(0, 'rgba(120,200,220,0.82)'); g.addColorStop(0.5, 'rgba(90,170,200,0.72)'); g.addColorStop(1, 'rgba(220,246,252,0.88)');
        const sg = c.createLinearGradient(WF.x - hw - 12, 0, WF.x + hw + 12, 0);
        sg.addColorStop(0, 'rgba(8,40,60,0.45)'); sg.addColorStop(0.22, 'rgba(8,40,60,0)'); sg.addColorStop(0.7, 'rgba(255,255,255,0.08)'); sg.addColorStop(1, 'rgba(8,40,60,0.4)');
        WF_GRAD = { g, sg };
      }
      c.fillStyle = WF_GRAD.g; c.fill();
      c.clip();
      c.fillStyle = WF_GRAD.sg; c.fillRect(WF.x - hw - 14, top, hw * 2 + 28, bot - top);
      for (let i = 0; i < 13; i++) {
        const x = WF.x - hw + 4 + i * ((hw * 2 - 8) / 12) + Math.sin(i * 7.1) * 2, sp = 150 + (i * 37) % 60, off = (t * sp + i * 41) % 70;
        for (let yy = top - 70 + off; yy < bot; yy += 70) line(c, [[x, yy], [x + 0.5, yy + 26 + (i % 3) * 6]], WF_STREAK_COL[i % 4], 1.6 + (i % 2));
      }
      c.restore();
      line(c, [[WF.x - hw + 4, top + 2], [WF.x + hw - 4, top + 2]], 'rgba(235,252,255,0.35)', 2); // water curling over the lip
      for (let i = 0; i < 4; i++) { // spray mist rising where the falls hit the pond
        const k = (t * 0.25 + i / 4) % 1;
        glowRGB(c, WF.x + Math.sin(i * 2.4 + t * 0.6) * hw * 0.6, bot - k * 40, 46 + k * 30, '220,244,250', 0.22 * (1 - k));
      }
      for (let i = 0; i < 5; i++) { // foam
        const k = (t * 0.9 + i / 5) % 1, fx = WF.x + (i - 2) * hw * 0.42;
        c.globalAlpha = 0.55 * (1 - k); ell(c, fx, bot + 2 + k * 6, 16 + k * 14, 6 + k * 4, 'rgb(240,252,255)');
      }
      c.globalAlpha = 1;
      ell(c, WF.x, bot + 4, hw + 16, 9, 'rgba(235,250,255,0.35)');
    }
    if (inView(WF.x, P2.y, 80) && Math.random() < 0.6 * EMIT) part(WF.x + (Math.random() - 0.5) * WF.w * 0.8, P2.y - 30, { vx: (Math.random() - 0.5) * 60, vy: -40 - Math.random() * 40, life: 0.8, max: 0.8, size: 4, color: 'rgba(230,250,255,0.6)', add: false, grav: 60 });
  }

  /** Depth haze over the decorative forest: clear at the map edge, deep green-blue toward the far trees. */
  function outerHaze(c) {
    const M = World.OUTER; if (!M) return;
    const b = visibleBounds; if (b.x0 > 0 && b.y0 > 0 && b.x1 < W && b.y1 < H) return;
    if (!HAZE) { // four world-space bands with fixed gradients, built once
      const col = (a) => `rgba(8,24,22,${a})`;
      const band = (x0, y0, x1, y1, gx0, gy0, gx1, gy1) => {
        const g = c.createLinearGradient(gx0, gy0, gx1, gy1);
        g.addColorStop(0, col(0)); g.addColorStop(0.35, col(0.18)); g.addColorStop(1, col(0.62));
        return { x0, y0, x1, y1, g };
      };
      HAZE = [band(-M, -M, W + M, 0, 0, 0, 0, -M), band(-M, H, W + M, H + M, 0, H, 0, H + M), band(-M, 0, 0, H, 0, 0, -M, 0), band(W, 0, W + M, H, W, 0, W + M, 0)];
    }
    for (const k of HAZE) if (boxInView(k.x0, k.y0, k.x1, k.y1)) { c.fillStyle = k.g; c.fillRect(k.x0, k.y0, k.x1 - k.x0, k.y1 - k.y0); }
  }
  let HAZE = null;

  const flies = [];
  function ambient(c, t) {
    if (!flies.length) for (let i = 0; i < 70; i++) flies.push({ x: rng() * W, y: rng() * H, p: rng() * 10, s: 0.5 + rng() });
    c.save(); c.globalCompositeOperation = 'lighter';
    for (const f of flies) {
      const x = f.x + Math.sin(t * 0.3 * f.s + f.p) * 40, y = f.y + Math.cos(t * 0.4 * f.s + f.p * 2) * 30;
      if (!inView(x, y, 20)) continue;
      const a = 0.4 + Math.sin(t * 3 * f.s + f.p) * 0.4;
      if (a <= 0.05) continue;
      glowRGB(c, x, y, 10, '220,255,160', a * 0.6);
      c.globalAlpha = a; ell(c, x, y, 1.4, 1.4, 'rgb(255,255,220)'); c.globalAlpha = 1;
    }
    c.restore();
    // drifting leaves
    if (Math.random() < 0.08 * EMIT) part(visibleBounds.x0 + Math.random() * (visibleBounds.x1 - visibleBounds.x0), visibleBounds.y0 - 10, { kind: 'leaf', vx: 20 + Math.random() * 30, vy: 40 + Math.random() * 30, life: 6, max: 6, size: 4, color: Math.random() < 0.5 ? '#7cc36a' : '#d4a050', add: false, drag: 1 });
  }

  function drawRing(c, r, t) {
    c.save();
    c.beginPath();
    // tint everything outside the ring: the rect spans the whole view (the camera shows up to ~300 units past
    // the map edge) and the whole ring, so the even-odd fill never leaves an untinted strip or tints inside
    const b = visibleBounds;
    const x0 = Math.min(-200, b.x0, CX - r) - 40, y0 = Math.min(-200, b.y0, CY - r * 0.9) - 40;
    const x1 = Math.max(W + 200, b.x1, CX + r) + 40, y1 = Math.max(H + 200, b.y1, CY + r * 0.9) + 40;
    c.rect(x0, y0, x1 - x0, y1 - y0);
    c.ellipse(CX, CY, r, r * 0.9, 0, 0, TAU);
    c.fillStyle = 'rgba(70,20,90,0.36)';
    c.fill('evenodd');
    c.beginPath(); c.ellipse(CX, CY, r, r * 0.9, 0, 0, TAU);
    c.strokeStyle = `rgba(200,120,255,${0.6 + Math.sin(t * 5) * 0.2})`; c.lineWidth = 5; c.stroke();
    c.restore();
  }

  // ------------------------------------------------------------ minimap --
  let miniBase = null;
  // Round minimap: the whole realm scaled to the circle's width (corners are border forest and fall outside),
  // centred vertically, on a dark forest backdrop.
  function minimap(c, snap, me, w, h) {
    const k = Math.min(w / W, h / H) * (w === h ? 1.06 : 1), ox = (w - W * k) / 2, oy = (h - H * k) / 2;
    if (!miniBase) {
      miniBase = mk(w * 2, h * 2);
      const m = miniBase.getContext('2d');
      m.fillStyle = '#0f2a24'; m.fillRect(0, 0, w * 2, h * 2);
      m.setTransform(2 * k, 0, 0, 2 * k, 2 * ox, 2 * oy);
      m.fillStyle = '#24503f'; m.fillRect(0, 0, W, H);
      for (const p of World.PATHS) line(m, p, '#8a7752', 40);
      line(m, World.RIVER, '#3a8fb0', World.RIVER_HALF * 2);
      ell(m, World.POND.x, World.POND.y, World.POND.rx, World.POND.ry, '#3a8fb0');
      ell(m, World.BOG.x, World.BOG.y, World.BOG.rx, World.BOG.ry, '#3d4a2a');
      ell(m, CX, CY, ARENA_R, ARENA_R, '#5a6a6c');
      for (const [x, y, s] of World.TREES) ell(m, x, y, 26 * s, 26 * s, '#143128');
      for (const b of World.BRIDGES) line(m, [[b.x - 60, b.y], [b.x + 60, b.y]], '#9b7349', 30);
    }
    c.clearRect(0, 0, w, h);
    c.drawImage(miniBase, 0, 0, w, h);
    c.save(); c.translate(ox, oy);
    const sx = k, sy = k;
    const portalsOpen = snap.phase === 'extract' || snap.phase === 'panic';
    for (const p of World.PORTALS) { ell(c, p.x * sx, p.y * sy, 4, 4, portalsOpen ? '#bff6ff' : 'rgba(150,180,200,0.5)'); }
    for (const ch of World.CHESTS) { const s = snap.chests[ch.id]; if (s && !s.open && !ch.hidden) { c.fillStyle = '#ffd76a'; c.fillRect(ch.x * sx - 1.5, ch.y * sy - 1.5, 3, 3); } }
    for (const cd of World.CAULDRONS) ell(c, cd.x * sx, cd.y * sy, 2.5, 2.5, '#7dffbf');
    for (const m of snap.monsters) if (m.alive && (m.kind === 'boss' || m.kind.startsWith('elite'))) ell(c, m.x * sx, m.y * sy, m.kind === 'boss' ? 5 : 3.5, m.kind === 'boss' ? 5 : 3.5, '#ff7a6a');
    if (snap.ringR < 1400) { c.beginPath(); c.ellipse(CX * sx, CY * sy, snap.ringR * sx, snap.ringR * 0.9 * sy, 0, 0, TAU); c.strokeStyle = '#c080ff'; c.lineWidth = 1.5; c.stroke(); }
    for (const p of snap.players) {
      if (!p.alive || p.extracted || p.concealed || p.x == null) continue;
      const col = HEROES[p.hero].color;
      ell(c, p.x * sx, p.y * sy, p.id === me ? 4 : 3, p.id === me ? 4 : 3, col);
      if (p.id === me) { c.beginPath(); c.arc(p.x * sx, p.y * sy, 6, 0, TAU); c.strokeStyle = '#fff'; c.lineWidth = 1.2; c.stroke(); }
    }
    c.restore();
  }

  // ---------------------------------------------------- event-driven FX ---
  const chestOpenAt = {}; // chestId -> fx.t when opened (lid-pop animation)
  const GHOSTS = [], GHOST_NEXT = new Map(); // dash afterimages {p, t0}; wizard id -> earliest next spawn time
  // When a wizard kills a wizard, the victim's essence visibly streams into the killer: a gold river of
  // orbs that homes in on them. It shows the rule (kill = take their essence) with no words.
  const STEALS = [];
  function drawSteals(c, snap) {
    for (let i = STEALS.length - 1; i >= 0; i--) {
      const st = STEALS[i], k = (fx.t - st.t0) / 1.1;
      const to = snap.players[st.killer];
      if (k >= 1 || !to || to.x == null) { STEALS.splice(i, 1); continue; }
      const tx = to.x, ty = to.y - 40;
      c.save(); c.globalCompositeOperation = 'lighter';
      for (let j = 0; j < 16; j++) {
        const q = Math.min(1, Math.max(0, k * 1.5 - j * 0.03)); if (q <= 0 || q >= 1) continue;
        const e = q * q * (3 - 2 * q), arc = Math.sin(q * Math.PI) * (70 + (j % 4) * 14);
        const x = st.x + (tx - st.x) * e + Math.sin(j * 2.3) * 18 * (1 - q), y = st.y - 30 + (ty - st.y + 30) * e - arc;
        glow(c, x, y, 13, 'rgba(255,215,106,0.8)');
        ell(c, x, y, 3.4, 3.4, '#fff2b8');
      }
      c.restore();
      if (!st.landed && k > 0.75) { st.landed = true; burst(tx, ty, '#ffd76a', 18, 150, { kind: 'star', life: 0.6, size: 2.6 }); ring(tx, ty + 30, 50, '#ffd76a', 0.4, 4); }
    }
  }
  function onEvent(e, snap, me, settings) {
    const col = FX_COLORS[e.fx] || '#ffffff';
    const mp = snap && snap.players[me];
    const dMe = mp && mp.x != null && e.x != null ? Math.hypot(e.x - mp.x, e.y - mp.y) : 0;
    const near = dMe < 650;
    const involvesMe = e.target === me || e.src === me || e.killer === me || e.slot === me || e.owner === me;
    switch (e.type) {
      case 'kill': {
        const v = snap && snap.players[e.victim];
        if (e.killer >= 0 && v && v.x != null) STEALS.push({ x: v.x, y: v.y, killer: e.killer, t0: fx.t });
        if (e.killer === me) { const k = snap.players[me]; if (k && k.x != null) text(k.x, k.y - 110, 'ESSENCE STOLEN', '#ffd76a', 20, 1.4, true); }
        break;
      }
      case 'hit': {
        if (e.fx && FX_COLORS[e.fx] && ['ember', 'frost', 'bramble', 'vesper', 'sol'].includes(e.fx)) elementBurst(e.fx, e.x, e.y - 20, e.amount > 20 ? 1.4 : 0.9);
        else burst(e.x, e.y - 18, col, e.amount > 20 ? 14 : 7, 170, { kind: 'spark', life: 0.35, size: 2.5 });
        if (e.amount > 0) {
          const big = e.amount >= 25 || e.crit;
          text(e.x, e.y - 52, String(e.amount), e.target === me ? '#ff7a7a' : e.crit ? '#ffd76a' : e.src === me ? '#ffffff' : '#d8dde8', big ? 24 : e.src === me ? 17 : 14, big ? 1.1 : 0.85);
        }
        if (e.target === me && e.amount > 0) { addShake(0.18 + e.amount / 55); flash(0.35, '#ff3030'); if (e.amount >= 20) hitstop(0.05); }
        else if (e.src === me && e.amount > 0) addShake(Math.min(0.12, e.amount / 200));
        break;
      }
      case 'impact': elementBurst(e.fx, e.x, e.y, 0.7); break;
      case 'explode':
        burst(e.x, e.y - 10, col, e.big ? 46 : 22, e.big ? 340 : 220, { life: 0.6, size: e.big ? 6 : 4 });
        burst(e.x, e.y - 10, '#fff4d0', e.big ? 16 : 6, e.big ? 420 : 260, { kind: 'spark', life: 0.3, size: 3 });
        ring(e.x, e.y, e.r || 60, col, 0.5, 6);
        if (e.big) { chunks(e.x, e.y, '#4a3530', 14, 260, 7); punch(0.04); }
        if (near) addShake(e.big ? 0.6 : 0.2);
        break;
      case 'slam':
        ring(e.x, e.y, e.r, e.kind === 'boss' ? '#7dfcd8' : '#d8c8a0', 0.45, 7);
        ring(e.x, e.y, e.r * 0.6, '#ffffff', 0.25, 3);
        burst(e.x, e.y, '#a89878', 18, 170, { add: false, life: 0.6, size: 4, up: 40, flat: true });
        chunks(e.x, e.y, '#7d705e', e.kind === 'boss' ? 10 : 5, 200, 5);
        if (near) addShake((e.big ? 0.7 : 0.25) * (1 - dMe / 900));
        break;
      case 'death': {
        if (e.wizard) {
          const victim = snap && snap.players[e.target];
          const hc = victim ? HEROES[victim.hero].color : '#ffffff';
          chunks(e.x, e.y - 20, hc, 22, 300, 7);
          chunks(e.x, e.y - 20, HEROES[victim ? victim.hero : 0].dark, 12, 240, 6);
          burst(e.x, e.y - 24, '#ffffff', 30, 320, { kind: 'spark', life: 0.5, size: 3 });
          ring(e.x, e.y, 120, '#ffffff', 0.7, 7); ring(e.x, e.y, 70, hc, 0.5, 5);
          for (let i = 0; i < 8; i++) part(e.x + (Math.random() - 0.5) * 20, e.y - 30, { vy: -60 - Math.random() * 50, vx: (Math.random() - 0.5) * 30, life: 1.6, max: 1.6, size: 5, color: hexA(hc, 0.8), drag: 0.95 });
          if (near) { addShake(0.7); flash(0.3, '#ffffff'); }
          if (e.killer === me || e.target === me) { hitstop(0.12); punch(0.06); }
        } else {
          const mc = MONSTER_COL[e.monster] || '#c8ffb0';
          const big = e.monster === 'boss' ? 3 : e.monster && e.monster.startsWith('elite') ? 2 : 1;
          chunks(e.x, e.y - 14, mc, 10 * big, 220 + big * 60, 5 + big);
          burst(e.x, e.y - 20, mc, 14 * big, 200 * big, { life: 0.6, size: 4 });
          ring(e.x, e.y, 50 * big, '#ffffff', 0.5, 4 + big);
          if (e.monster === 'slime') burst(e.x, e.y, '#bfffc4', 10, 140, { add: false, life: 0.7, size: 4, grav: 400, up: 120, floor: 10 });
          if (big >= 2 && near) { addShake(0.5 * big); hitstop(0.08 * big); punch(0.03 * big); }
          if (e.monster === 'boss') { burst(e.x, e.y - 60, '#7dfcd8', 140, 460, { life: 1.6, size: 6 }); ring(e.x, e.y, 320, '#7dfcd8', 1.2, 12); flash(0.8, '#d8fff4'); fx.slowmo = 1.4; }
        }
        break;
      }
      case 'dash':
        burst(e.x, e.y - 6, 'rgba(220,240,255,0.7)', 12, 90, { add: false, life: 0.4, size: 5, flat: true });
        ring(e.x, e.y, 34, 'rgba(220,240,255,0.8)', 0.25, 3);
        break;
      case 'dodge': text(e.x, e.y - 62, 'DODGE', '#bff6ff', 14, 0.8); break;
      case 'ability':
        if (e.name === 'nova') { ring(e.x, e.y, 130, '#bff4ff', 0.5, 8); burst(e.x, e.y - 10, '#e6fbff', 30, 280, { kind: 'shard', life: 0.5, size: 3 }); if (near) addShake(0.15); }
        else if (e.name === 'blink') { burst(e.x, e.y - 20, '#c59bff', 22, 170, { kind: 'star', life: 0.5, size: 2.5 }); burst(e.x2, e.y2 - 20, '#e9d6ff', 22, 170, { kind: 'star', life: 0.5, size: 2.5 }); ring(e.x2, e.y2, 50, '#c59bff', 0.35, 4); }
        else if (e.name === 'shield') { ring(e.x, e.y, 90, '#ffe9a0', 0.5, 6); burst(e.x, e.y - 30, '#fff4c9', 16, 120, { kind: 'star', life: 0.6, size: 2.5 }); }
        else if (e.name === 'trap') { ring(e.x, e.y, 40, '#b4f06e', 0.4, 3); burst(e.x, e.y, '#7cc36a', 8, 80, { kind: 'leaf', add: false, life: 0.6, size: 3, grav: 100 }); }
        else if (e.name === 'burst') { ring(e.x, e.y, 125, '#ffb070', 0.35, 5); burst(e.x, e.y - 10, '#ffb347', 24, 300, { kind: 'spark', life: 0.35 }); if (near) addShake(0.2); }
        break;
      case 'ult': {
        const hc = FX_COLORS[e.hero] || '#ffffff';
        ring(e.x, e.y, 200, hc, 0.8, 10); ring(e.x, e.y, 120, '#ffffff', 0.4, 4);
        burst(e.x, e.y - 30, hc, 50, 380, { kind: 'spark', life: 0.6, size: 3 });
        if (e.hero === 'sol') { burst(e.x, e.y - 30, '#fff4c9', 60, 360, { kind: 'star', life: 0.7, size: 3 }); flash(0.5, '#fff6c0'); }
        if (e.hero === 'bramble') burst(e.x, e.y, '#7cc36a', 40, 240, { kind: 'leaf', add: false, life: 1, size: 5, drag: 0.8, grav: 60 });
        if (e.owner === me) { addShake(0.4); punch(0.05); hitstop(0.06); }
        else if (near) addShake(0.25);
        break;
      }
      case 'heal': burst(e.x, e.y - 20, '#9dff9a', 18, 80, { up: 70, life: 0.9, kind: 'star', size: 2.5 }); ring(e.x, e.y, 50, '#9dff9a', 0.4, 3); text(e.x, e.y - 64, '+' + e.amount, '#9dff9a', 18); break;
      case 'pickup': {
        const pc = e.kind === 'essence' ? '#ffd76a' : e.kind === 'potion' ? '#ff8aa0' : '#8ef0b8';
        burst(e.x, e.y - 8, pc, 10, 100, { life: 0.45, kind: 'star', size: 2.2 });
        ring(e.x, e.y - 4, 22, pc, 0.25, 2);
        if (e.owner === me && e.kind === 'essence') text(e.x, e.y - 34, '+' + e.value, '#ffd76a', 15, 0.8);
        break;
      }
      case 'chestOpen':
        chestOpenAt[e.chestId] = fx.t;
        burst(e.x, e.y - 24, '#ffd76a', 34, 230, { up: 110, life: 0.9, kind: 'star', size: 3 });
        chunks(e.x, e.y - 20, '#ffcf4a', 14, 220, 4);
        ring(e.x, e.y, 70, '#ffd76a', 0.5, 5);
        if (e.slot === me) { addShake(0.15); punch(0.03); }
        break;
      case 'chestLoot':
        if (mp) text(mp.x, mp.y - 96, (e.rare ? 'RARE RELIC  +' : '+') + e.value + ' ESSENCE', '#ffe28a', e.rare ? 26 : 19, 1.5, true);
        if (e.rare) { hitstop(0.08); flash(0.4, '#ffe9a0'); }
        break;
      case 'chestOpened': if (e.slot === me && mp) text(mp.x, mp.y - 96, 'SEALED LOOT', '#e2b8ff', 19, 1.5, true); break;
      case 'break': burst(e.x, e.y - 10, e.kind === 'barrel' ? '#a87048' : '#c9a2ff', 10, 200, { add: e.kind !== 'barrel', life: 0.6, size: 4, grav: 300, up: 100 }); chunks(e.x, e.y - 10, e.kind === 'barrel' ? '#8a5a34' : '#9a7ad8', 10, 220, 5); break;
      case 'brew': burst(e.x, e.y - 50, '#7dffbf', 30, 170, { up: 130, life: 1, kind: 'star', size: 2.5 }); ring(e.x, e.y - 30, 60, '#7dffbf', 0.5, 4); break;
      case 'hexThrow': if (e.slot === me) punch(0.01); break;
      case 'flaskSplash': { // a flask on a rival wizard: a burst in its colour and what it does
        const col = `rgb(${FLASK_RGB[e.element] || FLASK_RGB[0]})`;
        burst(e.x, e.y - 24, col, 30, 210, { up: 80, life: 0.7, size: 3.2 });
        ring(e.x, e.y, 64, col, 0.45, 5);
        chunks(e.x, e.y - 30, '#e8f4ff', 8, 200, 3); // glass
        text(e.x, e.y - 92, e.word, col, 20, 1.3, true);
        break;
      }
      case 'hexLand': ring(e.x, e.y, 70, '#d38bff', 0.5, 4); burst(e.x, e.y - 20, '#d38bff', 20, 170, { life: 0.5, kind: 'star', size: 2.4 }); break;
      case 'hexResult': {
        const label = A.HEX_CODES[e.code];
        const colr = ['#9aa4b8', '#ffffff', '#ffd76a', '#e2b8ff'][e.code];
        text(e.x, e.y - 104, label, colr, e.code >= 2 ? 28 : 19, 1.7, e.code >= 2);
        if (e.amount) text(e.x, e.y - 76, String(e.amount), colr, e.code >= 2 ? 24 : 18, 1.2);
        burst(e.x, e.y - 30, e.code >= 2 ? '#ffd76a' : '#d38bff', e.code >= 2 ? 60 : 20, e.code >= 2 ? 360 : 180, { kind: 'spark', life: 0.6 });
        if (e.code === 0) burst(e.x, e.y - 30, '#6a7488', 12, 90, { add: false, life: 0.6, size: 4, up: 30 });
        if (e.code === 2) { ring(e.x, e.y - 30, 110, '#ffd76a', 0.6, 8); if (e.slot === me) { hitstop(0.1); addShake(0.45); punch(0.05); flash(0.25, '#fff0b0'); } }
        if (e.code === 3) {
          ring(e.x, e.y - 60, 170, '#e8dcff', 0.9, 12); ring(e.x, e.y - 60, 90, '#ffffff', 0.5, 6);
          burst(e.x, e.y - 60, '#e8dcff', 40, 420, { kind: 'shard', life: 0.9, size: 5 });
          addShake(1); flash(0.6, '#e8dcff'); hitstop(0.16); punch(0.08);
        }
        break;
      }
      case 'hexUnresolved': text(e.x, e.y - 90, 'UNRESOLVED', '#9aa4b8', 16, 1.6); break;
      case 'hexFizzle': burst(e.x, e.y, '#7a6a90', 10, 80, { add: false, life: 0.5 }); break;
      case 'extractStart': ring(e.x, e.y, 90, '#bff6ff', 0.6, 4); break;
      case 'extract':
        burst(e.x, e.y - 30, '#bff6ff', 80, 320, { up: 150, life: 1.2, size: 4, kind: 'star' });
        ring(e.x, e.y, 150, '#bff6ff', 0.9, 8); ring(e.x, e.y, 80, '#ffffff', 0.5, 4);
        for (let i = 0; i < 24; i++) part(e.x + (Math.random() - 0.5) * 30, e.y - Math.random() * 40, { vy: -320 - Math.random() * 300, life: 0.9, max: 0.9, size: 3, kind: 'spark', color: '#e8fdff', drag: 0.99 });
        if (e.slot === me) { fx.slowmo = 1.3; flash(0.7, '#e8fdff'); punch(0.1); }
        break;
      case 'thorn': burst(e.x, e.y - 8, '#c3e07a', 12, 130, { kind: 'shard', life: 0.4, size: 2.5 }); break;
      case 'eliteSpawn': case 'bossSpawn':
        burst(e.x, e.y - 40, '#7dfcd8', 90, 380, { life: 1.3, size: 5 });
        chunks(e.x, e.y, '#5a5048', 16, 260, 7);
        ring(e.x, e.y, 220, '#7dfcd8', 1.1, 10); ring(e.x, e.y, 120, '#ffffff', 0.6, 5);
        addShake(e.type === 'bossSpawn' ? 0.9 : 0.5);
        break;
      case 'roar': ring(e.x, e.y - 40, 170, '#7dfcd8', 0.6, 7); if (near) addShake(0.3); break;
      case 'enrage': ring(e.x, e.y - 40, 240, '#ff6a5a', 0.9, 12); burst(e.x, e.y - 50, '#ff6a5a', 40, 300, { kind: 'spark', life: 0.6 }); addShake(0.8); break;
      case 'summon': ring(e.x, e.y, 90, '#c9a2ff', 0.6, 4); burst(e.x, e.y - 20, '#c9a2ff', 16, 140, { kind: 'star', life: 0.5 }); break;
      case 'cast': {
        // muzzle flash at the staff tip, in the caster's element
        const cp = snap && snap.players[e.owner];
        const a = cp && cp.aim != null ? cp.aim : 0;
        elementBurst(e.fx, e.x + Math.cos(a) * 26, e.y - 24 + Math.sin(a) * 26, e.owner === me ? 0.55 : 0.4);
        break;
      }
      case 'shieldHit': ring(e.x, e.y - 24, 34, '#ffe9a0', 0.25, 3); burst(e.x, e.y - 24, '#fff4c9', 6, 120, { kind: 'spark', life: 0.25 }); break;
    }
  }

  // portrait for menus
  function portrait(canvas, hero, t = 0) {
    const c = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    c.clearRect(0, 0, w, h);
    const hh = HEROES[hero];
    const g = c.createRadialGradient(w / 2, h * 0.62, 4, w / 2, h * 0.62, w * 0.6);
    g.addColorStop(0, hexA(hh.color, 0.45)); g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g; c.fillRect(0, 0, w, h);
    const im = ART.img['hero-' + hh.key];
    if (im) {
      // painted hero: head and torso fill the frame, gentle breathing bob
      const dh = h * 1.6, dw = (dh * im.width) / im.height;
      const bob = Math.sin(t * 2.4 + hero) * h * 0.012;
      c.imageSmoothingQuality = 'high';
      c.drawImage(im, (w - dw) / 2, h * 0.02 + bob, dw, dh);
      return;
    }
    c.save();
    drawWizard(c, { id: hero, hero, x: w / 2, y: h * 0.86, face: 0, aim: 0.0, moving: false, castT: (Math.sin(t * 1.5) > 0.85 ? 0.2 : 0), st: {} }, t, { scale: h / 136 });
    c.restore();
  }

  /**
   * Forget everything that belongs to the scene being left: motion trackers (so a wizard does not crossfade from
   * the menu demo's hero), last-seen monsters and wizards (so demo monsters do not dissolve at match start),
   * corpses, fallen wizards, dash afterimages, shot trails, boss ward state, essence streams, chest lid timers,
   * particles, floating text and the shake / flash / hit-stop / slow-mo / zoom punch. Baked art is kept.
   * Call on every switch between the menu demo and a match (both ways), before the first frame of the new scene.
   */
  function reset() {
    MOTION.clear(); LAST_MON.clear(); LAST_WIZ.clear(); BOSS_FX.clear(); trails.clear(); GHOST_NEXT.clear();
    CORPSES.length = 0; FALLEN.length = 0; GHOSTS.length = 0; STEALS.length = 0; TEXTS.length = 0;
    for (const k of Object.keys(chestOpenAt)) delete chestOpenAt[k];
    nP = 0;
    fx.shake = 0; fx.flash = 0; fx.hitstop = 0; fx.slowmo = 0; fx.zoomPunch = 0;
  }

  window.Art = { DEBUG, render, updateFX, onEvent, minimap, portrait, drawWizard, drawMonster, fx, FX_COLORS, burst, ring, text, hexA, addShake, hitstop, flash, punch, elementBurst, reset, prewarm, particleCount: () => nP };
})();
