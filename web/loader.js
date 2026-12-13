/*
 * Loading screen progress. The screen itself is plain HTML at the top of index.html, so it shows at once;
 * this script (right after the art manifest) counts what the game really needs before it looks right:
 * every painted image in the manifest, the two fonts, and the page itself. The bar shows that count.
 *
 * window.PPLoader.done      true once everything settled (or the player chose "Enter anyway")
 * window.PPLoader.show(txt) shows the screen again, e.g. when a match starts before the art is ready
 */
(function () {
  'use strict';
  const el = document.getElementById('loader');
  const L = (window.PPLoader = { done: false, show() {}, onDone: [] });
  if (!el) { L.done = true; return; }
  const $ = (id) => document.getElementById(id);
  const t0 = performance.now();
  const MIN_MS = 700; // long enough not to flash, short enough not to be in the way
  const TIPS = [
    'Only loot you <b>escape</b> with counts. Watch the portals.',
    'Each elite hides a <b>secret weakness</b>. One Hex Flask per elite, so choose well.',
    'A <b>critical</b> hex doubles your damage. Nobody else sees which element you threw.',
    'Three herbs heal you. Two make a Hex Flask. Herbs are all you carry.',
    'The ring closes near the end. You can still escape while it hurts.',
    'Defeat a rival and you take <b>everything</b> they carry.',
    'Your username follows your wallet across browsers.',
    'Chest loot in verified matches is sealed on Sepolia. Only you can read yours.',
  ];
  let tip = Math.floor(Math.random() * TIPS.length);
  $('ldTip').innerHTML = TIPS[tip];
  const tipTimer = setInterval(() => {
    const p = $('ldTip'); p.style.opacity = 0;
    setTimeout(() => { tip = (tip + 1) % TIPS.length; p.innerHTML = TIPS[tip]; p.style.opacity = 1; }, 300);
  }, 3600);

  // ---- what we wait for
  const man = window.ART_MANIFEST || {};
  const tag = document.querySelector('script[src$="assets/art/manifest.js"]');
  const base = tag ? tag.src.replace(/manifest\.js$/, '') : 'assets/art/';
  const keys = Object.keys(man);
  let total = keys.length + 2, settled = 0;
  const step = () => { settled++; paint(); };
  L.images = {};
  for (const k of keys) {
    const im = new Image();
    im.onload = im.onerror = step;
    im.src = man[k].src || base + man[k].file;
    L.images[k] = im;
  }
  (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(step, step);
  if (document.readyState === 'complete') step(); else window.addEventListener('load', step, { once: true });

  // ---- drawing: the bar eases toward the real count so it never jumps backwards
  const LINES = [[0, 'Gathering herbs'], [0.3, 'Painting the grove'], [0.6, 'Waking the wizards'], [0.88, 'Opening the realm']];
  let shown = 0, raf = 0;
  function paint() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const real = Math.min(1, settled / total);
      shown += (real - shown) * 0.35;
      if (real - shown < 0.004) shown = real;
      $('ldFill').style.width = (shown * 100).toFixed(1) + '%';
      $('ldPct').textContent = Math.round(shown * 100) + '%';
      $('ldText').textContent = LINES.filter((l) => shown >= l[0]).pop()[1];
      if (shown < real) paint();
      else if (real >= 1) finish();
    });
  }
  function finish() {
    if (L.done) return;
    const wait = Math.max(0, MIN_MS - (performance.now() - t0));
    setTimeout(hide, wait);
  }
  function hide() {
    L.done = true;
    clearInterval(tipTimer);
    el.classList.add('out');
    const fns = L.onDone.splice(0);
    for (const f of fns) { try { f(); } catch (e) { /* keep going */ } }
  }
  // A slow connection should never trap anyone on this screen.
  setTimeout(() => { if (!L.done) { const b = $('ldGo'); b.hidden = false; b.onclick = hide; } }, 12000);

  /** Show the screen again until loading finishes (used when a match is started early). */
  L.show = function (text) {
    if (L.done) return;
    el.classList.remove('out');
    if (text) $('ldText').textContent = text;
  };
  paint();
})();
