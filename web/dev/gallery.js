// Dev-only: draws every hero and monster large for art review. Not linked from the game.
(function () {
  const cv = document.getElementById('c');
  const W = 1400, H = 900;
  cv.width = W; cv.height = H;
  const c = cv.getContext('2d');
  const params = new URLSearchParams(location.search);
  const scale = Number(params.get('s') || 3);
  function frame(ts) {
    const t = ts / 1000;
    c.fillStyle = '#2a4a3a'; c.fillRect(0, 0, W, H);
    const only = params.has('hero') ? Number(params.get('hero')) : -1;
    if (params.has('mon')) {
      const k = params.get('mon');
      c.setTransform(scale, 0, 0, scale, (W / 2) * (1 - scale), (H - 60) * (1 - scale));
      Art.drawMonster(c, { id: 1, kind: k, x: W / 2, y: H - 60, face: 0.3, hp: 10, maxHp: 10, alive: true, st: {}, r: 20, state: params.has('wind') ? 'windup' : 'chase', windup: params.has('wind') ? 0.8 : 0 }, t);
      c.setTransform(1, 0, 0, 1, 0, 0);
      requestAnimationFrame(frame); return;
    }
    for (let i = 0; i < 5; i++) {
      if (only >= 0 && i !== only) continue;
      const p = { id: i, hero: i, x: only >= 0 ? W / 2 : 140 + i * 270, y: only >= 0 ? H - 80 : 300, aim: 0.3, face: 0.3, moving: params.has('walk'), castT: params.has('cast') ? 0.2 : 0, hp: 100, maxHp: 100, st: {}, alive: true };
      Art.drawWizard(c, p, t, { scale });
    }
    if (Art.drawMonster && only < 0) {
      const kinds = ['slime', 'imp', 'golem', 'eliteGolem', 'eliteImp', 'boss'];
      kinds.forEach((k, i) => Art.drawMonster(c, { id: 100 + i, kind: k, x: 110 + i * 230, y: 760, wardBroken: params.has('broken'), enraged: params.has('enraged'), face: 0.3, hp: 10, maxHp: 10, alive: true, st: {}, r: 20, state: 'idle' }, t));
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
