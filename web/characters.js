/*
 * Potion Panic: Cursed Realms: painted character art (heroes, monsters, elites, boss).
 * Original procedural artwork drawn with Canvas 2D at runtime: gradient shading lit from the top-left,
 * cel shadows, ink outlines, expressive eyes with blinks, and secondary motion (capes, hats, flames).
 * Coordinates: local space, feet at (0, 0), +x is the facing direction (the caller flips for left).
 */
(function () {
  'use strict';
  const TAU = Math.PI * 2;

  // ------------------------------------------------------------- colour --
  function rgb(h) { const n = parseInt(h.slice(1, 7), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  function hex(r, g, b) { return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1); }
  /** k > 0 lightens toward white, k < 0 darkens toward a deep violet-black (keeps shadows colourful). */
  function tone(h, k) {
    const [r, g, b] = rgb(h);
    const [tr, tg, tb] = k < 0 ? [18, 10, 34] : [255, 250, 236];
    const a = Math.min(1, Math.abs(k));
    return hex(Math.round(r + (tr - r) * a), Math.round(g + (tg - g) * a), Math.round(b + (tb - b) * a));
  }
  function rgba(h, a) { const [r, g, b] = rgb(h); return `rgba(${r},${g},${b},${a})`; }

  // Gradients live in user space, so one gradient object per (context, colour, span) is reused every frame.
  const GC = new WeakMap();
  function lin(c, base, y0, y1, hi, lo) {
    let m = GC.get(c);
    if (!m) { m = new Map(); GC.set(c, m); }
    const key = `${base}|${y0}|${y1}|${hi}|${lo}`;
    let g = m.get(key);
    if (!g) {
      g = c.createLinearGradient(-6, y0, 6, y1);
      g.addColorStop(0, tone(base, hi));
      g.addColorStop(0.5, base);
      g.addColorStop(1, tone(base, -lo));
      if (m.size > 900) m.clear();
      m.set(key, g);
    }
    return g;
  }

  // ------------------------------------------------------------ painters --
  /**
   * Paint a closed shape: gradient fill, cel shadow on the right (away from the light), ink outline.
   * o: { y0, y1 (gradient span), cx, w (half width, places the cel shadow), hi, lo, lw, line, shade, flat }
   */
  function shape(c, build, base, o = {}) {
    const y0 = o.y0 != null ? o.y0 : -60, y1 = o.y1 != null ? o.y1 : 0;
    c.beginPath(); build(c);
    c.fillStyle = o.flat ? base : lin(c, base, y0, y1, o.hi != null ? o.hi : 0.3, o.lo != null ? o.lo : 0.32);
    c.fill();
    if (o.shade !== false) {
      const w = o.w || 16, cx = o.cx || 0;
      c.save(); c.clip();
      c.beginPath(); c.ellipse(cx + w * 1.05, (y0 + y1) / 2 + 2, w * 0.72, Math.abs(y1 - y0) * 0.8, 0, 0, TAU);
      c.fillStyle = 'rgba(30,12,60,0.22)'; c.fill();
      c.restore();
    }
    if (o.line !== false) {
      c.beginPath(); build(c);
      c.lineJoin = 'round'; c.lineCap = 'round';
      c.lineWidth = o.lw || 2; c.strokeStyle = o.line || tone(base, -0.68); c.stroke();
    }
  }
  function ell(c, x, y, rx, ry, fill) { c.beginPath(); c.ellipse(x, y, Math.max(0.1, rx), Math.max(0.1, ry), 0, 0, TAU); c.fillStyle = fill; c.fill(); }
  function blob(c, x, y, rx, ry, base, o = {}) {
    shape(c, (k) => k.ellipse(x, y, rx, ry, o.rot || 0, 0, TAU), base, Object.assign({ y0: y - ry, y1: y + ry, cx: x, w: rx }, o));
  }
  /** Inked stroke: dark outline under a coloured line. */
  function stick(c, pts, col, w, ink) {
    const go = () => { c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); };
    c.lineCap = 'round'; c.lineJoin = 'round';
    go(); c.strokeStyle = ink || tone(col, -0.7); c.lineWidth = w + 2.4; c.stroke();
    go(); c.strokeStyle = col; c.lineWidth = w; c.stroke();
  }
  function curve(c, pts, col, w) {
    c.beginPath(); c.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      c.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
    }
    const l = pts[pts.length - 1]; c.lineTo(l[0], l[1]);
    c.strokeStyle = col; c.lineWidth = w; c.lineCap = 'round'; c.stroke();
  }
  // Cached radial glow sprites (cheap on integrated GPUs).
  const GLOW = new Map();
  function glow(c, x, y, r, col, a = 1) {
    if (r < 1 || a <= 0.01) return;
    let sp = GLOW.get(col);
    if (!sp) {
      sp = document.createElement('canvas'); sp.width = sp.height = 64;
      const g = sp.getContext('2d'), [R, G, B] = rgb(col);
      const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      gr.addColorStop(0, `rgba(${R},${G},${B},1)`); gr.addColorStop(0.4, `rgba(${R},${G},${B},0.42)`); gr.addColorStop(1, `rgba(${R},${G},${B},0)`);
      g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
      GLOW.set(col, sp);
    }
    const prev = c.globalAlpha; c.globalAlpha = prev * Math.min(1, a);
    c.drawImage(sp, x - r, y - r, r * 2, r * 2);
    c.globalAlpha = prev;
  }
  function sparkle(c, x, y, s, col) {
    c.beginPath();
    c.moveTo(x, y - s); c.quadraticCurveTo(x, y, x + s, y); c.quadraticCurveTo(x, y, x, y + s); c.quadraticCurveTo(x, y, x - s, y); c.quadraticCurveTo(x, y, x, y - s);
    c.fillStyle = col; c.fill();
  }
  function gem(c, x, y, s, base, glowCol, t) {
    glow(c, x, y, s * 3.2, glowCol, 0.75 + 0.2 * Math.sin(t * 5));
    shape(c, (k) => { k.moveTo(x, y - s * 1.5); k.lineTo(x + s, y); k.lineTo(x, y + s * 1.2); k.lineTo(x - s, y); k.closePath(); }, base, { y0: y - s * 1.5, y1: y + s * 1.2, cx: x, w: s, lw: 1.3, hi: 0.6 });
    c.beginPath(); c.moveTo(x - s * 0.45, y - s * 0.2); c.lineTo(x, y - s * 1.1); c.strokeStyle = 'rgba(255,255,255,0.85)'; c.lineWidth = 1; c.stroke();
  }

  // --------------------------------------------------------------- faces --
  const INK = '#24161f';
  function eyes(c, x, y, o = {}) {
    const s = o.size || 1, gap = o.gap || 4.8, look = o.look != null ? o.look : 0.9;
    for (const sx of [-1, 1]) {
      const ex = x + sx * gap;
      if (o.blink) {
        c.beginPath(); c.moveTo(ex - 2.8 * s, y + 0.4); c.quadraticCurveTo(ex, y + 2.4 * s, ex + 2.8 * s, y + 0.4);
        c.strokeStyle = INK; c.lineWidth = 1.5; c.lineCap = 'round'; c.stroke();
      } else {
        c.beginPath(); c.ellipse(ex, y, 2.9 * s, 3.7 * s, 0, 0, TAU); c.fillStyle = '#fffdf6'; c.fill();
        c.lineWidth = 1.1; c.strokeStyle = INK; c.stroke();
        ell(c, ex + look * s, y + 0.5 * s, 2.1 * s, 2.7 * s, o.iris || '#6a4026');
        ell(c, ex + look * s + 0.15, y + 0.8 * s, 1.15 * s, 1.55 * s, '#140c16');
        ell(c, ex + look * s - 0.8 * s, y - 1.1 * s, 0.9 * s, 0.9 * s, '#ffffff');
        ell(c, ex + look * s + 0.9 * s, y + 1.6 * s, 0.45 * s, 0.45 * s, 'rgba(255,255,255,0.8)');
      }
      if (o.brow) {
        c.beginPath(); c.moveTo(ex + sx * 3 * s, y - 5.6 * s); c.lineTo(ex - sx * 2.6 * s, y - (o.angry ? 3.6 : 5.2) * s);
        c.strokeStyle = o.brow; c.lineWidth = 1.6; c.lineCap = 'round'; c.stroke();
      }
    }
  }
  function face(c, x, y, r, skin, o = {}) {
    blob(c, x, y, r, r * 0.94, skin, { lw: 1.8, lo: 0.18 });
    c.globalAlpha = 0.32;
    ell(c, x - r * 0.48, y + r * 0.38, 2.6, 1.6, '#ff6f6f'); ell(c, x + r * 0.62, y + r * 0.38, 2.4, 1.5, '#ff6f6f');
    c.globalAlpha = 1;
    eyes(c, x + 1.2, y - 0.5, o);
    c.beginPath();
    if (o.grin) { c.moveTo(x - 1, y + 4.2); c.quadraticCurveTo(x + 2.4, y + 7.6, x + 5, y + 4); c.closePath(); c.fillStyle = '#6a1f24'; c.fill(); }
    else { c.moveTo(x, y + 4.6); c.quadraticCurveTo(x + 2.2, y + 6.4, x + 4.2, y + 4.4); c.strokeStyle = INK; c.lineWidth = 1.3; c.lineCap = 'round'; c.stroke(); }
  }
  function boots(c, walk, col) {
    blob(c, -6 + walk * 3.2, -1.5, 5.6, 3.6, col, { lw: 1.5, shade: false });
    blob(c, 7 - walk * 3.2, -1.5, 5.6, 3.6, col, { lw: 1.5, shade: false });
  }
  function hand(c, x, y, skin) { blob(c, x, y, 3.6, 3.4, skin, { lw: 1.4, shade: false, lo: 0.25 }); }

  // ============================================================== HEROES ==
  function robeShape(top, hw, hem, flare, wave) {
    return (k) => {
      k.moveTo(-hw, top); k.lineTo(hw, top);
      k.quadraticCurveTo(hw + flare * 0.4, (top + hem) / 2, hw + flare, hem);
      k.quadraticCurveTo((hw + flare) * 0.5, hem + 2.5 + wave, 0, hem);
      k.quadraticCurveTo(-(hw + flare) * 0.5, hem + 2.5 - wave, -hw - flare, hem);
      k.quadraticCurveTo(-hw - flare * 0.4, (top + hem) / 2, -hw, top);
      k.closePath();
    };
  }

  function ember(c, p, t, k) {
    const sway = Math.sin(t * 3 + p.id) * 2 - k.walk * 3;
    // cape (behind)
    shape(c, (q) => { q.moveTo(-9, -35); q.quadraticCurveTo(-22, -22, -23 + sway, -5); q.quadraticCurveTo(-16, -2, -8, -9); q.closePath(); }, '#8e2f2a', { y0: -35, y1: -4, cx: -15, w: 8, lw: 1.8 });
    boots(c, k.walk, '#3b2522');
    shape(c, robeShape(-35, 10, -3, 9, k.walk * 1.4), '#d9532f', { y0: -35, y1: -2, w: 18 });
    shape(c, (q) => { q.moveTo(-3, -33); q.lineTo(3, -33); q.lineTo(6.5, -3.5); q.lineTo(-6.5, -3.5); q.closePath(); }, '#ff9a5a', { y0: -33, y1: -3, w: 5, shade: false, lw: 1.2 });
    for (let i = 0; i < 5; i++) {
      const a = 0.55 + 0.45 * Math.sin(t * 6 + i * 1.9);
      glow(c, (i % 2 ? 3 : -3), -28 + i * 5.5, 3.5, '#ffb35a', a * 0.8);
      ell(c, (i % 2 ? 3 : -3), -28 + i * 5.5, 0.9, 0.9, '#fff0b0');
    }
    shape(c, (q) => { q.moveTo(-13, -23); q.lineTo(13, -23); q.lineTo(14, -18); q.lineTo(-14, -18); q.closePath(); }, '#ffd08a', { y0: -23, y1: -18, w: 13, lw: 1.4, shade: false });
    blob(c, 1, -20.5, 2.8, 2.8, '#ff6a2a', { lw: 1.2, shade: false });
    // staff + hand
    c.save(); c.translate(12, -24); c.rotate(-0.38 - k.cast * 0.95);
    stick(c, [[0, 15], [0, -24]], '#7a4a2a', 3.2);
    stick(c, [[-3, -24], [3, -24]], '#c9a050', 2);
    gem(c, 0, -31, 4.6, '#ffb04a', '#ff8a3a', t);
    const fl = Math.sin(t * 16 + p.id) * 1.6;
    c.globalCompositeOperation = 'lighter';
    shape(c, (q) => { q.moveTo(-3.5, -34); q.quadraticCurveTo(-4, -40, fl, -45 - k.cast * 5); q.quadraticCurveTo(4, -40, 3.5, -34); q.closePath(); }, '#ff7a2a', { line: false, shade: false, flat: true });
    c.globalCompositeOperation = 'source-over';
    hand(c, 0, 0, '#f4cfa6');
    c.restore();
    // head + hair tufts + hat
    for (const s of [-1, 1]) shape(c, (q) => { q.moveTo(s * 9, -49); q.quadraticCurveTo(s * 15, -44, s * 13, -37); q.quadraticCurveTo(s * 11, -42, s * 7, -44); q.closePath(); }, '#ff7a3a', { y0: -49, y1: -37, w: 4, lw: 1.3, shade: false });
    face(c, 0, -43, 11.5, '#f6d0a8', { iris: '#c0581c', blink: k.blink, brow: '#9a3a1c' });
    const tip = 7 + Math.sin(t * 2.2 + p.id) * 2 - k.walk * 3 - k.cast * 3;
    shape(c, (q) => { q.moveTo(-12, -51); q.quadraticCurveTo(-6, -66, -1, -76); q.quadraticCurveTo(tip - 2, -84, tip + 6, -86); q.quadraticCurveTo(tip - 2, -78, 4, -72); q.quadraticCurveTo(9, -62, 12, -51); q.closePath(); }, '#c23e2a', { y0: -86, y1: -50, w: 12, lw: 2 });
    shape(c, (q) => q.ellipse(0, -51, 18, 5.2, 0, 0, TAU), '#8e2f2a', { y0: -56, y1: -46, w: 18, lw: 1.8 });
    curve(c, [[-15, -52.5], [0, -55.5], [15, -52.5]], '#ffb04a', 2);
    glow(c, 0, -54, 14, '#ff9a3a', 0.35);
    // living flame on the hat tip
    const fx = tip + 6, fy = -86;
    glow(c, fx, fy - 4, 13, '#ff8a3a', 0.9);
    c.globalCompositeOperation = 'lighter';
    const f1 = Math.sin(t * 18 + p.id) * 1.5;
    shape(c, (q) => { q.moveTo(fx - 4, fy + 1); q.quadraticCurveTo(fx - 5, fy - 7, fx + f1, fy - 14); q.quadraticCurveTo(fx + 5, fy - 7, fx + 4, fy + 1); q.closePath(); }, '#ff6a20', { line: false, shade: false, flat: true });
    shape(c, (q) => { q.moveTo(fx - 2, fy); q.quadraticCurveTo(fx - 2.5, fy - 4, fx + f1 * 0.6, fy - 8); q.quadraticCurveTo(fx + 2.5, fy - 4, fx + 2, fy); q.closePath(); }, '#ffe27a', { line: false, shade: false, flat: true });
    c.globalCompositeOperation = 'source-over';
  }

  function frost(c, p, t, k) {
    boots(c, k.walk, '#2a3a58');
    shape(c, robeShape(-36, 10, -2, 8, k.walk * 1.2), '#4a7fc0', { y0: -36, y1: -1, w: 17 });
    shape(c, (q) => { q.moveTo(-4, -34); q.lineTo(4, -34); q.lineTo(7, -3); q.lineTo(-7, -3); q.closePath(); }, '#cfeeff', { y0: -34, y1: -3, w: 6, shade: false, lw: 1.2 });
    // snowflake embroidery
    for (const [sx, sy, sz] of [[-11, -12, 2.6], [11, -20, 2.2], [-9, -26, 1.8]]) {
      c.strokeStyle = 'rgba(230,251,255,0.9)'; c.lineWidth = 0.9;
      for (let i = 0; i < 3; i++) { const a = (i / 3) * Math.PI; c.beginPath(); c.moveTo(sx - Math.cos(a) * sz, sy - Math.sin(a) * sz); c.lineTo(sx + Math.cos(a) * sz, sy + Math.sin(a) * sz); c.stroke(); }
    }
    // hem mist
    for (let i = 0; i < 4; i++) {
      const a = (t * 0.6 + i * 0.25) % 1;
      c.globalAlpha = 0.35 * (1 - a);
      ell(c, -14 + i * 9 + Math.sin(t + i) * 3, -2 - a * 10, 6, 3, '#e6fbff');
    }
    c.globalAlpha = 1;
    // staff with floating shard
    c.save(); c.translate(12, -22); c.rotate(-0.22 - k.cast * 0.95);
    stick(c, [[0, 16], [0, -28]], '#bcd8ec', 2.6, '#2f5c9a');
    stick(c, [[0, -28], [-4, -33]], '#bcd8ec', 1.8, '#2f5c9a'); stick(c, [[0, -28], [4, -33]], '#bcd8ec', 1.8, '#2f5c9a');
    const sy = -44 + Math.sin(t * 3 + p.id) * 2.5 - k.cast * 4;
    glow(c, 0, sy, 16, '#8eeaff', 0.85);
    shape(c, (q) => { q.moveTo(0, sy - 10); q.lineTo(4.5, sy - 1); q.lineTo(0, sy + 7); q.lineTo(-4.5, sy - 1); q.closePath(); }, '#bff4ff', { y0: sy - 10, y1: sy + 7, w: 4, lw: 1.4, hi: 0.7 });
    c.restore();
    c.save(); c.translate(12, -22); c.rotate(-0.22 - k.cast * 0.95); hand(c, 0, 0, '#f2d2b4'); c.restore();
    // hood back
    const tip = Math.sin(t * 2 + p.id) * 2 - k.walk * 2.5;
    shape(c, (q) => { q.moveTo(-15, -36); q.quadraticCurveTo(-16, -60, tip - 2, -84); q.quadraticCurveTo(16, -62, 15, -36); q.closePath(); }, '#cfeeff', { y0: -84, y1: -36, w: 15, lw: 2, hi: 0.4 });
    face(c, 0, -45, 11, '#f2d2b4', { iris: '#3a7ac0', blink: k.blink, brow: '#7aa8cc' });
    // hood rim framing the face
    c.beginPath(); c.arc(0, -46, 13.5, Math.PI * 1.08, Math.PI * 1.92); c.strokeStyle = '#2f5c9a'; c.lineWidth = 5.2; c.lineCap = 'round'; c.stroke();
    c.beginPath(); c.arc(0, -46, 13.5, Math.PI * 1.08, Math.PI * 1.92); c.strokeStyle = '#e6fbff'; c.lineWidth = 3; c.stroke();
    // crystals growing on the hood
    for (const [cx, cy, s, r] of [[-12, -58, 4, -0.5], [-6, -70, 3.2, -0.2], [9, -60, 3.6, 0.4]]) {
      c.save(); c.translate(cx, cy); c.rotate(r);
      shape(c, (q) => { q.moveTo(0, -s * 1.8); q.lineTo(s * 0.7, 0); q.lineTo(0, s * 0.6); q.lineTo(-s * 0.7, 0); q.closePath(); }, '#9fe6ff', { y0: -s * 2, y1: s, w: s * 0.6, lw: 1.1, hi: 0.7, shade: false });
      c.restore();
    }
    // frosted scarf
    shape(c, (q) => { q.moveTo(-11, -37); q.quadraticCurveTo(0, -31, 11, -37); q.lineTo(11, -33); q.quadraticCurveTo(0, -27, -11, -33); q.closePath(); }, '#f2fcff', { y0: -37, y1: -28, w: 11, lw: 1.5 });
    shape(c, (q) => { q.moveTo(-8, -33); q.lineTo(-4, -33); q.lineTo(-5 - k.walk * 2, -21); q.lineTo(-10 - k.walk * 2, -22); q.closePath(); }, '#e6fbff', { y0: -33, y1: -21, w: 3, lw: 1.3, shade: false });
  }

  function bramble(c, p, t, k) {
    boots(c, k.walk, '#3a2a1a');
    shape(c, robeShape(-30, 13, -4, 7, k.walk), '#3f8a52', { y0: -30, y1: -3, w: 19 });
    // leaf hem
    for (let i = 0; i < 6; i++) {
      const x = -17 + i * 6.8, sw = Math.sin(t * 4 + i + p.id) * 0.15;
      c.save(); c.translate(x, -5); c.rotate(sw + (i - 2.5) * 0.12);
      shape(c, (q) => { q.moveTo(0, -6); q.quadraticCurveTo(4.5, -1, 0, 5); q.quadraticCurveTo(-4.5, -1, 0, -6); q.closePath(); }, i % 2 ? '#7cc36a' : '#a8eb6a', { y0: -6, y1: 5, w: 3, lw: 1.1, shade: false });
      c.restore();
    }
    // belt with glowing vials
    shape(c, (q) => { q.moveTo(-15, -19); q.lineTo(15, -19); q.lineTo(15.5, -15); q.lineTo(-15.5, -15); q.closePath(); }, '#8a6234', { y0: -19, y1: -15, w: 15, lw: 1.3, shade: false });
    const vials = ['#a8eb6a', '#ff8a7a', '#8eeaff'];
    vials.forEach((col, i) => {
      const x = -6 + i * 6;
      glow(c, x, -14, 5, col, 0.5 + 0.3 * Math.sin(t * 4 + i));
      shape(c, (q) => { q.moveTo(x - 1.4, -18); q.lineTo(x + 1.4, -18); q.lineTo(x + 2.4, -12); q.quadraticCurveTo(x, -10, x - 2.4, -12); q.closePath(); }, col, { y0: -18, y1: -10, w: 2, lw: 1, shade: false, hi: 0.6 });
    });
    // satchel
    blob(c, -15, -11, 6, 6.5, '#9a7040', { lw: 1.6 });
    shape(c, (q) => { q.moveTo(-21, -14); q.quadraticCurveTo(-15, -18, -9, -14); q.lineTo(-10, -10); q.quadraticCurveTo(-15, -13, -20, -10); q.closePath(); }, '#7a5430', { y0: -18, y1: -10, w: 6, lw: 1.2, shade: false });
    ell(c, -17, -19, 2.4, 1.6, '#7cc36a');
    // wand with vine + seed pod
    c.save(); c.translate(14, -19); c.rotate(-0.12 - k.cast * 0.85);
    stick(c, [[0, 16], [2, 2], [-1.5, -12], [1, -26]], '#7a5232', 3.2);
    curve(c, [[1, -22], [6, -26], [5, -32], [0, -31]], '#7cc36a', 1.6);
    const pod = 1 + k.cast * 0.3 + Math.sin(t * 5) * 0.05;
    glow(c, 1, -33, 13 * pod, '#b4f06e', 0.75);
    blob(c, 1, -33, 4.6 * pod, 5.4 * pod, '#b4f06e', { lw: 1.3, hi: 0.6 });
    hand(c, 0, 0, '#eec39a');
    c.restore();
    face(c, 0, -40, 12, '#eec39a', { iris: '#3f8a2a', blink: k.blink, brow: '#6a4a2a', grin: true });
    for (const [fx, fy] of [[-6, -36], [-4, -37.5], [6, -36], [8, -37]]) ell(c, fx, fy, 0.6, 0.6, '#b8743c');
    // giant mushroom cap
    const bob = Math.sin(t * 2.4 + p.id) * 0.8 - k.walk * 1.5;
    shape(c, (q) => q.ellipse(0, -49 + bob, 22, 4.6, 0, 0, TAU), '#f6e6c8', { y0: -54, y1: -44, w: 22, lw: 1.6, shade: false });
    c.strokeStyle = 'rgba(160,120,90,0.6)'; c.lineWidth = 0.8;
    for (let i = -4; i <= 4; i++) { c.beginPath(); c.moveTo(i * 4, -47.5 + bob); c.lineTo(i * 3.2, -50 + bob); c.stroke(); }
    shape(c, (q) => { q.moveTo(-27, -50 + bob); q.bezierCurveTo(-26, -78 + bob, 26, -78 + bob, 27, -50 + bob); q.quadraticCurveTo(0, -45 + bob, -27, -50 + bob); q.closePath(); }, '#d23f34', { y0: -72, y1: -46, w: 26, lw: 2.1, hi: 0.32 });
    for (const [sx, sy, r] of [[-13, -60, 4.4], [4, -67, 3.8], [15, -56, 3.4], [-3, -56, 2.6], [-20, -53.5, 2.2]]) blob(c, sx, sy + bob, r, r * 0.72, '#fff3de', { lw: 1, shade: false, lo: 0.12 });
    c.globalAlpha = 0.5; ell(c, -10, -68 + bob, 7, 2.6, '#ffd0c0'); c.globalAlpha = 1;
  }

  function vesper(c, p, t, k) {
    boots(c, k.walk, '#221a36');
    shape(c, robeShape(-34, 8, -2, 7, k.walk * 1.3), '#352458', { y0: -34, y1: -1, w: 15 });
    // starry pattern on the robe
    for (const [sx, sy, ph] of [[-8, -24, 0], [6, -18, 1.3], [-2, -11, 2.1], [9, -28, 3.1], [-10, -8, 4.2], [4, -6, 5.3]]) {
      const tw = 0.4 + 0.6 * Math.abs(Math.sin(t * 2 + ph));
      c.globalAlpha = tw; sparkle(c, sx, sy, 1.6 + tw, '#f0e2ff'); c.globalAlpha = 1;
    }
    // mantle
    const sway = Math.sin(t * 2.6 + p.id) * 1.5 - k.walk * 2;
    shape(c, (q) => { q.moveTo(-14, -35); q.lineTo(14, -35); q.quadraticCurveTo(20, -26, 21 + sway, -17); q.quadraticCurveTo(10, -21, 0, -15); q.quadraticCurveTo(-10, -21, -21 + sway, -17); q.quadraticCurveTo(-20, -26, -14, -35); q.closePath(); }, '#7d55c8', { y0: -35, y1: -15, w: 20, lw: 1.8 });
    curve(c, [[-18, -19], [0, -16], [18, -19]], '#c59bff', 1.4);
    // hood + shadowed face with two glowing eyes
    const tip = Math.sin(t * 1.8 + p.id) * 2 - k.walk * 3;
    shape(c, (q) => { q.moveTo(-15, -35); q.quadraticCurveTo(-18, -58, -2, -64); q.quadraticCurveTo(14, -64, 20 + tip, -52); q.quadraticCurveTo(25 + tip, -45, 27 + tip, -40); q.quadraticCurveTo(18, -46, 15, -35); q.closePath(); }, '#5a3d9a', { y0: -64, y1: -35, w: 16, lw: 2 });
    blob(c, 1.5, -45, 9.5, 9, '#140c24', { line: false, shade: false, flat: true });
    const blink = k.blink ? 0.25 : 1;
    for (const ex of [-2.2, 5.4]) {
      glow(c, ex, -45, 7, '#c59bff', 0.9);
      ell(c, ex, -45, 2.3, 1.6 * blink, '#f0e2ff');
    }
    // floating crescent orb with trailing sparkles
    const oy = -50 + Math.sin(t * 3 + p.id) * 4 - k.cast * 5, ox = 21 + k.cast * 4;
    for (let i = 1; i <= 4; i++) {
      const a = t * 3 - i * 0.35;
      c.globalAlpha = 0.5 - i * 0.1;
      sparkle(c, ox - i * 3.5, -50 + Math.sin(a + p.id) * 4 + 2, 1.6, '#e2d0ff');
    }
    c.globalAlpha = 1;
    glow(c, ox, oy, 18 + k.cast * 8, '#b48cff', 0.85);
    blob(c, ox, oy, 5.4, 5.4, '#efe2ff', { lw: 1.2, hi: 0.7, shade: false });
    c.beginPath(); c.arc(ox, oy, 9 + k.cast * 4, -1.25 + t, 1.25 + t); c.strokeStyle = '#c59bff'; c.lineWidth = 2; c.lineCap = 'round'; c.stroke();
    hand(c, 13, -27, '#d9b8a8');
  }

  function sol(c, p, t, k) {
    // halo of sun rays behind the head
    c.save(); c.translate(0, -46); c.rotate(t * 0.5);
    glow(c, 0, 0, 32, '#ffd166', 0.45);
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU, r0 = 14, r1 = i % 2 ? 22 : 26;
      shape(c, (q) => { q.moveTo(Math.cos(a - 0.14) * r0, Math.sin(a - 0.14) * r0); q.lineTo(Math.cos(a) * r1, Math.sin(a) * r1); q.lineTo(Math.cos(a + 0.14) * r0, Math.sin(a + 0.14) * r0); q.closePath(); }, '#ffd166', { y0: -26, y1: 26, w: 26, lw: 1.2, shade: false, hi: 0.5 });
    }
    c.restore();
    boots(c, k.walk, '#5a3e18');
    shape(c, robeShape(-22, 13, -3, 7, k.walk * 1.2), '#f5e6bd', { y0: -22, y1: -2, w: 19 });
    // breastplate + pauldrons
    shape(c, (q) => { q.moveTo(-13, -35); q.lineTo(13, -35); q.quadraticCurveTo(15, -26, 12, -19); q.quadraticCurveTo(0, -15, -12, -19); q.quadraticCurveTo(-15, -26, -13, -35); q.closePath(); }, '#e6b347', { y0: -35, y1: -16, w: 13, lw: 1.9, hi: 0.45 });
    c.save(); c.translate(0, -27);
    for (let i = 0; i < 8; i++) { const a = (i / 8) * TAU; c.beginPath(); c.moveTo(Math.cos(a) * 3, Math.sin(a) * 3); c.lineTo(Math.cos(a) * 6, Math.sin(a) * 6); c.strokeStyle = '#fff4c9'; c.lineWidth = 1.2; c.stroke(); }
    blob(c, 0, 0, 2.8, 2.8, '#fff4c9', { lw: 1, shade: false });
    c.restore();
    for (const s of [-1, 1]) blob(c, s * 13, -33, 6.5, 4.6, '#d4a640', { lw: 1.6, shade: false, hi: 0.5 });
    curve(c, [[-14, -10], [0, -8], [14, -10]], '#d4a640', 2.2);
    // round sun shield on the far arm
    c.save(); c.translate(-17, -20 + Math.sin(t * 2.4 + p.id) * 0.6);
    blob(c, 0, 0, 9.5, 10.5, '#d4a640', { lw: 2, hi: 0.5 });
    blob(c, 0, 0, 6, 6.8, '#fff0b8', { lw: 1.2, shade: false });
    for (let i = 0; i < 8; i++) { const a = (i / 8) * TAU; c.beginPath(); c.moveTo(Math.cos(a) * 2, Math.sin(a) * 2.3); c.lineTo(Math.cos(a) * 5, Math.sin(a) * 5.6); c.strokeStyle = '#d48a20'; c.lineWidth = 1.1; c.stroke(); }
    c.restore();
    // light lance
    c.save(); c.translate(12, -22); c.rotate(-0.55 - k.cast * 0.75);
    stick(c, [[0, 14], [0, -30]], '#c9a050', 2.4);
    glow(c, 0, -40, 14 + k.cast * 8, '#fff0b0', 0.85);
    c.globalCompositeOperation = 'lighter';
    shape(c, (q) => { q.moveTo(0, -54 - k.cast * 4); q.lineTo(4, -34); q.lineTo(-4, -34); q.closePath(); }, '#fff4c9', { line: false, shade: false, flat: true });
    c.globalCompositeOperation = 'source-over';
    hand(c, 0, 0, '#e6b890');
    c.restore();
    // golden hair + face + crown
    shape(c, (q) => { q.moveTo(-12, -42); q.quadraticCurveTo(-14, -58, 0, -59); q.quadraticCurveTo(14, -58, 12, -42); q.quadraticCurveTo(6, -50, 0, -51); q.quadraticCurveTo(-6, -50, -12, -42); q.closePath(); }, '#ffcf5a', { y0: -59, y1: -42, w: 12, lw: 1.6 });
    face(c, 0, -43, 11, '#eebb8f', { iris: '#b0701c', blink: k.blink, brow: '#b07a20' });
    shape(c, (q) => { q.moveTo(-11, -52); q.lineTo(-9, -60); q.lineTo(-5, -54); q.lineTo(-2, -63); q.lineTo(1, -54); q.lineTo(4, -63); q.lineTo(7, -54); q.lineTo(10, -60); q.lineTo(11, -52); q.quadraticCurveTo(0, -49, -11, -52); q.closePath(); }, '#ffd166', { y0: -63, y1: -50, w: 11, lw: 1.5, hi: 0.55 });
    gem(c, 1, -55, 1.8, '#ff9a3a', '#ffb050', t);
  }

  const HERO_DRAW = [ember, frost, bramble, vesper, sol];

  /**
   * Draws a hero. Same contract as the previous Art.drawWizard: p = view player, opt = { scale, portrait, ringColor, ghost }.
   */
  function wizard(c, p, t, opt = {}) {
    const moving = p.moving;
    const walk = moving ? Math.sin(t * 11 + p.id * 2) : 0;
    const bob = moving ? Math.abs(walk) * 2.6 : Math.sin(t * 2.4 + p.id) * 0.8;
    const aim = p.aim != null ? p.aim : p.face || 0;
    const flip = Math.cos(aim) < 0 ? -1 : 1;
    const cast = Math.min(1, (p.castT || 0) / 0.3);
    c.save();
    c.translate(p.x, p.y);
    if (opt.scale) c.scale(opt.scale, opt.scale);
    if (!opt.portrait) {
      ell(c, 0, 2, 19, 7, 'rgba(4,12,18,0.5)');
      ell(c, 0, 2, 12, 4.5, 'rgba(4,12,18,0.35)');
      if (opt.ringColor) { c.beginPath(); c.ellipse(0, 2, 24, 9.5, 0, 0, TAU); c.strokeStyle = opt.ringColor; c.lineWidth = 2.2; c.stroke(); }
    }
    if (p.dashT > 0 && !opt.ghost) c.globalAlpha = 0.78;
    if (opt.ghost) c.globalAlpha = opt.ghost;
    const hurtK = Math.min(1, (p.hurtT || 0) / 0.16), dashK = p.dashT > 0 ? 1 : 0;
    const breathe = moving ? Math.abs(walk) * 0.05 : Math.sin(t * 2.4 + p.id) * 0.025;
    const sx = 1 + hurtK * 0.2 - cast * 0.05 + dashK * 0.18 - breathe * 0.5;
    const sy = 1 - hurtK * 0.16 + cast * 0.08 - dashK * 0.14 + breathe;
    const lean = moving ? 0.06 : 0;
    c.scale(flip * sx, sy);
    c.translate(0, -bob);
    if (lean) c.transform(1, 0, -lean, 1, 0, 0);
    const blink = (t + p.id * 1.37) % 3.7 < 0.13;
    HERO_DRAW[p.hero % 5](c, p, t, { walk, cast, blink });
    if (hurtK > 0.3) {
      c.globalCompositeOperation = 'lighter';
      glow(c, 0, -38, 34, '#ffffff', hurtK * 0.55);
      c.globalCompositeOperation = 'source-over';
    }
    c.restore();
  }

  // ============================================================ MONSTERS ==
  function slime(c, m, t, wind) {
    const sq = wind ? 1 + wind * 0.38 : 1 + Math.sin(t * 6 + m.id) * 0.09;
    const hop = wind ? 0 : Math.max(0, Math.sin(t * 6 + m.id)) * 3;
    ell(c, 0, 3, 21 / sq, 7, 'rgba(4,12,18,0.45)');
    c.save(); c.translate(0, -hop); c.scale(sq, 1 / sq);
    const body = (q) => { q.moveTo(-22, 0); q.bezierCurveTo(-24, -20, -12, -34, 0, -34); q.bezierCurveTo(12, -34, 24, -20, 22, 0); q.quadraticCurveTo(0, 4, -22, 0); q.closePath(); };
    c.globalAlpha = 0.92;
    shape(c, body, '#5fc46a', { y0: -34, y1: 2, w: 22, lw: 2.2, line: '#1f5a2a', hi: 0.38 });
    c.globalAlpha = 1;
    // inner gem core
    gem(c, 2, -12, 4.2, '#9ffff0', '#7dfcd8', t);
    // drips
    for (const [dx, ph] of [[-14, 0], [9, 1.7]]) { const d = 2 + Math.sin(t * 3 + ph + m.id) * 1.5; blob(c, dx, 1 + d, 2.4, 2.6 + d * 0.4, '#5fc46a', { lw: 1.2, line: '#1f5a2a', shade: false }); }
    // gloss
    c.globalAlpha = 0.75; ell(c, -9, -25, 6, 3.6, '#eaffe4'); ell(c, -15, -18, 2, 2, '#eaffe4'); c.globalAlpha = 1;
    eyes(c, 1, -21, { iris: '#1f3a20', gap: 6, size: 0.95, brow: '#1f3a20', angry: true, look: 0.7, blink: (t + m.id) % 4 < 0.12 });
    c.beginPath(); c.moveTo(-3, -12.5); c.quadraticCurveTo(1, -15, 5, -12.5); c.strokeStyle = '#1f3a20'; c.lineWidth = 1.4; c.stroke();
    c.restore();
  }

  function imp(c, m, t, wind, flip, big) {
    const s = big ? 1.55 : 1;
    const hover = Math.sin(t * (big ? 5 : 7) + m.id) * 3;
    ell(c, 0, 4, 15 * s, 5 * s, 'rgba(4,12,18,0.45)');
    c.save(); c.translate(0, -20 * s + hover); c.scale(flip * s, s);
    const body = big ? '#c0428f' : '#9a4aa8', wing = big ? '#7a1f62' : '#5a2a6e';
    const flap = Math.sin(t * (big ? 13 : 20) + m.id);
    // tail
    const tw = Math.sin(t * 4 + m.id) * 4;
    curve(c, [[-4, 8], [-12, 14], [-18 + tw, 10], [-22 + tw, 4]], tone(body, -0.5), 3.4);
    curve(c, [[-4, 8], [-12, 14], [-18 + tw, 10], [-22 + tw, 4]], body, 1.8);
    shape(c, (q) => { q.moveTo(-22 + tw, 4); q.lineTo(-27 + tw, 1); q.lineTo(-23 + tw, -2); q.closePath(); }, body, { lw: 1.2, shade: false, y0: -2, y1: 4 });
    // wings (membranes with finger bones)
    for (const sd of [-1, 1]) {
      const span = (big ? 30 : 24) + flap * 5, up = (big ? 24 : 18) + flap * 8;
      shape(c, (q) => { q.moveTo(sd * 5, -6); q.quadraticCurveTo(sd * span * 0.6, -up - 4, sd * span, -up * 0.7); q.quadraticCurveTo(sd * span * 0.85, -up * 0.2, sd * span * 0.95, 2); q.quadraticCurveTo(sd * span * 0.6, -2, sd * span * 0.55, 5); q.quadraticCurveTo(sd * span * 0.35, 1, sd * 8, 4); q.closePath(); }, wing, { y0: -up, y1: 5, cx: sd * span * 0.5, w: span * 0.4, lw: 1.5, hi: 0.35 });
      c.strokeStyle = tone(wing, -0.55); c.lineWidth = 1;
      for (const f of [[span, -up * 0.7], [span * 0.95, 2], [span * 0.55, 5]]) { c.beginPath(); c.moveTo(sd * 5, -5); c.lineTo(sd * f[0], f[1]); c.stroke(); }
      if (big) for (const [hx, hy] of [[0.55, -0.5], [0.75, -0.15]]) {
        const x = sd * span * hx, y = up * hy, r = 3.2, g = 0.6 + 0.4 * Math.sin(t * 4 + hx * 9);
        glow(c, x, y, 7, '#ff8ae8', g);
        c.beginPath(); for (let i = 0; i < 6; i++) { const a = (i / 6) * TAU; i ? c.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r) : c.moveTo(x + Math.cos(a) * r, y + Math.sin(a) * r); } c.closePath();
        c.strokeStyle = '#ffd0f4'; c.lineWidth = 1; c.stroke();
      }
    }
    // body + belly
    blob(c, 0, 0, 11, 12.5, body, { lw: 2, hi: 0.35 });
    blob(c, 1, 4, 6.5, 6.5, tone(body, 0.35), { line: false, shade: false });
    // ears + horns
    for (const sd of [-1, 1]) {
      shape(c, (q) => { q.moveTo(sd * 8, -5); q.lineTo(sd * 17, -9); q.lineTo(sd * 9, -1); q.closePath(); }, body, { lw: 1.3, shade: false, y0: -9, y1: -1 });
      shape(c, (q) => { q.moveTo(sd * 4, -10); q.quadraticCurveTo(sd * 7, -20, sd * 11, -22); q.quadraticCurveTo(sd * 7, -15, sd * 7.5, -9); q.closePath(); }, big ? '#ffd86a' : '#f0d8b8', { lw: 1.2, shade: false, y0: -22, y1: -9 });
    }
    if (big) shape(c, (q) => { q.moveTo(-6, -11); q.lineTo(-4, -18); q.lineTo(-1, -13); q.lineTo(1, -20); q.lineTo(3, -13); q.lineTo(6, -18); q.lineTo(7, -10); q.closePath(); }, '#ffd86a', { lw: 1.2, shade: false, y0: -20, y1: -10, hi: 0.55 });
    // slit-pupil eyes + fanged grin
    for (const ex of [-3.5, 4]) {
      blob(c, ex, -2.5, 2.8, 2.6, '#ffe86a', { lw: 1, shade: false, hi: 0.6 });
      ell(c, ex + 0.6, -2.5, 0.7, 2, '#2a0a20');
    }
    c.beginPath(); c.moveTo(-4, 3); c.quadraticCurveTo(1, 7.5, 6, 2.5); c.strokeStyle = '#2a0a20'; c.lineWidth = 1.4; c.stroke();
    for (const fx of [-1.5, 3.5]) { c.beginPath(); c.moveTo(fx, 4.3); c.lineTo(fx + 0.8, 6.6); c.lineTo(fx + 1.6, 4.4); c.fillStyle = '#fff'; c.fill(); }
    if (wind) glow(c, 12, 0, 16 + wind * 12, big ? '#ff5ad1' : '#ff6fa8', 0.9);
    c.restore();
  }

  function rock(c, pts, base, o = {}) {
    shape(c, (q) => {
      q.moveTo((pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2);
      for (let i = 1; i <= pts.length; i++) { const a = pts[i % pts.length], b = pts[(i + 1) % pts.length]; q.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2); }
      q.closePath();
    }, base, o);
  }

  function golem(c, m, t, wind, flip, elite) {
    const s = elite ? 1.5 : 1;
    const stone = elite ? '#6e6658' : '#8a8472', glowCol = elite ? '#ffa04a' : '#7dfcd8';
    ell(c, 0, 4, 30 * s, 9 * s, 'rgba(4,12,18,0.5)');
    c.save(); c.scale(flip * s, s);
    const lift = wind * 12, stomp = Math.sin(t * 3 + m.id) * 1.2;
    // legs
    rock(c, [[-16, 0], [-17, -12], [-6, -14], [-5, 0]], tone(stone, -0.12), { y0: -14, y1: 0, w: 6, cx: -11, lw: 1.8 });
    rock(c, [[5, 0], [6, -14], [17, -12], [16, 0]], tone(stone, -0.12), { y0: -14, y1: 0, w: 6, cx: 11, lw: 1.8 });
    if (elite) {
      // thorny brambles on the back
      for (let i = 0; i < 5; i++) {
        const bx = -18 + i * 9, by = -46 - Math.sin(i * 1.7) * 4;
        curve(c, [[bx, by + 8], [bx - 3, by - 2], [bx + 2, by - 10], [bx - 1, by - 16]], '#2f4a22', 3.6);
        curve(c, [[bx, by + 8], [bx - 3, by - 2], [bx + 2, by - 10], [bx - 1, by - 16]], '#6aa04a', 2);
        for (const ty of [-4, -11]) shape(c, (q) => { q.moveTo(bx - 1, by + ty); q.lineTo(bx + 5, by + ty - 2); q.lineTo(bx, by + ty + 2); q.closePath(); }, '#cfe08a', { lw: 0.8, shade: false, y0: by + ty - 2, y1: by + ty + 2 });
      }
    }
    // torso boulder
    rock(c, [[-20, -10], [-24, -32], [-12, -48 + stomp], [12, -49 + stomp], [24, -32], [20, -10], [0, -6]], stone, { y0: -49, y1: -6, w: 22, lw: 2.4, hi: 0.32 });
    // moss cap
    for (const [mx, my, r] of [[-10, -46, 8], [2, -49, 9], [13, -45, 7]]) blob(c, mx, my + stomp, r, r * 0.55, elite ? '#4f7a3a' : '#6aa86a', { lw: 1.3, shade: false, hi: 0.35 });
    // glowing rune cracks
    const pulse = 0.65 + 0.35 * Math.sin(t * 3 + m.id);
    c.globalCompositeOperation = 'lighter';
    glow(c, 2, -28, 16, glowCol, 0.45 * pulse);
    c.globalCompositeOperation = 'source-over';
    curve(c, [[-12, -18], [-5, -24], [-8, -32], [2, -36]], glowCol, 2);
    curve(c, [[6, -14], [10, -22], [6, -28]], glowCol, 1.6);
    // eyes (slit)
    for (const ex of [-5, 7]) { glow(c, ex, -38 + stomp, 6, glowCol, pulse); ell(c, ex, -38 + stomp, 3, 1.3, '#fffbe0'); }
    // floating fists
    for (const sd of [-1, 1]) {
      const fx = sd * 31, fy = -22 - lift + Math.sin(t * 2.5 + sd + m.id) * 2;
      rock(c, [[fx - 8, fy - 6], [fx + 7, fy - 8], [fx + 9, fy + 5], [fx - 7, fy + 7]], tone(stone, 0.08), { y0: fy - 8, y1: fy + 7, cx: fx, w: 8, lw: 2 });
      if (wind) glow(c, fx, fy, 10 + wind * 8, glowCol, wind);
    }
    c.restore();
  }

  function warden(c, m, t, wind, flip) {
    const breathe = Math.sin(t * 1.6) * 2;
    const core = m.enraged ? '#ff6a5a' : '#bff7ff';
    ell(c, 0, 6, 66, 20, 'rgba(4,12,18,0.55)');
    // roots spreading at the feet
    for (let i = 0; i < 6; i++) {
      const a = Math.PI * (0.05 + i * 0.18), len = 50 + (i % 2) * 14;
      curve(c, [[Math.cos(a) * 20 * (i < 3 ? -1 : 1), 0], [Math.cos(a) * len * 0.6 * (i < 3 ? -1 : 1), 6], [Math.cos(a) * len * (i < 3 ? -1 : 1), 3 + (i % 3) * 2]], '#2a2018', 4.5);
    }
    // ward: four sigils orbit the shoulders (all four, so the secret ward element is not revealed)
    const ward = !m.wardBroken;
    const sigils = (front) => {
      if (!ward) return;
      for (let i = 0; i < 4; i++) {
        const a = t * 0.9 + (i / 4) * TAU, z = Math.sin(a);
        if ((z > 0) !== front) continue;
        const x = Math.cos(a) * 74, y = -96 + z * 18, sc = 0.85 + z * 0.15;
        glow(c, x, y, 16 * sc, '#c8b4ff', 0.8);
        c.save(); c.translate(x, y); c.scale(sc, sc);
        blob(c, 0, 0, 9, 9, '#2a2448', { lw: 1.6, line: '#e8dcff', shade: false, flat: true });
        c.strokeStyle = '#efe6ff'; c.fillStyle = '#efe6ff'; c.lineWidth = 1.6; c.lineCap = 'round';
        c.beginPath();
        if (i === 0) { c.moveTo(-3, 4); c.quadraticCurveTo(-4, -1, 0, -6); c.quadraticCurveTo(4, -1, 3, 4); c.closePath(); c.stroke(); }
        else if (i === 1) { for (let j = 0; j < 3; j++) { const b = (j / 3) * Math.PI; c.moveTo(-Math.cos(b) * 5, -Math.sin(b) * 5); c.lineTo(Math.cos(b) * 5, Math.sin(b) * 5); } c.stroke(); }
        else if (i === 2) { c.moveTo(0, -5); c.quadraticCurveTo(5, 0, 0, 5); c.quadraticCurveTo(-5, 0, 0, -5); c.stroke(); ell(c, 0, 1.5, 1.2, 1.2, '#efe6ff'); }
        else sparkle(c, 0, 0, 5.5, '#efe6ff');
        c.restore();
      }
    };
    sigils(false);
    if (ward) {
      c.save(); c.globalAlpha = 0.22 + Math.sin(t * 3) * 0.06;
      c.beginPath(); c.ellipse(0, -66, 80, 96, 0, 0, TAU); c.strokeStyle = '#d8c8ff'; c.lineWidth = 3; c.stroke();
      c.globalAlpha = 0.1; c.fillStyle = '#b8a0ff'; c.fill();
      c.restore();
    }
    c.save(); c.scale(flip, 1);
    const lift = wind * 16;
    const stone = '#5a5868', dark = '#3a3846';
    // legs (greaves)
    rock(c, [[-26, 0], [-28, -30], [-10, -34], [-8, 0]], dark, { y0: -34, y1: 0, w: 10, cx: -17, lw: 2.2 });
    rock(c, [[8, 0], [10, -34], [28, -30], [26, 0]], dark, { y0: -34, y1: 0, w: 10, cx: 17, lw: 2.2 });
    // torso shell with the hollow cage
    rock(c, [[-34, -30], [-44, -70], [-30, -104 + breathe], [30, -104 + breathe], [44, -70], [34, -30], [0, -24]], stone, { y0: -106, y1: -24, w: 40, lw: 2.8, hi: 0.3 });
    glow(c, 0, -66, 30 + wind * 16, core, 0.8);
    blob(c, 0, -66, 15, 20, '#0e0c16', { line: '#14121a', shade: false, flat: true, lw: 2 });
    c.globalCompositeOperation = 'lighter';
    glow(c, 0, -66, 16, core, 0.9 + 0.1 * Math.sin(t * 4));
    c.globalCompositeOperation = 'source-over';
    for (let i = 0; i < 4; i++) { const y = -80 + i * 8; curve(c, [[-15, y], [0, y + 3], [15, y]], '#8a8698', 3); }
    // root bindings
    curve(c, [[-40, -48], [-20, -38], [4, -44], [30, -36], [42, -50]], '#2a2018', 4.2);
    curve(c, [[-40, -48], [-20, -38], [4, -44], [30, -36], [42, -50]], '#5a4430', 2.4);
    curve(c, [[-32, -96], [-24, -84], [-36, -74]], '#5a4430', 2.6);
    for (const [mx, my] of [[-28, -100], [22, -102], [36, -66]]) blob(c, mx, my + breathe, 7, 3.6, '#4f7a4a', { lw: 1.2, shade: false });
    // pauldrons
    for (const sd of [-1, 1]) rock(c, [[sd * 26, -104], [sd * 52, -98], [sd * 56, -80], [sd * 30, -84]], '#6a687a', { y0: -106, y1: -80, w: 14, cx: sd * 42, lw: 2.4, hi: 0.4 });
    // faceless helm
    rock(c, [[-18, -104], [-20, -126 + breathe], [0, -138 + breathe], [20, -126 + breathe], [18, -104]], '#6e6c80', { y0: -138, y1: -102, w: 19, lw: 2.6, hi: 0.4 });
    blob(c, 0, -118 + breathe, 13, 5, '#0e0c16', { line: false, shade: false, flat: true });
    for (const ex of [-6, 6]) { glow(c, ex, -118 + breathe, 9, core, 0.95); ell(c, ex, -118 + breathe, 3.2, 1.6, '#ffffff'); }
    // arms: the far one hangs, the near one wields the rune mace
    rock(c, [[-44, -92], [-60, -70], [-56, -40], [-44, -48]], dark, { y0: -92, y1: -40, w: 8, cx: -52, lw: 2.2 });
    rock(c, [[-60, -44], [-50, -46], [-50, -34], [-60, -32]], stone, { y0: -46, y1: -32, w: 5, cx: -55, lw: 1.8 });
    c.save(); c.translate(52, -78 - lift * 0.3); c.rotate(-0.25 - wind * 1.1);
    rock(c, [[-8, -10], [8, -12], [10, 26], [-6, 28]], dark, { y0: -12, y1: 28, w: 8, lw: 2.2 });
    stick(c, [[2, 24], [2, -46]], '#4a3a2a', 5);
    rock(c, [[-12, -48], [14, -50], [16, -72], [-12, -74]], '#5a5868', { y0: -74, y1: -48, w: 14, lw: 2.4, hi: 0.35 });
    c.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 3; i++) glow(c, 2, -54 - i * 8, 5, core, 0.6 + 0.4 * Math.sin(t * 5 + i));
    c.globalCompositeOperation = 'source-over';
    curve(c, [[-6, -52], [2, -58], [-4, -64], [6, -70]], core, 1.6);
    c.restore();
    if (m.staggerT > 0) for (let i = 0; i < 3; i++) { const a = t * 6 + (i / 3) * TAU; sparkle(c, Math.cos(a) * 26, -150 + Math.sin(a) * 6, 4, '#fff6a0'); }
    c.restore();
    sigils(true);
  }

  /** Draws a monster. Same contract as the previous Art.drawMonster: m = view monster. */
  function monster(c, m, t) {
    const wind = m.state === 'windup' ? (m.windup || 0) : 0;
    const flip = Math.cos(m.face || 0) < 0 ? -1 : 1;
    c.save();
    c.translate(m.x, m.y);
    switch (m.kind) {
      case 'slime': slime(c, m, t, wind); break;
      case 'imp': imp(c, m, t, wind, flip, false); break;
      case 'eliteImp': imp(c, m, t, wind, flip, true); break;
      case 'golem': golem(c, m, t, wind, flip, false); break;
      case 'eliteGolem': golem(c, m, t, wind, flip, true); break;
      case 'boss': warden(c, m, t, wind, flip); break;
    }
    if (m.hurtT > 0) {
      c.globalCompositeOperation = 'lighter';
      glow(c, 0, -(m.r || 20), (m.r || 20) * 1.7, '#ffffff', 0.6);
      c.globalCompositeOperation = 'source-over';
    }
    c.restore();
  }

  window.Chars = { wizard, monster, tone, glow, shape, blob, gem, sparkle };
})();
