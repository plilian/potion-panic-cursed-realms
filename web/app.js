/*
 * Potion Panic: Cursed Realms: client application.
 * Menus, input, local practice simulation, WebSocket client (interpolation + own-movement
 * prediction), HUD, results, profile/achievements, tutorial hints.
 *
 * Chain integration surface: window.Game (event bus), see the bottom of the file.
 */
(() => {
  'use strict';
  const Names = window.PotionNames;
  const A = window.Arena, World = window.World;
  const $ = (id) => document.getElementById(id);
  const canvas = $('world');
  const ctx = canvas.getContext('2d');
  // Touch layout only when the primary pointer is a finger (phones/tablets). Touchscreen laptops keep
  // mouse+keyboard controls: one mouse cannot hold the joystick and CAST at the same time.
  const isTouch = matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
  document.body.classList.toggle('touch', isTouch); // touch devices hide keyboard-only hints
  const TAU = Math.PI * 2;
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

  // --------------------------------------------------------- persistence --
  const store = {
    get(k, d) { try { const v = localStorage.getItem('pp_' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('pp_' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } },
  };
  /** sessionStorage can throw too (blocked storage, sandboxed frames): never let it break the page. */
  const tabStore = {
    get(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch (e) { /* blocked */ } },
    del(k) { try { sessionStorage.removeItem(k); } catch (e) { /* blocked */ } },
  };
  const settings = Object.assign({ master: 0.8, music: 0.5, sfx: 0.8, shake: true, fps: false, hints: true, auto: true, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, name: '', hero: 0 }, store.get('settings', {}));
  const profile = Object.assign({ matches: 0, extractions: 0, wins: 0, kills: 0, chests: 0, bestLoot: 0, crits: 0, wards: 0, bosses: 0, elites: 0, heroes: {}, achievements: {}, daily: {} }, store.get('profile', {}));
  const saveSettings = () => store.set('settings', settings);
  // ---- key bindings (Settings, Controls). Defaults follow the layout most PC action games use (Hades-style):
  // mouse to cast and for the ability, Space to dash, Q for the ultimate, E to use a Hex Flask. Keys are stored
  // by physical position (KeyboardEvent.code), so they work on any keyboard layout, Persian included.
  const BIND_ACTIONS = [
    ['up', 'Move up'], ['left', 'Move left'], ['down', 'Move down'], ['right', 'Move right'],
    ['cast', 'Cast your spell'], ['ability', 'Signature ability'], ['dash', 'Dash'], ['ult', 'Ultimate'],
    ['flask', 'Throw a Hex Flask'], ['next', 'Next flask element'], ['heal', 'Heal now (it is also automatic)'],
  ];
  const DEFAULT_BINDS = { up: 'KeyW', left: 'KeyA', down: 'KeyS', right: 'KeyD', cast: 'mouse0', ability: 'mouse2', dash: 'Space', ult: 'KeyQ', flask: 'KeyE', next: 'KeyC', heal: 'KeyH' };
  const binds = Object.assign({}, DEFAULT_BINDS, store.get('binds', {}));
  const saveBinds = () => store.set('binds', binds);
  function keyLabel(code) {
    if (!code) return '·';
    const named = { mouse0: 'Click', mouse1: 'Middle click', mouse2: 'Right click', mouse3: 'Mouse 4', mouse4: 'Mouse 5', Space: 'Space', ShiftLeft: 'Shift', ControlLeft: 'Ctrl', AltLeft: 'Alt',
      Tab: 'Tab', CapsLock: 'Caps', Enter: 'Enter', Backquote: '`', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };
    if (named[code]) return named[code];
    return code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ');
  }
  const bindLabel = (a) => keyLabel(binds[a]);
  const kbdOf = (a) => `<kbd>${bindLabel(a)}</kbd>`;
  const moveKeys = () => ['up', 'left', 'down', 'right'].map(kbdOf).join('');
  /** One code for both Shift / Ctrl / Alt keys. */
  const normCode = (c) => c.replace(/^(Shift|Control|Alt|Meta)Right$/, '$1Left');
  /** Every <kbd data-key="action"> on the page shows the player's current key. */
  function refreshKeyLabels() { document.querySelectorAll('[data-key]').forEach((el) => { el.textContent = bindLabel(el.dataset.key); }); }
  const saveProfile = () => store.set('profile', profile);

  // -------------------------------------------------------------- state --
  let scene = 'menu';
  let rebinding = null; // the action waiting for a new key in Settings, Controls
  let xray = false; // transparent chain demo (Play only)
  let hero = clamp(settings.hero | 0, 0, 4);
  let matchMode = 'practice'; // practice | quick | friends | prize
  let engineMode = 'practice';
  const hexEl = new Map(); // actionId -> the element this browser threw (Verified: never sent to the server)
  let slot = 0;
  let local = null, localTimer = null;
  let snaps = []; // [{at, s}]
  let view = null; // latest received snapshot
  let lastEventId = 0;
  let selElement = A.HEROES[hero].element;
  let pred = null; // predicted own position (network)
  const cam = { x: World.CX, y: World.CY, z: 1 };
  let w = 0, h = 0, dpr = 1;
  const input = { keys: {}, codes: {}, mouse: {}, mx: 0, my: 0, movedAt: 0, down: false, rdown: false, stick: { dx: 0, dy: 0, id: null }, acts: {} };
  /** Is the key or mouse button bound to this action held right now? */
  function held(a) { const b = binds[a]; if (!b) return false; return b.startsWith('mouse') ? !!input.mouse[b.slice(5)] : !!input.codes[b]; }
  const matchStats = { crits: 0, wards: 0, chests: 0, kills: 0, elites: 0, boss: false, flasks: 0, minHp: 999, casts: 0, dashes: 0, moved: 0 };
  const listeners = {};
  // Verified-mode controller (web/verified.js, owned by the chain layer). Optional: absent in the offline build.
  const PV = window.PotionVerified || null;

  // ------------------------------------------------------------- resize --
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = Math.floor(innerWidth * dpr); h = Math.floor(innerHeight * dpr);
    canvas.width = w; canvas.height = h;
  }
  addEventListener('resize', resize);
  resize();
  function baseZoom() { return clamp(Math.sqrt(innerWidth * innerHeight) / 1080, 0.66, 1.15); }

  // --------------------------------------------------------------- toast --
  let toastT = 0;
  function toast(msg, ms = 3200) {
    const el = $('toast'); el.textContent = msg; el.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), ms);
  }

  // --------------------------------------------------------------- audio --
  function audioInit() {
    Sound.init();
    Sound.setVolume('master', settings.master); Sound.setVolume('music', settings.music); Sound.setVolume('sfx', settings.sfx);
  }

  // =============================================================== MENU ==
  const heroCanvases = [];
  function buildMenu() {
    const wrap = $('heroes');
    A.HEROES.forEach((hh, i) => {
      const b = document.createElement('button');
      b.className = 'hero'; b.style.setProperty('--h', hh.color);
      b.setAttribute('role', 'option'); b.title = `${hh.name}, ${hh.title}`;
      const lv = levelOf(heroXp(hh.key)).level;
      b.innerHTML = `<canvas width="184" height="200"></canvas><span>${hh.name}</span>${lv > 1 ? `<em class="lv">LV ${lv}</em>` : ''}`;
      b.onclick = () => { selectHero(i); Sound.play('ui'); };
      wrap.append(b);
      heroCanvases.push(b.querySelector('canvas'));
    });
    $('playerName').value = Names.checkName(settings.name || '').ok ? settings.name : '';
    let nameTimer = 0;
    $('playerName').addEventListener('input', (e) => {
      clearTimeout(nameTimer);
      const v = e.target.value;
      if (!v.trim()) { nameMsg(''); return; }
      const r = Names.checkName(v);
      if (!r.ok) { nameMsg(r.reason, true); return; }
      nameMsg('');
      nameTimer = setTimeout(async () => {
        const s = await saveUsername(v);
        nameMsg(s.ok ? (s.wallet ? 'Saved to your wallet' : 'Saved in this browser') : s.reason, !s.ok);
      }, 700);
    });
    selectHero(hero);
    document.querySelectorAll('.mode').forEach((b) => { const d = b.querySelector('small'); if (d) b.title = d.textContent; });
    initWalletButton();
    $('modePractice').onclick = () => { audioInit(); startPracticeQueue(); };
    $('openCamp').onclick = () => { audioInit(); startCamp(); };
    $('helpCamp').onclick = () => { closeModals(); audioInit(); startCamp(); };
    $('modeQuick').onclick = () => { audioInit(); queueOnline('quick'); };
    $('modeFriends').onclick = () => { audioInit(); queueOnline('private'); };
    $('modePrize').onclick = () => { audioInit(); requestPrize(); };
    $('modeVerifiedSolo').onclick = () => { audioInit(); requestVerifiedSolo(); };
    $('joinBtn').onclick = () => { audioInit(); const code = $('joinCode').value.trim().toUpperCase(); if (code.length < 4) return toast('Enter the 6-letter invite code.'); queueOnline('private', code); };
    document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => openModal(b.dataset.open)));
    $('accountStrip').onclick = () => openModal('profile');
    document.querySelectorAll('.modal [data-close]').forEach((b) => (b.onclick = () => closeModals()));
    // the wallet guide holds the only Try again, so a stray tap beside it must not close it (it has its own Hide)
    document.querySelectorAll('.modal:not(#walletGuide)').forEach((m) => m.addEventListener('pointerdown', (e) => { if (e.target === m) closeModals(); }));
    // settings
    document.querySelectorAll('[data-vol]').forEach((inp) => {
      inp.value = Math.round(settings[inp.dataset.vol] * 100);
      inp.oninput = () => { settings[inp.dataset.vol] = inp.value / 100; Sound.setVolume(inp.dataset.vol, settings[inp.dataset.vol]); saveSettings(); };
    });
    $('optShake').checked = settings.shake; $('optShake').onchange = (e) => { settings.shake = e.target.checked; saveSettings(); };
    $('optFps').checked = settings.fps; $('optFps').onchange = (e) => { settings.fps = e.target.checked; saveSettings(); $('fps').hidden = !settings.fps; };
    $('optAuto').checked = settings.auto; $('optAuto').onchange = (e) => { settings.auto = e.target.checked; saveSettings(); buildSkillBar(); };
    $('ctlReset').onclick = () => { rebinding = null; Object.assign(binds, DEFAULT_BINDS); saveBinds(); buildSkillBar(); buildFlaskBar(); renderControls(); refreshKeyLabels(); };
    $('optHints').checked = settings.hints; $('optHints').onchange = (e) => { settings.hints = e.target.checked; saveSettings(); };
    $('fps').hidden = !settings.fps;
    $('optReduce').checked = settings.reduced;
    $('optReduce').onchange = (e) => { settings.reduced = e.target.checked; saveSettings(); applyMotion(); };
    applyMotion();
    // hover ticks on every button
    let lastHover = null;
    document.addEventListener('pointerover', (e) => {
      const b = e.target.closest && e.target.closest('button, .hero, .el');
      if (b && b !== lastHover) { lastHover = b; Sound.play('hover', { gap: 45 }); }
      if (!b) lastHover = null;
    });
    // invite link
    const inv = new URLSearchParams(location.search).get('room');
    if (inv) { $('joinCode').value = inv.toUpperCase().slice(0, 6); setStatus('Invite found. Pick your wizard and press Join.'); }
    renderDaily();
    checkServer();
  }
  function applyMotion() { Art.fx.reduced = !!settings.reduced; document.body.classList.toggle('reduced', !!settings.reduced); }
  function selectHero(i) {
    hero = i; settings.hero = i; saveSettings();
    selElement = A.HEROES[i].element;
    document.querySelectorAll('.hero').forEach((b, j) => b.classList.toggle('selected', i === j));
    const hh = A.HEROES[i];
    const card = $('heroCard'), csrc = artSrc('card-' + hh.key);
    if (card && card.getAttribute('src') !== csrc) { card.src = csrc; card.hidden = !csrc; card.style.animation = 'none'; void card.offsetWidth; card.style.animation = ''; }
    $('heroName').textContent = hh.name; $('heroTitle').textContent = hh.title; $('heroRole').textContent = hh.role; $('heroBlurb').textContent = hh.blurb;
    const hi = HERO_ICONS[hh.key] || [];
    const kit = [[hi[0], hh.primary.name, `Primary · ${hh.primary.dmg} dmg`], [hi[1], hh.ability.name, `${isTouch ? 'SKILL' : bindLabel('ability')} · ${hh.ability.cd}s cooldown`], [hi[2], hh.ult.name, `Ultimate · ${isTouch ? 'ULT' : bindLabel('ult')}`]];
    $('heroKit').innerHTML = kit.map(([ic, n, d]) => `<li title="${n}: ${d}">${iconImg(ic, 'kit-ico') || ''}<b>${n}</b><span>${d}</span></li>`).join('')
      + `<li class="stats"><span>${hh.hp} HP</span><span>Speed ${hh.speed}</span><span>${A.ELEMENTS[hh.element]} flask</span></li>`;
  }
  function setStatus(s) { $('menuStatus').textContent = s || ''; }
  let serverOk = false;
  function checkServer() {
    if (location.protocol === 'file:') { $('netState').textContent = 'Offline build · Practice only'; return; }
    fetch('/health', { cache: 'no-store' }).then((r) => r.json()).then((j) => {
      serverOk = !!j.ok;
      $('netState').textContent = `Server online · ${j.active} realms live`;
      $('netState').classList.add('ok');
    }).catch(() => {
      serverOk = false;
      $('netState').textContent = 'Match server offline · Practice only';
      $('netState').classList.remove('ok');
      setTimeout(() => { if (scene === 'menu') checkServer(); }, 5000);
    });
  }
  /** How to play, Controls: always the player's own keys. */
  function renderHelpKeys() {
    const rows = [
      [moveKeys(), 'Move', kbdOf('cast'), 'Aim · cast your spell'],
      [kbdOf('dash'), 'Dash (dodge)', kbdOf('ability'), 'Signature ability'],
      [kbdOf('ult'), 'Ultimate (charges as you fight)', kbdOf('flask'), 'Throw a Hex Flask at the nearest elite or the Warden (2 herbs)'],
      [`${kbdOf('next')} / wheel`, 'Switch the flask element', '<kbd>1</kbd>–<kbd>4</kbd>', 'Throw that element straight away'],
      [kbdOf('heal'), 'Heal now (automatic below 35%, 3 herbs)', '<kbd>T</kbd>', 'Transparent chain demo (Play only)'],
    ];
    $('helpKeys').innerHTML = rows.map((c) => `<tr><td>${c[0]}</td><td>${c[1]}</td><td>${c[2]}</td><td>${c[3]}</td></tr>`).join('')
      + '<tr><td colspan="4" class="muted">Chests, portals and cauldrons work by walking into them</td></tr>';
  }
  /** Settings, Controls: click an action, press a key or mouse button. A key used elsewhere moves here. */
  function renderControls() {
    const el = $('ctlList'); if (!el) return;
    el.innerHTML = BIND_ACTIONS.map(([a, label]) => `<button type="button" class="ctl ${rebinding === a ? 'wait' : ''}" data-bind="${a}">
      <span>${label}</span><kbd>${rebinding === a ? 'Press a key…' : bindLabel(a)}</kbd></button>`).join('');
    el.querySelectorAll('[data-bind]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); if (b.dataset.bind === lastBound && Date.now() - boundAt < 400) return; rebinding = b.dataset.bind; renderControls(); }; });
  }
  let boundAt = 0, lastBound = null;
  function setBind(code) {
    const a = rebinding; rebinding = null; boundAt = Date.now(); lastBound = a;
    if (a && code) {
      const other = Object.keys(binds).find((x) => x !== a && binds[x] === code);
      if (other) binds[other] = binds[a]; // swap, so no action is left without a key
      binds[a] = code; saveBinds();
      buildSkillBar(); buildFlaskBar();
    }
    renderControls(); refreshKeyLabels();
  }
  addEventListener('keydown', (e) => {
    if (!rebinding) return;
    e.preventDefault(); e.stopImmediatePropagation();
    setBind(e.key === 'Escape' ? null : normCode(e.code || ''));
  }, true);
  addEventListener('pointerdown', (e) => {
    if (!rebinding) return;
    const row = e.target.closest('[data-bind]');
    if (row && e.button === 0 && row.dataset.bind !== rebinding) return; // picked another action instead
    if (!row && e.target.closest('button, input, a')) { rebinding = null; renderControls(); return; } // Done, Reset, sliders: cancel
    e.preventDefault(); e.stopImmediatePropagation();
    setBind('mouse' + e.button);
  }, true);
  addEventListener('contextmenu', (e) => { if (rebinding || e.target.closest('#ctlList')) e.preventDefault(); }, true);
  let modalReturn = null; // where keyboard focus goes back to when the open modal closes
  function openModal(name) {
    const back = modalReturn || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
    closeModals();
    modalReturn = back;
    if (name === 'profile') renderProfile();
    if (name === 'proof') renderProof();
    if (name === 'help') { renderBriefs(); renderHelpKeys(); }
    if (name === 'settings') { renderControls(); $('leaveMatch').hidden = !(scene === 'play' && !camp.on); }
    refreshKeyLabels();
    const m = $('modal-' + name);
    m.hidden = false;
    try { m.focus({ preventScroll: true }); } catch (e) { /* old browser */ }
    Sound.play('ui');
  }
  /** Closes every modal except the wallet guide, which only its own Hide button (or Escape) closes. */
  function closeModals() {
    rebinding = null;
    const open = [...document.querySelectorAll('.modal:not(#walletGuide)')].filter((m) => !m.hidden);
    open.forEach((m) => (m.hidden = true));
    if (open.some((m) => m.contains(document.activeElement))) document.activeElement.blur(); // never leave game keys typing into a hidden field
    const back = modalReturn; modalReturn = null;
    if (open.length && back && back.isConnected && back.getClientRects().length) { try { back.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
  }
  /** Escape closes the top open modal; with none open during play it opens Settings. */
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || rebinding) return; // while rebinding, Escape only cancels the rebind
    const open = [...document.querySelectorAll('.modal')].filter((m) => !m.hidden).pop();
    if (open) { e.preventDefault(); if (open.id === 'walletGuide') hideWalletGuide(); else closeModals(); return; }
    if (scene === 'play' && !typing()) { e.preventDefault(); openModal('settings'); }
  });

  // ------------------------------------------------------ daily challenge --
  const DAILIES = [
    { id: 'loot120', text: 'Escape with 120+ essence', test: (r) => r.extracted && r.loot >= 120 },
    { id: 'crit2', text: 'Land 2 critical hexes in one match', test: (r) => r.crits >= 2 },
    { id: 'chest4', text: 'Open 4 chests and escape', test: (r) => r.extracted && r.chests >= 4 },
    { id: 'elite', text: 'Defeat an elite (Colossus or Matriarch)', test: (r) => r.elites >= 1 },
    { id: 'ward', text: 'Shatter the Hollow Warden\'s ward', test: (r) => r.wards >= 1 },
    { id: 'kills3', text: 'Defeat 3 rival wizards in one match', test: (r) => r.kills >= 3 },
    { id: 'win', text: 'Become the realm champion', test: (r) => r.win },
  ];
  function today() { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
  function dailyFor(day) { let hsh = 0; for (const ch of day) hsh = (hsh * 31 + ch.charCodeAt(0)) >>> 0; return DAILIES[hsh % DAILIES.length]; }
  function renderDaily() {
    const d = dailyFor(today()), done = profile.daily[today()];
    $('daily').innerHTML = `<h4>DAILY CHALLENGE</h4><p>${d.text}${done ? ' <span class="done">· COMPLETE</span>' : ''}</p>`;
  }

  const ACH_HOW = { firstEscape: 'Escape a realm once', champion: 'Win a match', wardbreaker: 'Shatter the Warden\'s ward', wardenfall: 'Destroy the Hollow Warden', critical: 'Land a critical hex' };
  const ACHIEVEMENTS = [
    ['firstEscape', 'First Escape', (r, p) => p.extractions >= 1],
    ['champion', 'Realm Champion', (r, p) => p.wins >= 1],
    ['wardbreaker', 'Wardbreaker', (r, p) => p.wards >= 1],
    ['wardenfall', 'Wardenfall', (r, p) => p.bosses >= 1],
    ['critical', 'Read the Signs', (r) => r.crits >= 1],
    ['hoarder', 'Hoarder (5 chests in a match)', (r) => r.chests >= 5],
    ['rich', 'Deep Pockets (escape with 200+ essence)', (r) => r.extracted && r.loot >= 200],
    ['untouched', 'Untouchable (escape above 80% HP)', (r) => r.extracted && r.minHpPct >= 0.8],
    ['allfive', 'Polymath (escape with all 5 wizards)', (r, p) => A.HEROES.every((hh) => (p.heroes[hh.key] || {}).extracted > 0)],
    ['veteran', 'Veteran (25 matches)', (r, p) => p.matches >= 25],
  ];
  // ------------------------------------------------------ wallet account --
  // Signing in with a wallet is the login. The server keeps the account: online and verified matches are
  // recorded by the server itself, practice matches are reported by this browser, prizes are read from
  // the contract. Without a wallet, progress lives in this browser only.
  let account = null; // { address, data } of the signed-in wallet
  const authToken = () => (PV && PV.signedIn() && PV.authToken ? PV.authToken() : null);
  const shortAddr = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
  function heroXp(key) {
    const src = account && authToken() ? account.data.heroes : profile.heroes;
    return ((src[key] || {}).xp) || 0;
  }
  async function fetchAccount(practiceResult) {
    const tok = authToken();
    if (!tok) { if (account) { account = null; accountChanged(); } return null; }
    try {
      const res = await fetch('/api/profile', practiceResult
        ? { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(practiceResult) }
        : { headers: { authorization: 'Bearer ' + tok } });
      if (!res.ok) return account;
      account = { address: PV.account(), data: await res.json() };
      accountChanged();
    } catch (e) { /* offline: keep what we had */ }
    return account;
  }
  let adoptTried = false;
  function accountChanged() {
    if (account && authToken()) {
      if (account.data.name) { if (document.activeElement !== $('playerName')) $('playerName').value = account.data.name; }
      else if (!adoptTried && Names.checkName(settings.name || '').ok) {
        adoptTried = true;
        saveUsername(settings.name).then((s) => { if (!s.ok) { nameMsg(s.reason + ' Your wallet has no username yet.', true); } });
      }
    }
    document.querySelectorAll('#heroes .hero').forEach((b, i) => {
      const lv = levelOf(heroXp(A.HEROES[i].key)).level;
      let em = b.querySelector('.lv');
      if (lv > 1) { if (!em) { em = document.createElement('em'); em.className = 'lv'; b.append(em); } em.textContent = 'LV ' + lv; } else if (em) em.remove();
    });
    const strip = $('accountStrip');
    if (!strip) return;
    if (!account || !authToken()) { strip.hidden = true; return; }
    const t = account.data.totals, pr = account.data.practice;
    const matches = t.matches + pr.matches, wins = t.wins + pr.wins;
    strip.hidden = false;
    strip.innerHTML = `<i class="acct-dot" aria-hidden="true"></i><span><b>${escapeHtml(account.data.name || 'Wizard')}</b><small>${shortAddr(account.address)}</small></span>
      <span class="acct-nums"><b>${matches}</b><small>matches</small></span><span class="acct-nums"><b>${wins}</b><small>wins</small></span>
      <span class="acct-nums"><b>${t.escapes + pr.escapes}</b><small>escapes</small></span><span class="acct-go">My profile ›</span>`;
  }

  function renderProfile() {
    if (authToken()) {
      if (account) renderAccountProfile(account);
      else $('profileBody').innerHTML = '<p class="muted">Loading your wallet profile…</p>';
      fetchAccount().then((a) => { if (!$('modal-profile').hidden) (a ? renderAccountProfile(a) : renderLocalProfile()); });
      return;
    }
    renderLocalProfile();
  }
  // ---- profile page: drawn with the same painted art as the results screen ----
  const PF_RANKS = [[1, 'Apprentice'], [3, 'Adept'], [5, 'Hexcaster'], [8, 'Archmage'], [12, 'Grand Alchemist']];
  const rankOf = (lv) => PF_RANKS.filter((r) => lv >= r[0]).pop()[1];
  const rankKey = (lv) => ({ Apprentice: 'apprentice', Adept: 'adept', Hexcaster: 'hexcaster', Archmage: 'archmage', 'Grand Alchemist': 'grandAlchemist' })[rankOf(lv)];
  const pfIcon = (k, fallback) => (artSrc(k) ? pfImg(k) : fallback); // painted icon when the ranks sheet exists
  const pfImg = (k, cls = '') => { const src = artSrc(k); return src ? `<img class="${cls}" src="${src}" alt="" draggable="false">` : ''; };
  const PF_SHIELD = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.6 4.6 5.4v5.8c0 4.6 3.1 8.6 7.4 10.2 4.3-1.6 7.4-5.6 7.4-10.2V5.4z" fill="currentColor"/><path d="m8.4 12.1 2.6 2.6 4.8-5" fill="none" stroke="#2b1a05" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const PF_SWORDS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 3l7 7-1.6 1.6L3 5V3zm16 0v2l-6.4 6.6L12 10l7-7zM8.5 13.5l2 2-3.8 3.8 1.2 1.2-1.4 1.4-1.6-1.6L3 22l-1-1 1.7-1.9-1.6-1.6 1.4-1.4 1.2 1.2zm7 0l3.8 3.8 1.2-1.2 1.4 1.4-1.6 1.6L22 21l-1 1-1.9-1.7-1.6 1.6-1.4-1.4 1.2-1.2-3.8-3.8z" fill="currentColor"/></svg>';
  const PF_CROWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8l4.5 4L12 4l4.5 8L21 8l-2 11H5z" fill="currentColor"/></svg>';
  /** Normalise guest (browser) and wallet (server) records into one shape for the page. */
  function pfModel(src, wallet) {
    if (wallet) {
      const d = src, t = d.totals, pr = d.practice;
      const sum = (k) => (t[k] || 0) + (pr[k] || 0);
      return { name: d.name || playerName() || 'Wizard', wallet: true, matches: sum('matches'), wins: sum('wins'), escapes: sum('escapes'), kills: sum('kills'),
        chests: sum('chests'), crits: sum('crits'), wards: sum('wards'), elites: sum('elites'), bosses: sum('bosses'), bestLoot: Math.max(t.bestLoot, pr.bestLoot),
        heroes: d.heroes, history: d.history, pending: d.history.filter((h) => !h.winKnown).length };
    }
    const p = profile, heroes = {};
    for (const [k, v] of Object.entries(p.heroes)) heroes[k] = { played: v.played || 0, wins: v.wins || 0, escapes: v.extracted || 0, xp: v.xp || 0 };
    return { name: playerName() || 'Wizard', wallet: false, matches: p.matches, wins: p.wins, escapes: p.extractions, kills: p.kills, chests: p.chests || 0,
      crits: p.crits, wards: p.wards, elites: p.elites || 0, bosses: p.bosses || 0, bestLoot: p.bestLoot, heroes, history: [], pending: 0 };
  }
  function renderPf(m, addr) {
    const totalXp = A.HEROES.reduce((a, hh) => a + ((m.heroes[hh.key] || {}).xp || 0), 0);
    const lv = levelOf(totalXp);
    const fav = A.HEROES.slice().sort((a, b) => (((m.heroes[b.key] || {}).played || 0) - ((m.heroes[a.key] || {}).played || 0)))[0];
    const favHero = ((m.heroes[fav.key] || {}).played || 0) > 0 ? fav : A.HEROES[hero];
    const losses = Math.max(0, m.matches - m.wins - m.pending);
    const rate = (n) => (m.matches ? Math.round((n / m.matches) * 100) : 0);
    const tile = (icon, v, label, cls = '', id = '') => `<div class="st ${cls}"><i>${icon}</i><b${id ? ` id="${id}"` : ''}>${v}</b><small>${label}</small></div>`;
    const wallet = m.wallet
      ? `<div class="pf-wallet on">${pfIcon('icon-wallet', '<i class="acct-dot" aria-hidden="true"></i>')}<div class="pf-addr"><small>WALLET · SEPOLIA</small><code title="${addr}">${addr}</code></div>
          <button class="ghost pf-btn" id="pfCopy" type="button">Copy</button>
          <a class="ghost pf-btn" href="${PV.explorer(addr)}" target="_blank" rel="noopener">Etherscan</a>
          <button class="ghost pf-btn pf-out" id="pfLogout" type="button">Log out</button></div>`
      : `<div class="pf-wallet"><i class="acct-dot off" aria-hidden="true"></i><div class="pf-addr"><small>GUEST</small><span>${PV && PV.enabled() ? 'Connect your wallet to keep this record on your account, on any browser.' : 'Progress is kept in this browser.'}</span></div>
          ${PV && PV.enabled() ? '<button class="primary pf-btn" id="pfLogin" type="button">Connect wallet</button>' : ''}</div>`;
    const heroesHtml = A.HEROES.map((hh) => {
      const s = m.heroes[hh.key] || {}, l = levelOf(s.xp || 0);
      return `<div class="pf-hero ${s.played ? '' : 'new'}" style="--h:${hh.color}">${pfImg('card-' + hh.key, 'pf-hero-card')}
        <b>${hh.name}</b><span class="pf-hlv">Lv ${l.level}</span>
        <div class="xp-bar pf-mini"><i style="width:${(100 * l.into / l.span).toFixed(1)}%"></i></div>
        <small>${s.played || 0} played · ${s.wins || 0} won</small></div>`;
    }).join('');
    const hist = m.history.map((h, i) => {
      const hh = A.HEROES.find((x) => x.key === h.hero) || A.HEROES[0];
      const when = new Date(h.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const fate = h.result === 'champion' ? 'Champion' : !h.winKnown && h.result === 'escaped' ? 'Escaped · winner on chain…' : RESULT_LABEL[h.result];
      return `<li class="${h.result === 'champion' ? 'winner escaped' : h.result}" style="--h:${hh.color}" data-i="${i}">
        <span class="medal">${pfImg('card-' + hh.key)}${h.result === 'champion' ? '<span class="crown">♛</span>' : ''}</span>
        <span class="who"><b>${MODE_LABEL[h.mode] || h.mode}</b>${h.selfReported ? '<span class="npc" title="Practice runs in your browser, so it reports this result">self-reported</span>' : ''}<small>${hh.name} · ${when}</small></span>
        <span class="fate">${fate}</span>
        <span class="num" title="Wizards defeated">${PF_SWORDS}<b>${h.kills}</b></span>
        <span class="num" title="Chests opened">${pfImg('icon-chest')}<b>${h.chests}</b></span>
        <span class="num loot" title="Essence carried out">${pfImg('icon-essence')}<b>${h.loot != null ? h.loot : h.realmId ? '<em>sealed</em>' : '0'}</b></span>
        <span class="pf-xp">+${h.xp} XP</span></li>`;
    }).join('');
    const w = m.matches ? (100 * m.wins) / m.matches : 0, e = m.matches ? (100 * Math.max(0, m.escapes - m.wins)) / m.matches : 0;
    $('profileBody').innerHTML = `<div class="pf">
      <div class="pf-top">
        <div class="res-portrait" style="--h:${favHero.color}">${pfImg('card-' + favHero.key)}</div>
        <div class="pf-id">
          <div class="eyebrow">WIZARD PROFILE</div>
          <div class="pf-name-row"><h2 class="pf-name">${escapeHtml(m.name)}</h2><button class="ghost pf-btn" id="pfRename" type="button">Change name</button></div>
          <form class="pf-rename" id="pfRenameForm" hidden><input id="pfRenameInput" maxlength="16" autocomplete="off" spellcheck="false" value="${escapeHtml(m.name)}">
            <button class="primary pf-btn" type="submit">Save</button><button class="ghost pf-btn" type="button" id="pfRenameCancel">Cancel</button>
            <small id="pfRenameMsg" class="name-msg">${m.wallet ? 'Tied to your wallet. Shown in matches, results and your profile.' : 'Saved in this browser. Connect a wallet to keep it on your account.'}</small></form>
          <div class="pf-rank">${pfImg('rank-' + rankKey(lv.level), 'pf-emblem')}<span class="pf-lv">Lv ${lv.level}</span><b>${rankOf(lv.level)}</b><small>favourite wizard <span style="color:${favHero.color}">${favHero.name}</span></small></div>
          <div class="xp"><div class="xp-head"><b>Total mastery</b><span>${totalXp} XP · ${lv.span - lv.into} to Lv ${lv.level + 1}</span></div><div class="xp-bar"><i style="width:${(100 * lv.into / lv.span).toFixed(1)}%"></i></div></div>
          ${wallet}
        </div>
      </div>
      <div class="res-h">Record</div>
      <div class="res-stats pf-stats">
        ${tile(pfImg('icon-potion'), m.matches, 'Matches')}
        ${tile(pfIcon('icon-trophy', PF_CROWN), m.wins, 'Wins', 'gold pf-crown', 'accWins')}
        ${tile(pfIcon('icon-defeat', PF_SWORDS), losses, 'Losses', 'red', 'accLosses')}
        ${tile(pfIcon('icon-portal', pfImg('fx-portalRing')), rate(m.escapes) + '%', 'Escape rate')}
        ${tile(pfImg('icon-essence'), m.bestLoot, 'Most essence', 'gold')}
        ${tile(PF_SWORDS, m.kills, 'Wizards defeated', 'red')}
        ${tile(pfImg('icon-chest'), m.chests, 'Chests opened')}
        ${tile(pfImg('icon-flaskArcane'), m.crits, 'Critical hexes', 'violet')}
        ${tile(pfImg('eliteGolem'), m.elites, 'Elites slain')}
        ${tile(pfImg('boss'), m.bosses, 'Wardenfalls', 'violet')}
      </div>
      <div class="pf-ratio" title="How your matches ended"><i class="w" style="width:${w}%"></i><i class="e" style="width:${e}%"></i><i class="l"></i></div>
      <div class="pf-legend"><span class="w">Champion ${rate(m.wins)}%</span><span class="e">Escaped ${rate(Math.max(0, m.escapes - m.wins))}%</span><span class="l">Fell or got lost ${rate(m.matches - m.escapes)}%</span></div>
      ${m.wallet ? `<div class="res-h">Prizes</div><div id="accPrizeList" class="pf-prizes"><p class="muted small">${m.history.some((h) => h.realmId) ? 'Reading your realms from the contract…' : 'No Prize Matches yet. The winner takes 80% of the pool, paid in test tokens on Sepolia.'}</p></div>` : ''}
      ${PV && PV.enabled() ? '<div class="res-h">Seasons</div><div id="pfSeasons" class="pf-seasons"><p class="muted small">Reading the seasons from Sepolia…</p></div>' : ''}
      <div class="res-h">Wizards</div>
      <div class="pf-heroes">${heroesHtml}</div>
      ${m.wallet ? `<div class="res-h">Recent matches</div>${hist ? `<ol class="standings-list pf-history">${hist}</ol>` : '<p class="muted small" style="text-align:center">No matches on this wallet yet. Play one and it shows up here.</p>'}` : ''}
      <div class="res-h">Achievements</div>
      ${achievementList(profile)}
      <p class="muted pf-note">${m.wallet ? 'Online and verified matches are recorded by the game server. Practice runs in your browser, so those rows say self-reported. Prizes and verified winners are read from the contract.' : 'Guest progress lives in this browser only.'} Mastery is cosmetic and never changes match balance.</p>
    </div>`;
    const rn = $('pfRename'), form = $('pfRenameForm'), inp = $('pfRenameInput'), msg = $('pfRenameMsg');
    rn.onclick = () => { form.hidden = false; rn.hidden = true; inp.focus(); inp.select(); };
    $('pfRenameCancel').onclick = () => { form.hidden = true; rn.hidden = false; };
    inp.oninput = () => { const r = Names.checkName(inp.value); msg.textContent = r.ok ? 'Looks good.' : r.reason; msg.classList.toggle('bad', !r.ok); };
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const s = await saveUsername(inp.value);
      if (!s.ok) { msg.textContent = s.reason; msg.classList.add('bad'); return; }
      $('playerName').value = s.name; Sound.play('ui');
      toast(`You are now ${s.name}`, 2000);
      if (account && authToken()) renderAccountProfile(account); else renderLocalProfile();
    };
    const cp = $('pfCopy');
    if (cp) cp.onclick = () => { navigator.clipboard && navigator.clipboard.writeText(addr).then(() => { cp.textContent = 'Copied'; setTimeout(() => (cp.textContent = 'Copy'), 1400); }); };
    const lo = $('pfLogout');
    // the match server ties the wallet to the socket's session too: drop both, the next connection starts fresh
    if (lo) lo.onclick = () => { PV.signOut(); dropServerSession(); account = null; accountChanged(); renderLocalProfile(); toast('Signed out. Your record stays with your wallet.', 2600); };
    const li = $('pfLogin');
    if (li) li.onclick = async () => {
      li.disabled = true; li.textContent = 'Check your wallet…';
      try { await connect(); await PV.connect(); } catch (e) { /* the wallet panel shows the error */ }
      if (await fetchAccount()) renderAccountProfile(account); else { li.disabled = false; li.textContent = 'Connect wallet'; }
    };
    loadPfSeasons();
  }

  // ---- seasons, read straight from the season contract on Sepolia ----
  // Season points are encrypted, so while a season runs nobody (not even this server) can rank players.
  // When it ends, the contract compares everyone's points under encryption and only the top 3 are decrypted.
  // So the block shows exactly that: three sealed places, your own line, and last season's revealed top 3.
  const SEASON_SPLIT = ['50%', '30%', '20%'];
  const seasonNames = {}; // lower-case address -> username (public: names are shown in every match)
  let pfSeasonData = null, seasonErr = '';
  const tok = (v) => (Number(v) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const leftText = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400), hh = Math.floor((sec % 86400) / 3600), mm = Math.floor((sec % 3600) / 60);
    return d ? `${d}d ${hh}h` : hh ? `${hh}h ${mm}m` : `${mm}m`;
  };
  const dayText = (t) => new Date(t * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  async function loadPfSeasons(refresh) {
    if (!$('pfSeasons') || !PV || !PV.seasons) return;
    seasonErr = '';
    PV.onSeasons((d) => { pfSeasonData = d; namesThenDraw(); });
    const d = await PV.seasons(refresh);
    if (!$('pfSeasons')) return;
    if (!d) { $('pfSeasons').innerHTML = '<p class="muted small">The seasons could not be read from Sepolia right now. Try again in a moment.</p>'; return; }
    pfSeasonData = d;
    namesThenDraw();
  }
  async function namesThenDraw() {
    const d = pfSeasonData;
    const want = [];
    for (const k of ['weekly', 'monthly']) {
      const p = d && d[k] && d[k].prev;
      if (p && p.published) for (const w of p.winners) if (!/^0x0+$/.test(w) && !(w.toLowerCase() in seasonNames)) want.push(w);
    }
    if (want.length) {
      try {
        const r = await fetch('/api/names?a=' + want.join(','));
        const got = r.ok ? await r.json() : {};
        for (const w of want) seasonNames[w.toLowerCase()] = got[w.toLowerCase()] || '';
      } catch (e) { /* addresses are shown instead */ }
    }
    drawPfSeasons();
  }
  function seasonCard(s, rules, me) {
    const now = Date.now() / 1000;
    const weekly = s.kind === 0, period = weekly ? 'week' : 'month';
    const isMe = (a) => me && a.toLowerCase() === me.toLowerCase();
    const who = (a) => (isMe(a) ? 'You' : seasonNames[a.toLowerCase()] ? escapeHtml(seasonNames[a.toLowerCase()]) : shortAddr(a));
    const sealed = SEASON_SPLIT.map((pct, i) => `<li class="sealed"><span class="pos">${i + 1}</span><b>Sealed</b><em>${pct}</em></li>`).join('');
    let you;
    if (!s.mine) you = `<li class="me"><span class="pos">You</span><small>Connect your wallet to see your season.</small></li>`;
    else {
      const n = s.mine.matches, need = Math.max(0, rules.minMatches - n);
      const pts = s.myPoints != null ? `<b class="pts">${s.myPoints} points</b>`
        : n ? `<button class="link" type="button" data-sact="seasonPoints" data-kind="${s.kind}">reveal my points</button>` : '';
      you = `<li class="me"><span class="pos">You</span><b>${n} Prize Match${n === 1 ? '' : 'es'}</b><small>${need ? `${need} more to be ranked` : 'in the ranking'}${pts ? ' · ' + pts : ''}</small></li>`;
    }
    let last = '';
    const p = s.prev;
    if (p && p.pool > 0n) {
      if (p.published) {
        const ws = p.winners.map((w, i) => ({ w, r: p.rewards[i], i })).filter((x) => !/^0x0+$/.test(x.w));
        last = ws.length
          ? `<div class="pf-last"><small>Last ${period}'s top 3</small><ol>${ws.map((x) => `<li class="${isMe(x.w) ? 'mine' : ''}"><span class="pos">${x.i + 1}</span><b>${who(x.w)}</b><em>${tok(x.r)}</em></li>`).join('')}</ol></div>`
          : `<p class="pf-last muted small">Nobody played enough Prize Matches last ${period}, so its pool moved into this season.</p>`;
        if (p.myClaim === 'ready') last += `<button class="primary pf-btn" type="button" data-sact="claimSeason" data-kind="${s.kind}" data-id="${p.id}">Claim ${tok(p.myReward)} cUSDTMock · by ${dayText(p.claimBy)}</button>`;
        else if (p.myClaim === 'claimed') last += `<p class="muted small">You claimed your ${tok(p.myReward)} cUSDTMock.</p>`;
        else if (p.myClaim === 'expired') last += `<p class="muted small">The claim window for your reward closed on ${dayText(p.claimBy)}.</p>`;
      } else if (p.rankingDone) {
        last = `<div class="pf-last"><small>Last ${period}'s top 3 has been picked under encryption.</small>${me ? `<button class="ghost pf-btn" type="button" data-sact="publishSeason" data-kind="${s.kind}" data-id="${p.id}">Reveal the winners</button>` : ''}</div>`;
      } else if (now >= p.rankFrom) {
        last = `<div class="pf-last"><small>Last ${period} has ended. Anyone can start the encrypted ranking.</small>${me ? `<button class="ghost pf-btn" type="button" data-sact="rank" data-kind="${s.kind}" data-id="${p.id}">Rank it</button>` : ''}</div>`;
      } else last = `<p class="pf-last muted small">Last ${period}'s top 3 can be picked from ${dayText(p.rankFrom)}.</p>`;
    }
    return `<div class="pf-season">
      <div class="pf-season-head"><b>${weekly ? 'Weekly' : 'Monthly'} season</b><span>ends in ${leftText(s.end - now)}</span></div>
      <small class="pf-season-sub">Pool ${tok(s.pool)} cUSDTMock · ${s.participants} wizard${s.participants === 1 ? '' : 's'}</small>
      <ol class="pf-top3">${sealed}${you}</ol>
      ${last}
    </div>`;
  }
  function drawPfSeasons() {
    const box = $('pfSeasons'), d = pfSeasonData;
    if (!box || !d || !d.weekly || !d.monthly) return;
    const me = PV.account ? PV.account() : null;
    const busy = PV.busyLabel ? PV.busyLabel() : '', err = seasonErr;
    box.innerHTML = `<div class="pf-season-grid">${seasonCard(d.weekly, d.rules, me)}${seasonCard(d.monthly, d.rules, me)}</div>
      ${busy ? `<p class="muted small pf-season-busy">${escapeHtml(busy)}…</p>` : err ? `<p class="name-msg bad">${escapeHtml(err)}</p>` : ''}
      <p class="muted pf-note">Only Prize Matches count, and you need ${d.rules.minMatches} in a season to be ranked. Points stay encrypted on Sepolia,
      so nobody can see the standings while a season runs, not even us. When it ends, the contract compares everyone's points without
      decrypting them and reveals only the top 3, who share the pool 50 / 30 / 20 %. Your profile and match history are never reset.</p>`;
    box.querySelectorAll('[data-sact]').forEach((b) => {
      b.disabled = !!busy;
      b.onclick = async () => {
        b.disabled = true;
        const before = PV.lastError(); // only an error from this action belongs here
        await PV.seasonAction(b.dataset.sact, Number(b.dataset.kind), b.dataset.id);
        const after = PV.lastError();
        seasonErr = after && after !== before ? after : '';
        drawPfSeasons();
      };
    });
  }
  // Achievement badges. A painted badge named ach-<id> in the art manifest replaces the stand-in icon.
  const ACH_ART = { firstEscape: 'fx-portalRing', champion: 'ban-victory', wardbreaker: 'icon-radiantShield', wardenfall: 'boss', critical: 'icon-flaskArcane',
    hoarder: 'icon-chest', rich: 'icon-essence', untouched: 'icon-herbs', allfive: 'sigilStar', veteran: 'sigilFlame' };
  const achievementList = (p) => {
    const got = ACHIEVEMENTS.filter(([id]) => p.achievements[id]).length;
    return `<div class="pf-ach-sum">${got} of ${ACHIEVEMENTS.length} unlocked</div><div class="pf-achs">${ACHIEVEMENTS.map(([id, name]) => {
      const at = p.achievements[id], m = /^(.*?)\s*\((.*)\)$/.exec(name), title = m ? m[1] : name, how0 = m ? m[2] : ACH_HOW[id] || '', how = how0.charAt(0).toUpperCase() + how0.slice(1);
      return `<div class="pf-ach ${at ? 'got' : 'locked'}"><span class="pf-ach-art">${pfImg(artSrc('ach-' + id) ? 'ach-' + id : ACH_ART[id])}</span>
        <b>${title}</b><small>${how}</small><em>${at ? 'Unlocked ' + new Date(at).toLocaleDateString() : 'Locked'}</em></div>`;
    }).join('')}</div>`;
  };
  function renderLocalProfile() { renderPf(pfModel(null, false), null); }
  const MODE_LABEL = { practice: 'Practice', quick: 'Quick match', private: 'Friends', solo: 'Solo', verified: 'Verified', prize: 'Prize match' };
  const RESULT_LABEL = { champion: 'Champion', escaped: 'Escaped', lost: 'Lost in the realm', fallen: 'Fallen' };
  function renderAccountProfile(a) {
    renderPf(pfModel(a.data, true), a.address);
    resolveRealms(a.data);
  }
  /** Winners and prizes of verified/prize matches come straight from the realm contract. */
  async function resolveRealms(d) {
    const rows = d.history.filter((h) => h.realmId && h.slot != null).slice(0, 12);
    if (!rows.length || !PV || !PV.realmInfo) return;
    let chainWins = 0, chainLosses = 0, prizes = 0;
    const prizeRows = [];
    for (const h of rows) {
      let info;
      try { info = await PV.realmInfo(h.realmId); } catch (e) { continue; }
      if ($('modal-profile').hidden) return;
      const settled = info.statusCode >= 4; // Settled / Refunding / Cancelled
      const arena = Number(info.arenaWinner), prizeW = Number(info.prizeWinner);
      if (!h.winKnown && settled) { if (arena === h.slot) chainWins++; else chainLosses++; }
      const row = document.querySelector(`.pf-history li[data-i="${d.history.indexOf(h)}"]`);
      if (row && settled && !h.winKnown) {
        row.querySelector('.fate').textContent = arena === h.slot ? 'Champion (on chain)' : RESULT_LABEL[h.result];
        if (arena === h.slot) row.classList.add('winner');
      }
      if (prizeW === h.slot && info.prizeAmount > 0n) {
        prizes++;
        const claimed = (Number(info.claimedMask) >> h.slot) & 1;
        prizeRows.push(`<div class="prize-row">${pfImg('icon-essence')}<b>+${(Number(info.prizeAmount) / 1e6).toFixed(2)} cUSDTMock</b><small>${new Date(h.at).toLocaleDateString()} · Prize Match won</small><span class="pf-claim ${claimed ? 'ok' : ''}">${claimed ? 'Claimed' : 'Not claimed yet'}</span></div>`);
      }
    }
    const pending = d.history.filter((h) => !h.winKnown).length;
    if ($('accWins')) {
      const t = d.totals, pr = d.practice, matches = t.matches + pr.matches, wins = t.wins + pr.wins + chainWins;
      $('accWins').textContent = wins;
      $('accLosses').textContent = Math.max(0, matches - wins - Math.max(0, pending - chainWins - chainLosses));
      if ($('accPrizes')) $('accPrizes').textContent = prizes;
      $('accPrizeList').innerHTML = prizeRows.join('') || '<p class="muted small">No prizes won yet. Prize Matches pay 80% of the pool to the winner, read here from the contract.</p>';
    }
  }

  // ========================================================== SCENES ==
  function setScene(s) {
    // the menu backdrop and the queue flythrough draw a different world than the match: start the
    // renderer's per-entity memory (motion, corpses, afterimages) fresh when switching to them
    if (s !== scene && (s === 'menu' || s === 'queue')) Art.reset();
    scene = s;
    $('menu').hidden = s !== 'menu';
    if (s !== 'play' && camp.on) stopCamp();
    if (s !== 'play' && xray) setXray(false);
    $('queue').hidden = !(s === 'queue' || (s === 'play' && camp.on && camp.queue));
    $('hud').hidden = s !== 'play';
    $('results').hidden = s !== 'results';
    $('touch').hidden = !(isTouch && s === 'play');
    clearInput();
    emit('scene', s);
    if (s === 'menu') { renderDaily(); Sound.setIntensity(0); if (wg.err) { wg.err = ''; wg.at = -1; hideWalletGuide(); } } // a failed join has nothing to retry here
    syncQueueJoin();
  }

  function resetMatchState() {
    Art.reset(); // nothing from the menu demo or the last match carries into this one
    snaps = []; view = null; lastEventId = 0; pred = null;
    selElement = A.HEROES[hero].element;
    Object.assign(matchStats, { crits: 0, wards: 0, chests: 0, kills: 0, elites: 0, boss: false, flasks: 0, minHp: 999, casts: 0, dashes: 0, moved: 0, lootExplained: false });
    matchXpNow = 0; $('xpNow').textContent = '0'; document.querySelectorAll('.xp-pop').forEach((x) => x.remove());
    hintStep = 0; hintShownAt = 0; resetTips();
    hintsTrained = store.get('trained', false); hintExtractSeen = store.get('hintExtract', false); // read once per match, not every frame
    flaskThrows.length = 0;
    streak.kills = []; streak.hexOk = []; streak.firstBlood = false; streak.life = 0; streak.unstoppable = false; cine = null;
    $('feed').innerHTML = '';
    hudCache.clear();
    buildSkillBar();
    buildFlaskBar();
  }

  // ---------------------------------------------------------- practice --
  function startPractice(seed) {
    leaveNetwork();
    matchMode = 'practice'; engineMode = 'practice'; slot = 0;
    resetMatchState();
    // NPC difficulty follows how many matches you have played (first match about 13% easier)
    local = A.create([{ name: playerName(), hero, human: true }], seed != null ? { mode: 'practice', seed, played: profile.matches } : { mode: 'practice', played: profile.matches });
    runLocal();
    enterPlay();
    emit('matchStart', { mode: 'practice', engineMode, slot });
  }
  /** Step the local engine at 30 Hz (practice match or the camp). */
  function runLocal() {
    pushSnap(A.view(local, 0));
    clearInterval(localTimer);
    let lastT = performance.now();
    localTimer = setInterval(() => {
      if (!local) return;
      const now = performance.now();
      if (Art.fx.hitstop > 0) { lastT = now; return; } // freeze-frame on big hits
      let steps = Math.min(4, Math.round((now - lastT) / (1000 / 30)));
      lastT = now;
      if (steps < 1) steps = 1;
      const sdt = Art.fx.slowmo > 0 ? (1 / 30) * 0.4 : 1 / 30;
      for (let i = 0; i < steps && !local.ended; i++) A.step(local, { 0: buildInput() }, sdt);
      pushSnap(A.view(local, 0));
      if (local.ended) { clearInterval(localTimer); const rep = localReport(local); setTimeout(() => showResults(rep), 1800); }
    }, 1000 / 30);
  }
  function localReport(g) {
    const r = A.report(g);
    return {
      mode: 'practice', engineMode: 'practice', endedAt: r.endedAt, arenaWinner: r.arenaWinner, provisionalWinner: r.provisionalWinner, you: 0,
      slots: r.slots.map((x) => ({ slot: x.slot, human: x.human, name: x.name, hero: x.hero, extracted: x.extracted, abandoned: false, alive: x.alive, kills: x.kills.length, killedBy: x.killedBy, chests: x.chestsOpened.length, essence: x.slot === 0 || (x.extracted && r.arenaWinner === x.slot) ? x.essenceKnown : undefined })),
    };
  }
  /** The name other players see: the wallet's username, else this browser's username, else the hero's name. */
  function playerName() {
    const acct = account && authToken() && account.data && account.data.name;
    if (acct) return acct;
    const r = Names.checkName(settings.name || '');
    return r.ok ? r.name : A.HEROES[hero].name;
  }
  /** Save a username: checked here and again by the server, unique across wallets, kept per browser for guests. */
  async function saveUsername(raw) {
    const r = Names.checkName(raw);
    if (!r.ok) return { ok: false, reason: r.reason };
    const tok = authToken();
    if (tok) {
      try {
        const res = await fetch('/api/profile', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify({ setName: r.name }) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { ok: false, reason: body.error || 'Could not save the name.' };
        account = { address: PV.account(), data: body }; accountChanged();
      } catch (e) { return { ok: false, reason: 'The server is not reachable. Try again in a moment.' }; }
    }
    settings.name = r.name; saveSettings();
    return { ok: true, name: r.name, wallet: !!tok };
  }
  function nameMsg(text, bad) { const el = $('nameMsg'); if (el) { el.textContent = text || ''; el.classList.toggle('bad', !!bad); } }

  function enterPlay() {
    setScene('play');
    const badge = $('modeBadge');
    if (camp.on) { badge.textContent = 'CAMP · NOTHING HERE COUNTS'; badge.className = 'badge'; }
    else if (engineMode === 'verified') { badge.textContent = 'VERIFIED · ZAMA FHE'; badge.className = 'badge verified'; }
    else if (matchMode === 'practice') { badge.textContent = 'PRACTICE · SIMULATED SECRETS'; badge.className = 'badge'; }
    else { badge.textContent = 'ONLINE · SIMULATED SECRETS'; badge.className = 'badge'; }
    requestAnimationFrame(placeXray);
    $('hudName').textContent = playerName();
    $('hudName').style.fontSize = playerName().length > 13 ? '12px' : playerName().length > 9 ? '14px' : '';
    Art.portrait($('hudPortrait'), hero, 0);
    Sound.startMusic();
    Sound.play('phase');
  }

  // ============================================================ NETWORK ==
  const net = { ws: null, token: tabStore.get('pp_token') || null, want: false, retry: 0, retryT: 0, connecting: null, pingAt: 0, rtt: 0, queuedMode: null, code: null, lastSend: 0, lastQueue: null, requeueT: 0 };
  function wsUrl() { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'; }
  /** Waiting in an online queue (the camp runs meanwhile). */
  const queuedOnline = () => camp.on && camp.queue && !!net.queuedMode && net.queuedMode !== 'practice';
  /** Should a dropped socket be reopened? Only while an online queue or match is on screen. */
  const wantsLink = () => net.want && scene === 'play' && !!net.queuedMode && net.queuedMode !== 'practice';
  function connect() {
    if (net.ws && net.ws.readyState === 1 && !net.connecting) return Promise.resolve();
    if (net.connecting) return net.connecting; // a socket is already opening: share its result
    clearTimeout(net.retryT);
    const p = new Promise((resolve, reject) => {
      if (location.protocol === 'file:') return reject(new Error('Online play needs the match server (npm start).'));
      let ws;
      try { ws = new WebSocket(wsUrl()); } catch (e) { reject(e); scheduleReconnect(); return; }
      net.ws = ws; net.want = true;
      let opened = false;
      ws.onopen = () => { opened = true; ws.send(JSON.stringify({ t: 'hello', resume: net.token })); };
      ws.onmessage = (e) => {
        let m; try { m = JSON.parse(e.data); } catch (err) { return; }
        if (m.t === 'welcome') { onWelcome(m); resolve(); }
        onServer(m);
      };
      ws.onclose = (e) => {
        if (net.ws !== ws) { reject(new Error('Connection closed')); return; } // replaced or signed out
        net.ws = null;
        if (opened && e.code === 4000) { toast('This match was opened in another tab.'); net.want = false; reject(new Error('Opened in another tab')); return; }
        reject(new Error('Match server unavailable'));
        scheduleReconnect();
      };
      ws.onerror = () => {};
    });
    net.connecting = p;
    const done = () => { if (net.connecting === p) net.connecting = null; };
    p.then(done, done);
    return p;
  }
  /** Reopen a dropped socket with growing pauses (capped at 30 s), for as long as the queue or match is on screen. */
  function scheduleReconnect() {
    clearTimeout(net.retryT);
    if (!wantsLink()) return;
    const delay = Math.min(30000, 500 * 2 ** Math.min(net.retry++, 6)) + Math.random() * 400;
    setText('netInfo', 'RECONNECTING…');
    net.retryT = setTimeout(() => {
      if (!wantsLink() || net.ws) return;
      connect().catch(() => { /* onclose schedules the next try */ });
    }, delay);
  }
  function onWelcome(m) {
    net.token = m.token; tabStore.set('pp_token', m.token);
    net.retry = 0;
    // a resumed session may be handed straight back into its running match (e.g. after a page reload): accept that
    // 'start' / 'room' for a moment even though this page has not queued anything yet
    net.resumeUntil = m.resumed ? Date.now() + 4000 : 0;
    if (PV) PV.resendAuth();
    if (!m.resumed && scene === 'play' && !local && !camp.on && net.queuedMode && net.queuedMode !== 'practice') {
      // the server no longer knows this session (it restarted or we were away too long): the match is gone
      net.queuedMode = null; queueDeadline = 0;
      if (PV) PV.reset();
      setScene('menu');
      toast('The connection was lost for too long and the match could not be resumed.', 5000);
      return;
    }
    if (queuedOnline()) {
      // a dropped socket also drops us from a forming room: if the server does not send the room back, queue again
      clearTimeout(net.requeueT);
      net.requeueT = setTimeout(() => {
        net.requeueT = 0;
        if (!queuedOnline() || !net.lastQueue) return;
        // a verified or prize queue gets a new realm: leave the old one properly first (sweep, keep a refund claimable)
        if (PV && (net.lastQueue.mode === 'prize' || net.lastQueue.verified)) PV.abandon();
        send(net.lastQueue);
      }, 1000);
    }
  }
  function send(m) { if (net.ws && net.ws.readyState === 1) { net.ws.send(JSON.stringify(m)); return true; } return false; }
  function leaveNetwork() {
    if (net.ws) { send({ t: 'leave' }); }
    net.queuedMode = null; queueDeadline = 0;
    clearTimeout(net.requeueT); net.requeueT = 0;
  }
  /** Log out: close the socket and forget its session, so the next connection starts unauthenticated. */
  function dropServerSession() {
    clearTimeout(net.retryT); clearTimeout(net.requeueT); net.requeueT = 0;
    net.want = false; net.queuedMode = null;
    const ws = net.ws;
    net.ws = null; net.connecting = null;
    if (ws) { try { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'leave' })); ws.close(1000, 'signed out'); } catch (e) { /* already closed */ } }
    net.token = null; tabStore.del('pp_token');
  }
  async function queueOnline(mode, code, extra) {
    if (local) { clearInterval(localTimer); local = null; }
    try {
      setStatus('Connecting…');
      await connect();
    } catch (e) {
      setStatus(''); toast(e.message + '. Practice mode is always available.'); return;
    }
    matchMode = mode === 'private' ? 'friends' : mode === 'solo' && extra && extra.verified ? 'verifiedSolo' : mode;
    net.queuedMode = mode; net.code = code || null;
    net.lastQueue = Object.assign({ t: 'queue', mode, hero, name: playerName(), code, played: profile.matches }, extra || {}); // sent again after a reconnect
    send(net.lastQueue);
    if (mode !== 'solo') showQueue(mode, code);
    else setStatus('Opening your verified realm…');
  }
  // Verified modes need the chain layer configured on this server and a signed-in Sepolia wallet.
  let authWaiter = null;
  function waitForAuth(ms) {
    if (authWaiter) authWaiter(false); // only one sign-in is awaited at a time
    return new Promise((resolve) => {
      const done = (ok) => { clearTimeout(timer); if (authWaiter === done) authWaiter = null; resolve(ok); };
      const timer = setTimeout(() => done(false), ms);
      authWaiter = done;
    });
  }
  /** Header wallet button: connects (MetaMask etc., Sepolia only) and toggles the wallet panel. */
  function initWalletButton() {
    const btn = $('walletBtn'), pop = $('walletPop');
    const setOpen = (o) => { pop.hidden = !o; btn.setAttribute('aria-expanded', String(o)); };
    const refresh = () => {
      const acc = PV && PV.signedIn() && PV.account();
      btn.classList.toggle('on', !!acc);
      btn.classList.toggle('off', !PV || PV.enabled() === false);
      $('walletLabel').textContent = acc ? acc.slice(0, 6) + '…' + acc.slice(-4) : 'Connect wallet';
      // the wallet sign-in is the login: load the account when it appears, drop it when it goes
      const signedAs = acc || null;
      if (signedAs !== refresh.last) { refresh.last = signedAs; fetchAccount(); }
    };
    btn.onclick = async () => {
      audioInit();
      if (!pop.hidden) return setOpen(false);
      setOpen(true);
      if (PV && PV.enabled() && window.ethereum && !PV.signedIn()) {
        try { await connect(); await PV.connect(); } catch (e) { /* the wallet panel shows the error */ }
        refresh();
      }
    };
    document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !e.target.closest('.wallet-wrap')) setOpen(false); });
    setInterval(refresh, 1000); refresh();
  }
  // ---------------------------------------------------------- wallet guide --
  // Every wallet request of a verified match, explained before the wallet opens: connect, sign in, join.
  const WG = [
    ['connect', 'Connect your wallet', () => 'Pick the account to play with. If your wallet asks, allow the switch to the Sepolia test network.'],
    ['sign', 'Sign in', () => 'A free signature, no gas. It proves the wallet is yours, so your profile and username follow you.'],
    ['join', 'Join the realm', (d) => d.funded
      ? `One transaction: your test-token entry, plus gas and ${d.budget || '0.02'} test ETH for this match's session key. The first time, your wallet also asks you to approve exactly the entry amount.`
      : `One transaction: Sepolia gas plus ${d.budget || '0.02'} test ETH for this match's session key. After this the session key signs every flask and chest, so there are no more pop-ups. What it does not use comes back after the match.`],
  ];
  const wg = { at: -1, done: -1, d: {}, err: '', closeT: 0, stage: '', kind: '', hash: '', since: 0, hintT: 0 };
  const txLink = (h) => /^0x[0-9a-f]{64}$/i.test(h || '') ? ` <a href="https://sepolia.etherscan.io/tx/${h}" target="_blank" rel="noopener">View on Etherscan</a>` : '';
  const NO_WINDOW = ' No window? Click your wallet\'s icon in the browser toolbar: the request is waiting there.';
  function renderWalletGuide() {
    $('walletGuide').classList.toggle('docked', camp.on && camp.queue); // beside the camp, not over it
    $('wgSteps').innerHTML = WG.map(([, title, text], i) => `<li class="${i <= wg.done ? 'done' : i === wg.at ? 'now' : ''}"><i>${i <= wg.done ? '✓' : i + 1}</i><div><b>${title}</b><span>${text(wg.d)}</span></div></li>`).join('');
    const late = Date.now() - wg.since > 8000;
    let now = '', cls = 'wait';
    if (wg.err) { now = esc(wg.err); cls = 'bad'; }
    else if (wg.done >= WG.length - 1) { now = 'Verified on Sepolia. All set, have fun!' + txLink(wg.hash); cls = 'good'; }
    else if (wg.signedOnly) { now = 'Signed in. Your wallet is ready: press Verified Match or Prize Match to play.'; cls = 'good'; }
    else if (wg.at === 2) {
      // a new session key was made after the first join attempt: say why the wallet asks again, calmly
      if (wg.note && (!wg.stage || wg.stage === 'wallet')) now = esc(wg.note) + (late ? NO_WINDOW : '');
      else if (wg.stage === 'wallet') now = (/operator/i.test(wg.kind) ? 'Your wallet is asking you to let the realm take exactly the entry (first time only).' : 'Your wallet is asking you to confirm the join.') + (late ? NO_WINDOW : ' Check the wallet window.');
      else if (wg.stage === 'sent') now = (/operator/i.test(wg.kind) ? 'Approval sent. Waiting for Sepolia to confirm it, then your wallet asks for the join.' : 'Sent. Waiting for Sepolia to confirm it, usually 10 to 20 seconds.') + txLink(wg.hash);
      else if (wg.stage === 'confirmed') now = 'Confirmed on Sepolia.' + txLink(wg.hash);
      else now = 'Getting the transaction ready…';
    } else if (wg.at >= 0) now = `Your wallet is asking you to ${WG[wg.at][1].toLowerCase()}.` + (late ? NO_WINDOW : ' Check the wallet window.');
    $('wgNow').innerHTML = now;
    $('wgNow').className = 'wg-now ' + cls;
    $('wgRetry').hidden = !(wg.err && wg.at === 2);
    clearTimeout(wg.hintT);
    if (!late && !wg.err && wg.at >= 0) wg.hintT = setTimeout(renderWalletGuide, 8100 - (Date.now() - wg.since));
    syncQueueJoin();
  }
  /** The guide holds the only Try again. Hidden with a failed join, the queue card offers the same retry. */
  function syncQueueJoin() {
    const b = $('queueJoin'); if (!b) return;
    const verifiedQueue = queuedOnline() && (matchMode === 'verifiedSolo' || net.queuedMode === 'prize');
    // after a failed join with the guide hidden, or a prize card closed before joining
    const pending = PV && PV.pendingJoin && PV.pendingJoin();
    b.hidden = !(verifiedQueue && ((wg.err && wg.at === 2 && $('walletGuide').hidden) || pending));
  }
  function hideWalletGuide() {
    clearTimeout(wg.closeT);
    const box = $('walletGuide');
    if (box.contains(document.activeElement)) document.activeElement.blur(); // game keys go back to the game
    box.hidden = true; syncQueueJoin();
  }
  function walletStep(name, d = {}) {
    clearTimeout(wg.closeT);
    const box = $('walletGuide');
    const fresh = { err: '', note: '', stage: '', kind: '', hash: '', since: Date.now(), signedOnly: false };
    if (name === 'show') box.hidden = false;
    else if (name === 'stage') Object.assign(wg, { stage: d.stage, kind: d.kind || '', hash: d.hash || '', since: Date.now() });
    else if (name === 'connect') { Object.assign(wg, fresh, { at: 0, done: -1 }); box.hidden = false; }
    else if (name === 'sign') { Object.assign(wg, fresh, { at: 1, done: 0 }); box.hidden = false; }
    else if (name === 'signed') {
      Object.assign(wg, fresh, { at: 2, done: 1 });
      // signed in from the wallet button with no match on the way: say so and get out of the way
      const matchOnTheWay = !!walletCheck || queuedOnline() || !!(PV && PV.pendingJoin && PV.pendingJoin());
      if (!matchOnTheWay) { wg.signedOnly = true; wg.closeT = setTimeout(hideWalletGuide, 1800); }
    }
    else if (name === 'join') { Object.assign(wg, fresh, { at: 2, done: 1, d }); box.hidden = false; }
    else if (name === 'joined') { Object.assign(wg, { at: -1, done: 2, err: '', hash: d.hash || wg.hash }); wg.closeT = setTimeout(hideWalletGuide, 4000); }
    else if (name === 'failed' && d.retrying) { Object.assign(wg, { err: '', note: d.error || '', stage: '', since: Date.now() }); box.hidden = false; }
    else if (name === 'failed') {
      const e = d.error || 'The wallet request did not go through.';
      wg.err = /reject|denied|cancel/i.test(e) ? `You declined it in the wallet, so nothing was sent. ${wg.at === 2 ? 'Press Try again when you are ready.' : 'Press Verified Match again when you are ready.'}` : e;
      box.hidden = false;
    }
    renderWalletGuide();
  }
  if (PV && PV.onWalletStep) PV.onWalletStep(walletStep);
  $('wgHide').onclick = hideWalletGuide;
  const retryJoin = () => { if (PV && PV.retryJoin) PV.retryJoin(); };
  $('wgRetry').onclick = retryJoin;
  $('queueJoin').onclick = () => { audioInit(); retryJoin(); };

  /** One wallet check at a time: a second press gets the same answer, and both verified buttons wait. */
  let walletCheck = null;
  function ensureVerifiedWallet() {
    if (walletCheck) return walletCheck;
    const btns = [$('modeVerifiedSolo'), $('modePrize')];
    btns.forEach((b) => { if (b) b.disabled = true; });
    walletCheck = checkVerifiedWallet().finally(() => { walletCheck = null; btns.forEach((b) => { if (b) b.disabled = false; }); });
    return walletCheck;
  }
  async function checkVerifiedWallet() {
    if (typeof window.Game.prizeHandler === 'function') return 'handled';
    if (!PV || !PV.enabled()) {
      toast('Verified mode is not configured on this server. Practice, Quick Play and Friends still work.', 5000);
      setStatus('Verified mode not configured on this server.');
      return false;
    }
    try { await connect(); } catch (e) { toast(e.message, 4000); return false; }
    if (!PV.signedIn()) {
      setStatus('Connect and sign in with your Sepolia wallet…');
      const authed = waitForAuth(120000);
      try { await PV.connect(); } catch (e) { /* verified.js shows its own error */ }
      if (!PV.signedIn()) { setStatus(''); authWaiter && authWaiter(false); return false; }
      if (!(await authed)) { setStatus('The server did not accept the wallet sign-in.'); return false; }
      setStatus('');
    }
    return true;
  }
  async function requestPrize() {
    const ok = await ensureVerifiedWallet();
    if (ok === 'handled') { window.Game.prizeHandler({ hero, name: playerName() }); return; }
    if (ok) queueOnline('prize');
  }
  async function requestVerifiedSolo() {
    const ok = await ensureVerifiedWallet();
    if (ok === true) { matchMode = 'solo'; queueOnline('solo', undefined, { verified: true }); }
  }

  function showQueue(mode, code) {
    startCamp({ queue: true });
    $('walletGuide').classList.add('docked'); // the wallet guide moves beside the camp
    setQueueStage(0);
    const verifiedSolo = mode === 'solo' && matchMode === 'verifiedSolo';
    $('queueMode').textContent = verifiedSolo ? 'VERIFIED MATCH · SEPOLIA' : { quick: 'QUICK PLAY', private: 'PLAY WITH FRIENDS', prize: 'PRIZE MATCH · VERIFIED', solo: 'SOLO' }[mode] || 'MATCH';
    $('queueTitle').textContent = mode === 'private' ? 'Waiting for the host to start' : 'In queue · waiting for wizards…';
    $('queueNote').textContent = mode === 'prize' ? 'Needs at least two wallet-verified wizards. You wait in this camp until every deposit is confirmed on Sepolia. NPCs fill empty seats but never pay or win prizes.'
      : verifiedSolo ? 'You wait in this camp until your join is confirmed on Sepolia. Confirm it once in your wallet: after that there are no more pop-ups, even mid-fight.'
      : mode === 'solo' ? 'Your realm opens when the timer ends. NPC wizards are your rivals.'
      : 'Waiting for other players to join. If nobody comes, NPC wizards fill the empty seats.';
    $('inviteBox').hidden = mode !== 'private';
    $('hostStart').hidden = true;
    renderSlots([], null);
    syncQueueJoin();
  }
  /** Queue seats: people first, then any NPC rival that has actually joined; every other seat is still
   *  searching (someone may still join, so it never says NPC before one arrives). */
  function renderSlots(humans, deadline, npcs = [], fresh = -1) {
    const el = $('slots'); el.innerHTML = '';
    for (let i = 0; i < A.SLOTS; i++) {
      const who = humans[i] || npcs[i - humans.length];
      const cell = document.createElement('div');
      cell.className = 'slot-cell' + (i === fresh ? ' joined' : '');
      const d = document.createElement('div');
      d.className = 'slot' + (who ? ' filled' : ' searching');
      if (who) {
        d.innerHTML = `<canvas width="128" height="128"></canvas><div>${escapeHtml(who.name)}${who.host ? '<div class="host">HOST</div>' : ''}</div>`;
        Art.portrait(d.querySelector('canvas'), who.hero, 0);
      } else d.innerHTML = '<i class="seek" aria-hidden="true"></i>';
      const cap = document.createElement('small');
      cap.textContent = who ? who.name : net.queuedMode === 'solo' ? 'Rival' : 'Searching';
      cell.append(d, cap);
      el.append(cell);
    }
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  let queueDeadline = 0, queueHumans = 1, queueJoined = false;
  function onServer(m) {
    emit('serverMessage', m);
    if (m.t === 'chain') {
      if (camp.on && camp.queue) { if (m.op === 'roster') setQueueStage(1); else if (m.op === 'funding' && (matchMode !== 'verifiedSolo' || m.status === 2)) setQueueStage(2); }
      if (PV) PV.handle(m); return;
    }
    if (m.t === 'auth' && authWaiter) authWaiter(!!m.ok);
    const waitingOnline = (!!net.queuedMode && net.queuedMode !== 'practice') || Date.now() < (net.resumeUntil || 0);
    if ((m.t === 'room' || m.t === 'start') && waitingOnline) { clearTimeout(net.requeueT); net.requeueT = 0; }
    switch (m.t) {
      case 'room':
        if (!waitingOnline) break; // the player cancelled: a late room update must not reopen the queue
        if (!net.queuedMode) { net.queuedMode = m.mode; net.code = m.code || null; } // resumed into a forming room after a reload
        if (scene !== 'queue' && scene !== 'play') showQueue(m.mode, m.code);
        renderSlots(m.humans, m.deadline);
        queueDeadline = m.deadline; queueHumans = m.humans.length; queueJoined = !!m.joined;
        if (m.code) {
          $('inviteCode').textContent = m.code;
          $('inviteBox').hidden = false;
          $('hostStart').hidden = !(m.mode === 'private' && amRoomHost(m));
        }
        if (m.joined) { $('queueTitle').textContent = matchMode === 'verifiedSolo' ? 'Joined on Sepolia! Your realm opens in a moment' : 'Deposits confirmed on Sepolia! The realm opens in a moment'; setQueueStage(9); }
        else if (m.state === 'funding') { $('queueTitle').textContent = matchMode === 'verifiedSolo' ? 'Waiting for your join on Sepolia…' : 'Confirming deposits on Sepolia…'; if (matchMode !== 'verifiedSolo') setQueueStage(2); }
        break;
      case 'start':
        if (!waitingOnline) break; // a start racing a Cancel
        if (!net.queuedMode) net.queuedMode = m.mode; // resumed into a running match: this page is online again
        net.resumeUntil = 0;
        slot = m.slot; engineMode = m.engineMode;
        if (!(m.mode === 'solo' && matchMode === 'verifiedSolo')) matchMode = m.mode === 'private' ? 'friends' : m.mode;
        if (scene !== 'play' || camp.on) { stopCamp(); resetMatchState(); enterPlay(); emit('matchStart', { mode: m.mode, engineMode, slot, room: m.room }); }
        if (PV) PV.matchStarted(slot);
        $('netInfo').textContent = '';
        break;
      case 'snap': pushSnap(m.s); break;
      case 'end': setTimeout(() => showResults(m.report), 1500); emit('matchEnd', m.report); if (PV) PV.matchEnded(); break;
      case 'cancelled': if (PV && PV.abandon) PV.abandon(); net.queuedMode = null; queueDeadline = 0; toast(m.reason || 'Match cancelled.', 5000); setScene('menu'); setStatus(m.reason || ''); break;
      case 'error':
        toast(m.error, 5000);
        // a refused queue (bad invite code, full servers...): back to the menu, whether the camp was already up
        // (queue camp) or not yet (a verified realm opens from the menu)
        // (never while a match is running here: "finish your current match first" must not abandon it)
        if (waitingOnline && !(scene === 'play' && !camp.on && view) && (queuedOnline() || scene === 'menu')) {
          if (PV && PV.abandon) PV.abandon();
          leaveNetwork(); setScene('menu'); setStatus('');
        }
        break;
      case 'pong': net.rtt = performance.now() - m.c; break;
      case 'left': break;
    }
  }
  function isHost(m) { return m.humans.length && m.humans[0].host && net.queuedMode === 'private' && !net.code; }
  /** Private rooms: Start belongs to whoever hosts now. The server names our own seat in `you`; older servers
   *  do not, so fall back to "I created this room". */
  function amRoomHost(m) {
    if (typeof m.you === 'number') {
      const me = m.humans.find((x) => x.slot === m.you) || m.humans[m.you];
      return !!(me && me.host);
    }
    const first = m.humans.find((x) => x.host);
    return !!(first && m.humans.indexOf(first) === 0 && isHost(m));
  }
  $('hostStart').onclick = () => send({ t: 'start' });
  $('queueCancel').onclick = () => { if (PV && PV.abandon) PV.abandon(); leaveNetwork(); setScene('menu'); setStatus(''); };
  $('copyInvite').onclick = () => {
    const url = location.origin + location.pathname + '?room=' + $('inviteCode').textContent;
    (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(() => toast('Invite link copied.'), () => toast(url, 6000));
  };
  setInterval(() => {
    // online queues only: the Practice queue keeps its own clock in updateCamp
    if (queuedOnline() && queueDeadline && net.queuedMode !== 'private') {
      const s = Math.max(0, Math.ceil((queueDeadline - Date.now()) / 1000));
      if (queueJoined) { if (s > 0) $('queueTitle').textContent = `Confirmed on Sepolia · the realm opens in ${fmtTime(s)}`; }
      else if (matchMode === 'verifiedSolo') { if (s > 0) $('queueTitle').textContent = `Warming up · ${fmtTime(s)}`; else if (!/Sepolia/.test($('queueTitle').textContent)) $('queueTitle').textContent = 'Waiting for your join on Sepolia…'; }
      else if (net.queuedMode !== 'prize') { $('queueTitle').textContent = s > 0 ? `In queue · ${fmtTime(s)} · ${queueHumans}/${A.SLOTS} players` : 'Opening the realm…'; if (s <= 0) setQueueStage(1); }
    }
    if (net.ws && net.ws.readyState === 1 && scene === 'play') send({ t: 'ping', c: performance.now() });
  }, 1000);


  // ============================================================ CAMP ==
  // The Alchemist's Camp: every match starts here, and it is the queue. The player is walked through every
  // action, one at a time, and each step waits until they actually do it (a marker and an arrow show where to
  // go). Skippable. Local only: it never touches the network or the chain, and nothing in it carries over.
  const QUEUE_SECONDS = 30; // same as the server's quick-play and solo queues
  const TRAINING_HOLD_MS = 0; // the realm opens when the queue ends, finished training or not (server: SOLO_TRAINING_HOLD_MS)
  const camp = { on: false, queue: false, practice: false, done: {}, step: 0, skipped: false, finished: false, moved: 0, last: null };
  const C_WALK = () => ({ x: World.CAMP.x - 120, y: World.CAMP.y - 95 });
  const key = (k, t) => (isTouch ? `<b class="tkey">${t}</b>` : `<kbd>${k}</kbd>`);
  // [id, title, instruction, target(view, me) -> {x,y} | null]
  const CAMP_STEPS = [
    ['enemies', 'Know your enemies', () => 'What waits in the Cursed Grove', null],
    ['move', 'Move', () => `Walk to the glowing circle with ${isTouch ? 'the left stick' : moveKeys()}`, () => C_WALK()],
    ['attack', 'Attack', () => (settings.auto ? 'Walk up to the training dummy and break it. Your wizard casts on its own' : `Go to the training dummy and break it: ${isTouch ? 'tap <b class="tkey">CAST</b>' : kbdOf('cast') + ' on it'}`), (s, me) => nearestOf(s.monsters.filter((m) => m.kind === 'dummy'), me)],
    ['ability', 'Signature ability', () => `Press ${isTouch ? '<b class="tkey">SKILL</b>' : kbdOf('ability')} to use ${A.HEROES[hero].ability.name}. It has a short cooldown`, null],
    ['dash', 'Dash', () => `Press ${key(bindLabel('dash'), 'DASH')} to dodge forward. Use it to get out of slams and bites`, null],
    ['ult', 'Ultimate', () => `Press ${key(bindLabel('ult'), 'ULT')} to unleash <em class="hl">${A.HEROES[hero].ult.name}</em>, your Ultimate. In a match it charges as you fight`, null],
    ['chest', 'Loot', () => 'Walk into the glowing chest. Essence is your score', () => { const c = World.CHESTS[World.CAMP.chest]; return { x: c.x, y: c.y }; }],
    ['herbs', 'Herbs', () => 'Pick up a glowing herb. Herbs are your only supply', (s, me) => nearestOf(s.pickups.filter((q) => q.kind === 'reagent'), me)],
    ['heal', 'Heal', () => `You are hurt. Healing is automatic below 35% health (3 herbs). To heal now, press ${key(bindLabel('heal'), 'H')}`, null],
    ['hex', 'Hex Flask', () => `The golem stands in for the elites and the Warden. Go to it, ${isTouch ? 'tap a <b class="tkey">flask colour</b>' : `press ${kbdOf('flask')} to throw a flask (it locks on). Change the element with ${kbdOf('next')} or the mouse wheel`} to find its secret weakness<em class="coach-note">Each flask costs 2 herbs. In a match you can throw 1 flask per elite and 3 at the Warden. Results: Resisted, Hit, Critical, or Ward shattered on the Warden. On a rival wizard a flask just splashes: Ember burns, Frost slows, Venom poisons, Arcane blinds.</em>`, (s) => s.monsters.find((m) => m.kind === 'eliteGolem')],
    ['escape', 'Escape', () => 'Walk into the portal and stand still for 3 seconds', () => World.PORTALS[World.CAMP.portal]],
    ['rules', 'How a match goes', () => 'Four minutes, six things to remember', null],
  ];
  const CAMP_CARDS = ['enemies', 'rules'];
  function nearestOf(list, me) { let b = null, bd = 1e9; for (const o of list) { const d = Math.hypot(o.x - me.x, o.y - me.y); if (d < bd) { bd = d; b = o; } } return b; }
  function campTarget(s, me) { const st = !camp.finished && CAMP_STEPS[camp.step]; return st && st[3] ? st[3](s, me) : null; }
  /** Every match starts in the camp. opts.queue: an online queue is running; opts.practice: a local practice
   *  match starts when training ends; neither: the free camp from the menu. */
  function startCamp(opts = {}) {
    if (!opts.queue) leaveNetwork();
    queueDeadline = 0; queueJoined = false; // an online queue sets its own deadline when the server's room message arrives
    const queueMode = matchMode;
    matchMode = opts.queue ? queueMode : 'camp'; engineMode = 'practice'; slot = 0;
    resetMatchState();
    Object.assign(camp, { on: true, queue: !!(opts.queue || opts.practice), practice: !!opts.practice, done: {}, step: 0, skipped: false, finished: false, moved: 0, last: null });
    camp.endsAt = Date.now() + QUEUE_SECONDS * 1000; // practice queue (online queues use the server's deadline)
    local = A.create([{ name: playerName(), hero, human: true }], { mode: 'practice', camp: true }); // NPC wizards train too
    runLocal();
    document.body.classList.add('in-camp');
    $('queue').classList.toggle('docked', camp.queue);
    enterPlay();
    renderCamp();
  }
  function stopCamp() {
    if (!camp.on) return;
    camp.on = false;
    $('walletGuide').classList.remove('docked');
    clearInterval(localTimer); local = null;
    document.body.classList.remove('in-camp');
    $('campPanel').hidden = true;
    $('queue').classList.remove('docked');
  }
  function markStep(id) {
    if (!camp.on || camp.finished || camp.done[id]) return;
    const cur = CAMP_STEPS[camp.step];
    if (!cur || cur[0] !== id) return; // steps are taught in order: only the current one counts
    camp.done[id] = true;
    Sound.play('ui');
    camp.step++;
    if (camp.step >= CAMP_STEPS.length) finishTraining(false);
    renderCamp();
  }
  function finishTraining(skipped) {
    if (camp.finished) return;
    camp.finished = true; camp.skipped = skipped;
    if (camp.queue && net.queuedMode === 'solo') send({ t: 'campDone' }); // the solo realm waits for this
    if (!skipped) store.set('trained', true); // the in-match beginner hints are not needed any more
    if (!skipped) callout('TRAINING DONE', camp.queue ? 'The realm opens when the queue timer ends' : 'You are ready for the realm', '#7dff9a', 'streak');
    // the realm still opens only when the queue timer ends
    renderCamp();
  }
  function campEvent(e, s) {
    switch (e.type) {
      case 'death': if (e.monster === 'dummy') { if (e.killer === slot) showBanner('DUMMY BROKEN!', 'It rebuilds in a moment'); markStep('attack'); } break;
      case 'dash': if (e.owner === slot) markStep('dash'); break;
      case 'ability': if (e.owner === slot) markStep('ability'); break;
      case 'ult': if (e.owner === slot) markStep('ult'); break;
      case 'chestOpen': if (e.slot === slot) markStep('chest'); break;
      case 'pickup': if (e.owner === slot && e.kind === 'reagent') markStep('herbs'); break;
      case 'heal': if (e.owner === slot && e.herbs) markStep('heal'); break;
      case 'hexThrow': if (e.slot === slot) markStep('hex'); break;
      case 'campExtract': if (e.slot === slot) { showBanner('ESCAPED!', 'In a real match, only essence you escape with counts'); markStep('escape'); } break;
    }
  }
  function updateCamp(s) {
    const me = s.players[slot];
    if (!me || me.x == null) return;
    if (CAMP_STEPS[camp.step] && CAMP_STEPS[camp.step][0] === 'move') { const t = C_WALK(); if (Math.hypot(me.x - t.x, me.y - t.y) < 55) markStep('move'); }
    if (camp.practice) {
      const left = Math.max(0, Math.ceil((camp.endsAt - Date.now()) / 1000));
      // rivals arrive one by one during the queue, the last a few seconds before the realm opens
      const done = 1 - (camp.endsAt - Date.now()) / (QUEUE_SECONDS * 1000);
      const shown = (camp.rivals || []).filter((_, i) => done >= 0.28 + i * 0.25).length;
      if (camp.rivals && shown !== camp.rivalsShown) {
        camp.rivalsShown = shown;
        renderSlots([{ name: playerName(), hero }], null, camp.rivals.slice(0, shown), shown);
        Sound.play('ui');
        if (shown === camp.rivals.length) setQueueStage(1);
      }
      // the realm waits for the training to be finished or skipped (at most 150 s after the queue)
      const hold = !camp.finished && Date.now() < camp.endsAt + TRAINING_HOLD_MS;
      setText('queueTitle', left > 0 ? `In queue · ${fmtTime(left)} · ${1 + (camp.rivalsShown || 0)}/${A.SLOTS}` : hold ? 'Rivals ready · finish training or skip' : 'Opening the realm…');
      if (left <= 0 && !hold) { const seed = camp.matchSeed; stopCamp(); startPractice(seed); }
    }
  }
  /** In-world guide: a pulsing ring on the place to go and an arrow from the wizard towards it. */
  function drawCampGuide(c, s, me) {
    const t = campTarget(s, me); if (!t) return;
    const now = performance.now(), pulse = 1 + Math.sin(now / 180) * 0.08;
    c.save();
    c.strokeStyle = '#ffe27a'; c.lineWidth = 4; c.shadowColor = '#ffd04a'; c.shadowBlur = 18;
    c.beginPath(); c.ellipse(t.x, t.y, 46 * pulse, 30 * pulse, 0, 0, Math.PI * 2); c.stroke();
    c.lineWidth = 2; c.globalAlpha = 0.6; c.beginPath(); c.ellipse(t.x, t.y, 62 * pulse, 41 * pulse, 0, 0, Math.PI * 2); c.stroke();
    // bouncing chevron above the target
    c.globalAlpha = 1; c.fillStyle = '#ffe27a'; const by = t.y - 74 + Math.sin(now / 150) * 7;
    c.beginPath(); c.moveTo(t.x - 14, by - 12); c.lineTo(t.x + 14, by - 12); c.lineTo(t.x, by + 6); c.closePath(); c.fill();
    const d = Math.hypot(t.x - me.x, t.y - me.y);
    if (d > 110) { // arrow from the wizard
      const a = Math.atan2(t.y - me.y, t.x - me.x), r = 74 + Math.sin(now / 160) * 6;
      c.translate(me.x + Math.cos(a) * r, me.y - 18 + Math.sin(a) * r * 0.8); c.rotate(a);
      c.strokeStyle = 'rgba(40,20,0,0.9)'; c.lineWidth = 3; c.shadowBlur = 10;
      c.beginPath(); c.moveTo(24, 0); c.lineTo(-10, -15); c.lineTo(-3, 0); c.lineTo(-10, 15); c.closePath(); c.fill(); c.stroke();
    }
    c.restore();
  }
  function renderCamp() {
    const el = $('campPanel');
    el.hidden = false;
    const cur = CAMP_STEPS[camp.step];
    const dots = `<ol class="coach-dots">${CAMP_STEPS.map(([k, label], i) =>
      `<li class="${camp.done[k] ? 'done' : i === camp.step && !camp.finished ? 'now' : ''}" title="${label}"></li>`).join('')}</ol>`;
    let body;
    if (!camp.finished && cur && cur[0] === 'enemies') {
      const foes = [
        ['slime', 'Slime', 'Slow and weak. Drops herbs.'], ['imp', 'Imp', 'Fast biter. Comes in packs.'],
        ['golem', 'Golem', 'Tough. More herbs and essence.'], ['eliteGolem', 'Elites · 1:00', 'Two giants with a <b>secret weakness</b>. Hex Flask them.'],
        ['boss', 'Hollow Warden · 1:50', 'The boss. Hidden ward, huge loot.'], ['hero:' + ((hero + 1) % 5), 'Rival wizards', 'Three of them. A kill takes <b>all</b> you carry.'],
      ];
      body = `<div class="coach-step"><small>Before you train</small><b>${cur[1]}</b></div>
        <div class="foes">${foes.map(([k, n, d]) => `<div class="foe">${k.startsWith('hero:') ? `<canvas width="96" height="96" data-hero="${k.slice(5)}"></canvas>` : spriteImg(k)}<b>${n}</b><small>${d}</small></div>`).join('')}</div>
        <div class="camp-go"><button class="primary" id="campFoes">Got it, start training</button></div>
        <div class="camp-links"><button class="link" id="campSkip">Skip training</button></div>`;
    } else if (!camp.finished && cur && cur[0] === 'rules') {
      const rules = [
        ['art:icon-chest', '0:00 · Explore', 'Loot chests and herbs. Rivals can hit you <b>from the first second</b>.'],
        ['hero:' + ((hero + 2) % 5), 'Rival wizards', 'Fall to one and they take <b>all</b> you carry. Beat one and it is yours.'],
        ['art:icon-flaskArcane', '1:00 · Hex time', 'Elites, then the Warden at 1:50. Flasks are limited, so pick your element well.'],
        ['art:fx-portalRing', '2:30 · Portals', 'Portals open. Stand still in one for 3 s to escape.'],
        ['art:fx-vortex', '3:15 · Curse ring', 'It closes in. Anyone outside a portal is <b>lost</b>.'],
        ['art:icon-thornTrap', 'Hazards', 'Red circles mean a rockfall is coming. Thorny grass stings and slows.'],
      ];
      body = `<div class="coach-step"><small>Step ${camp.step + 1} of ${CAMP_STEPS.length}</small><b>${cur[1]}</b><span>Only essence you <em class="hl">carry out through a portal</em> counts. Most essence wins.</span></div>
        <div class="foes">${rules.map(([k, n, d]) => `<div class="foe">${k.startsWith('hero:') ? `<canvas width="96" height="96" data-hero="${k.slice(5)}"></canvas>` : pfImg(k.slice(4))}<b>${n}</b><small>${d}</small></div>`).join('')}</div>
        <div class="camp-go"><button class="primary" id="campRules">Got it, I'm ready</button></div>`;
    } else if (!camp.finished && cur) {
      body = `<div class="coach-step"><small>Step ${camp.step + 1} of ${CAMP_STEPS.length}</small><b>${cur[1]}</b><span>${cur[2]()}</span></div>${dots}
        <div class="camp-links"><button class="link" id="campSkip">Skip training</button></div>`;
    } else {
      body = `<div class="coach-step"><small>${camp.skipped ? 'Training skipped' : 'Training complete'}</small>
        <b>${camp.queue ? 'Waiting for the queue' : 'Free practice'}</b>
        <span>${camp.queue ? 'The realm opens when the timer ends. Keep practising: the dummy, the golem, the chest, the cauldron and the portal are all here.' : 'The dummy, the golem, the chest, the cauldron and the portal are all here.'}</span></div>${dots}
        <div class="camp-links"><button class="link" id="campReset">Train again</button></div>`;
    }
    el.className = 'camp-panel coach panel' + (!camp.finished && cur && CAMP_CARDS.includes(cur[0]) ? ' wide' : '');
    el.innerHTML = `<div class="camp-head"><b>The Alchemist's Camp</b><small>No death · nothing here counts</small></div>${body}
      ${camp.queue ? '' : `<div class="camp-go"><button class="primary" id="campGo">Enter the realm</button><button class="ghost" id="campBack">Menu</button></div>`}`;
    if ($('campSkip')) $('campSkip').onclick = () => finishTraining(true);
    if ($('campFoes')) $('campFoes').onclick = () => markStep('enemies');
    if ($('campRules')) $('campRules').onclick = () => markStep('rules');
    el.querySelectorAll('canvas[data-hero]').forEach((cv) => Art.portrait(cv, +cv.dataset.hero, 0));
    if ($('campReset')) $('campReset').onclick = () => { Object.assign(camp, { done: {}, step: 0, finished: false, skipped: false }); renderCamp(); };
    if ($('campGo')) $('campGo').onclick = () => { stopCamp(); startPracticeQueue(); };
    if ($('campBack')) $('campBack').onclick = () => setScene('menu');
  }
  /** Practice also starts in the camp: a 20 s "queue" in which NPC wizards take every seat. */
  function startPracticeQueue() {
    startCamp({ practice: true }); // leaves any network queue first
    net.queuedMode = 'practice'; matchMode = 'practice';
    $('queueMode').textContent = 'PRACTICE';
    $('queueNote').textContent = 'Rivals join while you warm up. The realm opens when the timer ends.';
    $('inviteBox').hidden = true; $('hostStart').hidden = true;
    setQueueStage(0);
    camp.matchSeed = (Math.random() * 1e9) | 0;
    const preview = A.create([{ name: playerName(), hero, human: true }], { mode: 'practice', seed: camp.matchSeed });
    camp.rivals = preview.players.slice(1).map((p) => ({ name: p.name, hero: p.hero }));
    camp.rivalsShown = 0;
    renderSlots([{ name: playerName(), hero }], null);
    setScene('play');
  }
  /** Honest queue progress: each stage is shown only when the server or the chain actually reaches it. */
  function setQueueStage(i) {
    const stages = net.queuedMode === 'prize'
      ? ['Finding challengers…', 'Preparing the realm (signed roster)…', 'Confirming encrypted deposits on Sepolia…', 'Realm ready!']
      : matchMode === 'verifiedSolo' ? ['Signing your realm…', 'Join it in your wallet (one confirmation)', 'Joined on Sepolia. Realm ready!']
      : net.queuedMode === 'practice' ? ['Rivals joining…', 'Realm ready!']
      : ['Finding challengers…', 'Preparing the realm…', 'Realm ready!'];
    const cur = Math.min(i, stages.length - 1);
    const el = $('queueStages');
    const prev = +(el.dataset.stage || 0);
    if (i && cur < prev) return;
    el.dataset.stage = cur;
    el.innerHTML = stages.map((t, k) => `<li class="${k < cur ? 'done' : k === cur ? 'now' : ''}">${t}</li>`).join('');
  }

  // ======================================================== SNAPSHOTS ==
  function pushSnap(s) {
    const at = performance.now();
    snaps.push({ at, s });
    if (snaps.length > 5) snaps.shift();
    view = s;
    processEvents(s);
  }

  function lerpSnap(now) {
    if (!snaps.length) return null;
    const delay = local ? 40 : 95;
    const rt = now - delay;
    let a = null, b = null;
    for (let i = snaps.length - 1; i > 0; i--) {
      if (snaps[i - 1].at <= rt) { a = snaps[i - 1]; b = snaps[i]; break; }
    }
    const latest = snaps[snaps.length - 1].s;
    if (!a) return latest;
    const k = clamp((rt - a.at) / Math.max(1, b.at - a.at), 0, 1);
    const out = Object.assign({}, b.s);
    const mapA = new Map(a.s.players.map((p) => [p.id, p]));
    out.players = b.s.players.map((p) => {
      const pa = mapA.get(p.id);
      if (!pa || pa.x == null || p.x == null || Math.hypot(pa.x - p.x, pa.y - p.y) > 160) return p;
      return Object.assign({}, p, { x: pa.x + (p.x - pa.x) * k, y: pa.y + (p.y - pa.y) * k });
    });
    const mA = new Map(a.s.monsters.map((m) => [m.id, m]));
    out.monsters = b.s.monsters.map((m) => {
      const ma = mA.get(m.id);
      if (!ma || Math.hypot(ma.x - m.x, ma.y - m.y) > 200) return m;
      return Object.assign({}, m, { x: ma.x + (m.x - ma.x) * k, y: ma.y + (m.y - ma.y) * k });
    });
    // shots: extrapolate from latest snapshot for smoothness
    const dtS = (now - snaps[snaps.length - 1].at) / 1000;
    out.shots = latest.shots.map((s) => Object.assign({}, s, { x: s.x + s.vx * Math.min(dtS, 0.1), y: s.y + s.vy * Math.min(dtS, 0.1) }));
    out.flasks = latest.flasks; out.pickups = latest.pickups; out.telegraphs = latest.telegraphs; out.zones = latest.zones;
    return out;
  }

  // ============================================================ EVENTS ==
  const SOUND_FOR = { dash: 'dash', explode: 'explode', slam: 'slam', heal: 'heal', brew: 'brew', chestOpen: 'chest', extract: 'extract', thorn: 'thorn', break: 'break', hexThrow: 'hexThrow', hexLand: 'hexSeal', flaskSplash: 'hex1', ult: 'ult', death: 'death', bossSpawn: 'boss', eliteSpawn: 'boss', enrage: 'boss',
    roar: 'roar', summon: 'summon', shieldHit: 'shieldHit', dodge: 'dodge', impact: 'impact', extractStart: 'extractStart', eliteKill: 'eliteKill', bossKill: 'bossKill', campDummyBack: 'campDummyBack' };
  const SOUND_GAP = { slam: 90, impact: 70, roar: 400, summon: 300 };
  /** Is this event yours (played at full volume) or something happening elsewhere in the realm? */
  const isMine = (e) => e.owner === slot || e.slot === slot || e.src === slot || e.target === slot;
  function processEvents(s) {
    const me = s.players[slot];
    if (me && me.x != null) {
      Sound.listen(me.x, me.y);
      const now = performance.now(); // footsteps on the grass while your wizard walks
      if (me.alive && me.moving && !me.extracted && now - (processEvents.stepAt || 0) > 310) { processEvents.stepAt = now; Sound.play('step', { gap: 200 }); }
    }
    for (const e of s.events) {
      if (e.id <= lastEventId) continue;
      lastEventId = e.id;
      Art.onEvent(e, s, slot, settings);
      emit('event', e);
      if (camp.on) campEvent(e, s);
      if (SOUND_FOR[e.type]) Sound.play(SOUND_FOR[e.type], Object.assign({ gap: SOUND_GAP[e.type] || 50 }, isMine(e) || e.x == null ? {} : { x: e.x, y: e.y }));
      switch (e.type) {
        case 'cast':
          if (e.owner === slot) { Sound.play('cast_' + e.fx, { gap: 60 }); matchStats.casts++; }
          else Sound.play('cast_' + e.fx, { gap: 110, x: e.x, y: e.y, vol: 0.6 });
          break;
        case 'ability': Sound.play('ab_' + e.name, Object.assign({ gap: 80 }, e.owner === slot ? {} : { x: e.x, y: e.y })); break;
        case 'hit':
          if (e.target === slot && e.amount > 0) Sound.play('hurt', { gap: 120 });
          else if (e.src === slot) Sound.play('hit', { gap: 50 });
          break;
        case 'pickup':
          if (e.owner === slot) {
            Sound.play(e.kind === 'essence' ? 'essence' : 'pickup');
            if (e.kind === 'essence') tip('essence', 'essence', 'Essence is your score', 'It only counts if you <b>escape</b> with it. If a rival defeats you, they take it all.');
            else if (e.kind === 'reagent') tip('reagent', 'herbs', 'Herbs', `Your only supply. <b>3</b> heal you (automatic at low health), <b>2</b> throw a Hex Flask (${isTouch ? 'tap a flask' : kbdOf('flask')}).`);
          }
          break;
        case 'phase': onPhase(e.phase); break;
        case 'kill': {
          if (e.killer === slot) Sound.play('kill');
          const v = s.players[e.victim], k = e.killer >= 0 ? s.players[e.killer] : null;
          feed(`${k ? nameOf(k) : 'The realm'} defeated ${nameOf(v)}`, k && k.id === slot ? '#7dff9a' : v.id === slot ? '#ff6a6a' : null);
          // The announcer has exactly three calls: FIRST BLOOD (the match's first wizard kill, for everyone),
          // DOUBLE KILL (two of yours within 12 s) and UNSTOPPABLE (your third kill without dying, once).
          const first = !streak.firstBlood && k;
          if (first) announce('FIRST BLOOD', k.id === slot ? `${nameOf(v)}'s essence is yours now` : `${nameOf(k)} took ${nameOf(v)}'s essence`, '#ff4a4a', 'First blood');
          if (e.killer === slot) {
            matchStats.kills++; gainXp(18, 'Wizard defeated');
            const now = s.time;
            streak.kills = streak.kills.filter((tk) => now - tk < 12); streak.kills.push(now);
            streak.life++;
            if (!first) {
              if (streak.kills.length === 2) announce('DOUBLE KILL', `${nameOf(v)}'s essence is yours too`, '#ff8a3a', 'Double kill');
              else if (streak.life === 3 && !streak.unstoppable) { streak.unstoppable = true; announce('UNSTOPPABLE', 'Three wizards and all their essence', '#ff5ad1', 'Unstoppable'); }
              else callout('ESSENCE STOLEN', `${nameOf(v)}'s essence is now yours`, '#ffd76a');
            }
          }
          if (e.victim === slot) streak.life = 0;
          if (k) streak.firstBlood = true;
          if (e.victim === slot) {
            Sound.play('death');
            // if your death is the first blood, let that call finish first: the banner would cover it
            const show = () => { if (scene === 'play') { artBanner('defeated'); showBanner('', k ? `${nameOf(k)} took all your essence` : 'Your essence is scattered on the ground'); } };
            if (first) setTimeout(show, 1900); else show();
          }
          break;
        }
        case 'extract': {
          const p = s.players[e.slot];
          feed(`${nameOf(p)} escaped through a portal`, e.slot === slot ? '#bff6ff' : null);
          if (e.slot === slot) { artBanner('escaped'); callout('', 'You made it out with your essence', '#bff6ff', 'escape'); gainXp(35, 'Escaped'); }
          else Sound.play('portal', { gap: 500 });
          break;
        }
        case 'countdown': showCount(e.n); break;
        case 'chestOpen':
          if (e.slot === slot) { matchStats.chests++; gainXp(8, 'Chest'); tip('chest', 'chest', 'Chests', 'Each holds essence and herbs. Others can see you open one, so watch your back.'); }
          else if (me && me.x != null && Math.hypot(me.x - e.x, me.y - e.y) < 700) feed(`${nameOf(s.players[e.slot])} looted a chest`);
          break;
        case 'chestLoot':
          if (e.slot === slot) lootGained();
          if (e.rare) { Sound.play('rare'); feed('Rare relic found!', '#ffd76a'); callout('RARE RELIC!', `+${e.value} essence`, '#ffe28a', null); }
          break;
        case 'chestOpened': if (e.slot === slot) { lootGained(); feed('Sealed loot claimed. Its value is confidential', '#e2b8ff'); emit('chestOpened', e); } break;
        case 'hexRequest': if (e.slot === slot) { matchStats.flasks++; hexEl.set(e.actionId, thrownElement()); emit('hexRequest', e); } break;
        case 'hexDetail': if (e.slot === slot) matchStats.flasks += engineMode === 'verified' ? 0 : 1; break;
        case 'hexResult': {
          Sound.play('hex' + e.code);
          if (e.slot === slot) {
            if (e.code === 2) { matchStats.crits++; gainXp(12, 'Critical hex'); }
            if (e.code === 3) { matchStats.wards++; gainXp(25, 'Ward shattered'); }
            const now = s.time;
            streak.hexOk = streak.hexOk.filter((tk) => now - tk < 10);
            if (e.code >= 1) streak.hexOk.push(now);
            const n = streak.hexOk.length;
            if (e.code === 3) callout('SHATTERED!', 'The Warden\'s ward is broken. Full damage now', '#e2b8ff', 'streak');
            else if (e.code === 2) callout('CRITICAL!', 'You found its weakness', '#ffd76a');
            tip('hexResult', 'flaskArcane', 'Reading a hex', '<b>Resisted</b>: its resistance, weak damage. <b>Hit</b>: neutral. <b>Critical ×2</b>: you found its weakness. Only you know which element you threw.');
          }
          if (e.code === 3) feed(`${nameOf(s.players[e.slot])} shattered the Warden's ward!`, '#e2b8ff');
          break;
        }
        case 'hexUnresolved': if (e.slot === slot) feed('Hex fizzled: the secret result came too late', '#9aa4b8'); break;
        case 'hexNoTarget': Sound.play('deny'); toast('No target in range. Aim at an elite, the Warden or a rival wizard.', 2000); break;
        case 'hexLimit': Sound.play('deny'); toast('Already hexed: one flask per elite, three for the Warden.', 2200); break;
        case 'hexNoReagents': Sound.play('deny'); toast('A Hex Flask needs 2 herbs.', 1800); break;
        case 'eliteSpawn': feed(`${e.name} awakens!`, '#ffb070'); tip('elite', 'flaskVenom', 'Elites carry big loot', `Each hides a secret weakness. You get <b>one</b> Hex Flask per elite. ${isTouch ? 'Tap a flask colour to throw it.' : `Pick an element (${bindLabel('next')}) and throw it (${bindLabel('flask')}).`} A <b>CRITICAL</b> doubles your damage.`); break;
        case 'bossSpawn':
          if (me && me.alive && !me.extracted && !settings.reduced) cine = { x: e.x, y: e.y - 40, start: performance.now(), dur: 2800 };
          showTitleCard('THE HOLLOW WARDEN', 'Its ward hides a secret element');
          Sound.play('bossIntro');
          break;
        case 'eliteKill': if (e.slot === slot) { matchStats.elites++; gainXp(20, 'Elite slain'); callout('ELITE SLAIN!', 'Its hoard is yours', '#ffb070', 'streak'); } feed(`${e.slot >= 0 ? nameOf(s.players[e.slot]) : 'The realm'} felled an elite`, '#ffb070'); break;
        case 'bossKill': if (e.slot === slot) { matchStats.boss = true; gainXp(45, 'Wardenfall'); artBanner('slain'); callout('', 'You destroyed the Hollow Warden', '#7dfcd8', 'escape'); } feed(`${e.slot >= 0 ? nameOf(s.players[e.slot]) : 'Something'} destroyed the Hollow Warden!`, '#7dfcd8'); showBanner('THE WARDEN FALLS', e.slot >= 0 ? nameOf(s.players[e.slot]) + ' claims the relic' : ''); break;
        case 'enrage': feed('The Warden is enraged!', '#ff6a5a'); break;
        case 'extractStart': if (e.slot === slot) Sound.play('portal'); break;
        case 'extractCancel': if (e.slot === slot) toast('Escape interrupted!', 1400); break;
      }
    }
  }
  let titleT = 0;
  function showTitleCard(title, sub) {
    const el = $('titleCard');
    el.querySelector('b').textContent = title; el.querySelector('small').textContent = sub;
    el.hidden = false; el.classList.remove('go'); void el.offsetWidth; el.classList.add('go');
    clearTimeout(titleT); titleT = setTimeout(() => (el.hidden = true), 3200);
  }
  function nameOf(p) { return p ? (p.id === slot ? 'You' : p.name) : '?'; }
  function feed(text, color) {
    const el = document.createElement('div');
    el.className = 'feed-item'; el.textContent = text;
    if (color) el.style.borderLeftColor = color;
    const f = $('feed'); f.prepend(el);
    while (f.children.length > 6) f.lastChild.remove();
    setTimeout(() => el.remove(), 7000);
  }
  let bannerT = 0;
  function showBanner(text, sub) {
    $('bannerText').textContent = text; $('bannerSub').textContent = sub || '';
    const b = $('banner'); b.hidden = false; b.style.animation = 'none'; void b.offsetWidth; b.style.animation = '';
    clearTimeout(bannerT); bannerT = setTimeout(() => (b.hidden = true), 3200);
  }
  /** 3-2-1-GO before the realm opens (driven by the engine's countdown events). */
  function showCount(n) {
    const el = $('countdown');
    el.hidden = false;
    el.textContent = n > 0 ? String(n) : 'GO!';
    el.classList.toggle('go', n === 0);
    el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
    Sound.play(n > 0 ? 'count' : 'go');
    clearTimeout(showCount.t);
    if (n === 0) {
      showCount.t = setTimeout(() => (el.hidden = true), 900);
      showBanner('THE CURSED GROVE', 'Loot, hex, escape · rivals can strike from the start');
    }
  }
  // Big centre callouts for combos and streaks ("DOUBLE HEX!", "SHATTERED!", "DOUBLE KILL").
  const calloutQ = [];
  let calloutBusy = false;
  function callout(text, sub, color = '#ffd76a', sound = 'sting') {
    calloutQ.push({ text, sub, color, sound });
    if (calloutQ.length > 3) calloutQ.shift();
    if (!calloutBusy) nextCallout();
  }
  function nextCallout() {
    const c = calloutQ.shift();
    if (!c) { calloutBusy = false; return; }
    calloutBusy = true;
    const el = $('callout');
    el.querySelector('b').textContent = c.text; el.querySelector('small').textContent = c.sub || '';
    el.style.setProperty('--c', c.color);
    el.classList.toggle('sub-only', !c.text);
    el.classList.toggle('announce', !!c.big);
    el.hidden = false; el.classList.remove('go'); void el.offsetWidth; el.classList.add('go');
    if (c.sound) Sound.play(c.sound);
    if (c.say) Sound.say(c.say);
    setTimeout(() => { el.hidden = true; nextCallout(); }, c.big ? 1900 : 1250);
  }
  const streak = { kills: [], hexOk: [], firstBlood: false, life: 0, unstoppable: false };
  /** One of the three announcer calls: big text, the sting and a spoken voice. Jumps the callout queue. */
  function announce(text, sub, color, words) {
    calloutQ.unshift({ text, sub, color, sound: 'streak', big: true, say: words });
    if (calloutQ.length > 3) calloutQ.pop();
    if (!calloutBusy) nextCallout();
  }

  const PHASES = {
    explore: ['EXPLORE THE GROVE', 'Collect essence. Escape with the most to win'],
    elites: ['ELITES AWAKEN', 'Big loot · each hides a secret weakness'],
    boss: ['THE HOLLOW WARDEN RISES', 'Its ward hides a secret element'],
    extract: ['PORTALS OPEN', 'Stand in a portal for 3 seconds to escape with your essence'],
    panic: ['FINAL PANIC', 'The curse ring closes in. Get out or lose everything!'],
  };
  function onPhase(ph) {
    const p = PHASES[ph]; if (!p || camp.on) return;
    if (ph !== 'boss') showBanner(p[0], p[1]);
    Sound.play(ph === 'panic' ? 'sting' : 'phase');
    Sound.setIntensity({ explore: 0.1, elites: 0.35, boss: 0.6, extract: 0.75, panic: 1 }[ph] || 0);
    feed(p[0], '#f2c86b');
    if (ph === 'extract') tip('portal', 'blink', 'Time to escape', 'Walk into a glowing portal and stand still for 3 seconds. Escaping early is safe: your essence is banked.');
    if (ph === 'boss') tip('boss', 'flaskArcane', 'The Hollow Warden', 'Its <b>ward</b> halves your damage. Hex it with the right element to shatter the ward, or ignore it and keep looting.');
  }

  // ============================================================= INPUT ==
  function clearInput() {
    input.keys = {}; input.codes = {}; input.mouse = {}; input.down = false; input.rdown = false; input.acts = {};
    input.stick.dx = 0; input.stick.dy = 0; input.stick.id = null;
    const knob = document.querySelector('#stick i'); if (knob) knob.style.transform = '';
  }
  addEventListener('blur', clearInput);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clearInput(); });

  const typing = () => document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA');
  addEventListener('keydown', (e) => {
    if (typing()) return;
    if (rebinding) return; // the Controls tab is waiting for a key
    if (e.target && e.target.closest && e.target.closest('.modal:not([hidden]):not(#walletGuide)')) return; // Tab, Space and Enter belong to the open dialog
    const k = e.key.toLowerCase(), code = normCode(e.code || '');
    if (scene === 'play') {
      if (['Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(code) || Object.values(binds).includes(code)) e.preventDefault();
      const digit = /^(Digit|Numpad)([1-4])$/.exec(code);
      if (digit && !e.repeat) { selElement = Number(digit[2]) - 1; buildFlaskBar(); } // 1–4 throw that element
      if (code === binds.next && !e.repeat) cycleElement(1);
      if (code === 'KeyT' && !e.repeat && !Object.values(binds).includes('KeyT')) setXray(!xray);
    }
    input.keys[k] = true;
    if (code) input.codes[code] = true;
  });
  addEventListener('keyup', (e) => {
    input.keys[e.key.toLowerCase()] = false;
    if (e.code) input.codes[normCode(e.code)] = false;
  });
  canvas.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' || e.pointerType === 'pen') { input.mx = e.clientX; input.my = e.clientY; input.movedAt = performance.now(); } });
  // Mouse buttons come from e.buttons: pointerdown/pointerup fire only for the first button pressed and the last
  // released, a second button in between arrives as a pointermove. A press counts only over the world (canvas);
  // anywhere else an event can only release buttons, so a click in a menu or a dialog never casts.
  const BUTTON_BITS = [1, 4, 2, 8, 16]; // e.buttons bit for button 0 (left), 1 (middle), 2 (right), 3 (back), 4 (forward)
  function syncButtons(e) {
    if (e.pointerType === 'touch') return;
    const press = e.target === canvas;
    for (let i = 0; i < BUTTON_BITS.length; i++) {
      const on = !!(e.buttons & BUTTON_BITS[i]);
      input.mouse[i] = press ? on : !!input.mouse[i] && on;
    }
    input.down = !!input.mouse[0]; input.rdown = !!input.mouse[2];
  }
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    audioInit();
    input.mx = e.clientX; input.my = e.clientY;
    syncButtons(e);
    if (e.button === 1) e.preventDefault(); // no auto-scroll when the middle button is bound
  });
  addEventListener('pointermove', syncButtons);
  addEventListener('pointerup', syncButtons);
  // Back / Forward mouse buttons must not navigate away mid-match (or while binding them in Settings)
  const navButton = (e) => (e.button === 3 || e.button === 4) && (scene === 'play' || !$('modal-settings').hidden);
  addEventListener('mouseup', (e) => { if (navButton(e)) e.preventDefault(); });
  addEventListener('mousedown', (e) => { if (navButton(e) || (e.button === 1 && e.target === canvas && scene === 'play')) e.preventDefault(); });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('wheel', (e) => { if (scene !== 'play' || !e.deltaY) return; e.preventDefault(); cycleElement(e.deltaY > 0 ? 1 : -1); }, { passive: false });

  // touch joystick + buttons
  const stick = $('stick');
  stick.addEventListener('pointerdown', (e) => { input.stick.id = e.pointerId; stick.setPointerCapture(e.pointerId); moveStick(e); audioInit(); });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === input.stick.id) moveStick(e); });
  const endStick = (e) => { if (e.pointerId === input.stick.id) { input.stick.id = null; input.stick.dx = 0; input.stick.dy = 0; stick.querySelector('i').style.transform = ''; } };
  stick.addEventListener('pointerup', endStick); stick.addEventListener('pointercancel', endStick);
  function moveStick(e) {
    const r = stick.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2), dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
    const l = Math.hypot(dx, dy); if (l > 1) { dx /= l; dy /= l; }
    input.stick.dx = dx; input.stick.dy = dy;
    stick.querySelector('i').style.transform = `translate(${dx * 42}px, ${dy * 42}px)`;
  }
  document.querySelectorAll('.tbtns button[data-act]').forEach((b) => {
    const act = b.dataset.act;
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); input.acts[act] = true; b.classList.add('on'); audioInit(); });
    const up = () => { input.acts[act] = false; b.classList.remove('on'); };
    b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('pointerleave', up);
  });
  $('touchMenu').onclick = () => openModal('settings'); // touch has no Escape key

  function screenToWorld(sx, sy) { return { x: (sx * dpr - w / 2) / cam.z + cam.x, y: (sy * dpr - h / 2) / cam.z + cam.y }; }

  function myRendered() {
    if (!view) return null;
    const p = view.players[slot];
    if (!p || p.x == null) return null;
    if (pred && !local) return { x: pred.x, y: pred.y };
    return renderedMe || p;
  }
  let renderedMe = null;

  function nearestTarget(me, maxD, filter) {
    let best = null, bd = maxD;
    for (const p of view.players) {
      if (p.id === slot || !p.alive || p.extracted || p.concealed || p.x == null) continue;
      if (filter && !filter(p)) continue;
      const d = Math.hypot(p.x - me.x, p.y - me.y); if (d < bd) { bd = d; best = p; }
    }
    for (const m of view.monsters) {
      if (!m.alive) continue;
      if (filter && !filter(m)) continue;
      const d = Math.hypot(m.x - me.x, m.y - me.y); if (d < bd) { bd = d; best = m; }
    }
    return best;
  }
  const SPLASH_WORDS = ['BURN', 'SLOW', 'POISON', 'BLIND']; // what a flask does to a rival wizard, by element
  /** Your loot just grew: the essence counter pops, and in your first matches the first chest says why it
   *  matters (essence is your score, and only what you carry out through a portal counts). */
  function lootGained() {
    const el = $('essence');
    if (el && el.parentElement) { el.parentElement.classList.remove('loot-pop'); void el.parentElement.offsetWidth; el.parentElement.classList.add('loot-pop'); }
    if (!matchStats.lootExplained && profile.matches < 3) {
      matchStats.lootExplained = true;
      setTimeout(() => callout('ESSENCE = YOUR SCORE', 'Defeat a wizard to take theirs. Escape richest to win', '#ffe28a', null), 900);
    }
  }
  function hexTargetAt(me, ax, ay) {
    let best = null, bd = 1e9;
    // elites and the Warden (secret weakness), and rival wizards (a plain splash), like the engine's pickHexTarget
    const cands = view.monsters.filter((m) => m.alive && m.chainId != null)
      .concat(view.players.filter((p) => p.id !== slot && p.alive && !p.extracted && !p.concealed && p.x != null));
    for (const t of cands) {
      if (Math.hypot(t.x - me.x, t.y - me.y) > 430) continue;
      const d = Math.hypot(t.x - ax, t.y - ay);
      if (d < 120 + (t.r || 16) && d < bd) { bd = d; best = t; }
    }
    return best;
  }

  function buildInput() {
    const k = input.keys;
    const c = input.codes;
    let dx = (held('right') || c.ArrowRight ? 1 : 0) - (held('left') || c.ArrowLeft ? 1 : 0) + input.stick.dx;
    let dy = (held('down') || c.ArrowDown ? 1 : 0) - (held('up') || c.ArrowUp ? 1 : 0) + input.stick.dy;
    const me = myRendered();
    const out = { dx: clamp(dx, -1, 1), dy: clamp(dy, -1, 1), element: selElement };
    if (dx || dy || input.down || input.rdown) camp.activeAt = performance.now();
    if (!me || !view) return out;
    const a = input.acts;
    if ((isTouch && !input.mx) || autoAim()) {
      const t = autoAim() ? autoTarget(me) || nearestTarget(me, 520, (e) => e.hero == null) : nearestTarget(me, 520);
      const flaskT = autoFlaskTarget(me);
      const aimT = flaskHeld() ? flaskT : t;
      if (aimT) { out.aim = Math.atan2(aimT.y - 14 - me.y, aimT.x - me.x); out.ax = aimT.x; out.ay = aimT.y; }
      else { const fa = Math.hypot(dx, dy) > 0.1 ? Math.atan2(dy, dx) : (view.players[slot].face || 0); out.aim = fa; out.ax = me.x + Math.cos(fa) * 200; out.ay = me.y + Math.sin(fa) * 200; }
    } else {
      const wpt = screenToWorld(input.mx, input.my);
      out.aim = Math.atan2(wpt.y - (me.y - 14), wpt.x - me.x);
      out.ax = clamp(wpt.x, 0, World.W); out.ay = clamp(wpt.y, 0, World.H);
      // a Hex Flask only hits elites and the Warden, so it locks on to the nearest one in range
      const ft = flaskHeld() && autoFlaskTarget(me);
      if (ft) { out.aim = Math.atan2(ft.y - 14 - me.y, ft.x - me.x); out.ax = ft.x; out.ay = ft.y; }
    }
    out.fire = !!(held('cast') || a.fire);
    out.ability = !!(held('ability') || a.ability);
    out.dash = !!(held('dash') || a.dash);
    out.ult = !!(held('ult') || a.ult);
    out.flask = flaskHeld();
    out.heal = !!(held('heal') || a.heal);
    if (settings.auto) autoAssist(me, out, a); // after the manual keys, so its interact/heal choices stand
    // healing is automatic for everyone: below 35 % health with 3 herbs (the heal key heals sooner)
    const mineNow = view.players[slot];
    if (!out.heal && mineNow && mineNow.alive && !mineNow.extracted && mineNow.reagents >= A.HEAL_COST && mineNow.hp != null && mineNow.hp < mineNow.maxHp * 0.35) out.heal = true;
    return out;
  }

  /** A Hex Flask is thrown while its key (the selected element) or 1–4 is held, or an element chip is pressed. */
  function flaskHeld() { const c = input.codes; return !!(held('flask') || c.Digit1 || c.Digit2 || c.Digit3 || c.Digit4 || c.Numpad1 || c.Numpad2 || c.Numpad3 || c.Numpad4 || input.acts.flask); }
  /** The "next element" key and the mouse wheel step through the four elements; the flask bar shows the pick. */
  function cycleElement(step) {
    selElement = (selElement + step + A.ELEMENTS.length) % A.ELEMENTS.length;
    buildFlaskBar(); Sound.play('ui');
  }
  /** Simple controls without a mouse button held: no pointer needed: spells, abilities and flasks lock on. */
  function autoAim() { return !!settings.auto && !isTouch && !input.down && !input.rdown; }
  /** After the truce, simple controls duel a rival that hit you, or one that comes within 340 px. */
  function rivalInReach(me, mine, e, truce) { return !truce && !camp.on && (e.id === mine.attacker || Math.hypot(e.x - me.x, e.y - me.y) < 340); }
  function autoTarget(me) {
    const mine = view.players[slot]; if (!mine) return null;
    const truce = view.time != null && view.cfg && view.time < (view.cfg.truce || 0);
    return nearestTarget(me, 520, (e) => (e.hero == null || rivalInReach(me, mine, e, truce)) && !World.segmentBlocked(me.x, me.y - 10, e.x, e.y - 10));
  }
  /** In the camp, simple controls only shoot the training dummy, and only while you are active or on the
   *  Attack step: an idle wizard no longer stands there firing at a target forever. */
  function campAutoFire() { return !camp.on || (CAMP_STEPS[camp.step] && CAMP_STEPS[camp.step][0] === 'attack') || performance.now() - (camp.activeAt || 0) < 2500; }
  function campShootable(e) { return !camp.on || e.kind === 'dummy'; }
  // a guarded monster first (that is what flasks are mainly for), otherwise the nearest rival wizard
  function autoFlaskTarget(me) { return nearestTarget(me, 420, (e) => e.hero == null && (e.chainId != null || e.kind === 'eliteGolem')) || nearestTarget(me, 420, (e) => e.hero != null); }

  // Simple controls (Settings, on by default): the wizard casts its primary spell at the nearest enemy in
  // range with line of sight and heals (3 herbs) at low health. Chests and portals are contextual for everyone. Holding the mouse button still aims manually. Only the client's input changes: the server
  // applies the same rules to these inputs as to manual ones.
  function autoAssist(me, out, a) {
    const mine = view.players[slot];
    if (!mine || !mine.alive || mine.extracted) return;
    const hh = A.HEROES[mine.hero];
    const range = hh.primary.speed * hh.primary.life * 0.95;
    const truce = view.time != null && view.cfg && view.time < (view.cfg.truce || 0);
    if (!out.fire && campAutoFire()) {
      // simple controls fight monsters, and a rival wizard that attacked you or walks up close
      const t = nearestTarget(me, range, (e) => (e.hero == null || rivalInReach(me, mine, e, truce)) && campShootable(e) && !World.segmentBlocked(me.x, me.y - 10, e.x, e.y - 10));
      if (t) {
        out.fire = true;
        out.aim = Math.atan2(t.y - 14 - me.y, t.x - me.x);
        if (!flaskHeld()) { out.ax = t.x; out.ay = t.y; }
      }
    }
    if (!out.heal && mine.reagents >= A.HEAL_COST && mine.hp != null && mine.hp < mine.maxHp * 0.35) out.heal = true;
  }

  let lastInputSent = 0;
  const flaskThrows = []; // [{el, t}] recent inputs that carried a flask throw (network matches)
  /** The element of the latest flask input sent (older ones are dropped), or the current pick. */
  function thrownElement() {
    const last = flaskThrows.pop();
    flaskThrows.length = 0;
    return last && performance.now() - last.t < 5000 && last.el != null ? last.el : selElement;
  }
  function sendInput(now) {
    if (local || !net.ws || scene !== 'play') return;
    if (now - lastInputSent < 33) return;
    lastInputSent = now;
    const i = buildInput();
    // the element at the moment the flask input left this browser: its hexRequest comes back a round trip later,
    // when the player may already have switched to another element
    if (i.flask) { flaskThrows.push({ el: i.element, t: now }); if (flaskThrows.length > 8) flaskThrows.shift(); }
    // Verified matches: the Hex Flask element never leaves this browser except encrypted, on Sepolia
    // (verified.js encrypts it per throw). The server only learns that a flask was thrown.
    // ...except for a splash at a rival wizard: no secret there, so the element goes along and `fw` tells the
    // server to pick among wizards only (it then never sees an element for a monster).
    if (engineMode === 'verified') {
      const me = myRendered(), t = i.flask && me && i.ax != null ? hexTargetAt(me, i.ax, i.ay) : null;
      if (t && t.hero != null) i.fw = true; else delete i.element;
    }
    send({ t: 'input', i });
  }

  // own-movement prediction (network only)
  function predict(dt) {
    if (local || !view) { pred = null; return; }
    const p = view.players[slot];
    if (!p || !p.alive || p.extracted || p.x == null) { pred = null; return; }
    if (!pred) pred = { x: p.x, y: p.y };
    const inp = buildInput();
    const st = p.st || {};
    if (!st.root && !(p.dashT > 0)) {
      let sp = A.HEROES[p.hero].speed * (st.slow ? 0.6 : 1) * (World.inBog(pred.x, pred.y) ? 0.68 : 1);
      if (p.extracting > 0 && Math.hypot(inp.dx, inp.dy) < 0.15) sp = 0;
      World.moveEntity(pred, inp.dx * sp * dt, inp.dy * sp * dt, 16);
    }
    const err = Math.hypot(p.x - pred.x, p.y - pred.y);
    if (err > 110 || p.dashT > 0) { pred.x = p.x; pred.y = p.y; }
    else { const k = 1 - Math.exp(-dt * 6); pred.x += (p.x - pred.x) * k; pred.y += (p.y - pred.y) * k; }
  }

  // ================================================================ HUD ==
  const hudCache = new Map();
  function setText(id, v) { if (hudCache.get(id) !== v) { hudCache.set(id, v); $(id).textContent = v; } }
  function setHTML(id, v) { if (hudCache.get('h_' + id) !== v) { hudCache.set('h_' + id, v); $(id).innerHTML = v; } }

  const GLYPHS = {
    primary: '<svg class="glyph" viewBox="0 0 32 32"><circle cx="16" cy="16" r="7" fill="currentColor"/><path d="M4 16h5M23 16h5M16 4v5M16 23v5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/></svg>',
    ability: '<svg class="glyph" viewBox="0 0 32 32"><path d="M16 3l4 9 9 1-7 6 2 9-8-5-8 5 2-9-7-6 9-1z" fill="currentColor"/></svg>',
    dash: '<svg class="glyph" viewBox="0 0 32 32"><path d="M4 22c6 0 8-12 14-12h8M20 6l6 4-6 4" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    ult: '<svg class="glyph" viewBox="0 0 32 32"><path d="M16 2l3 10h10l-8 6 3 10-8-6-8 6 3-10-8-6h10z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><circle cx="16" cy="16" r="3" fill="currentColor"/></svg>',
    heal: '<svg class="glyph" viewBox="0 0 32 32"><path d="M12 4h8v5l5 7v10a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3V16l5-7z" fill="currentColor" opacity=".85"/><path d="M16 15v9M11.5 19.5h9" stroke="#2a0a14" stroke-width="2.6" stroke-linecap="round"/></svg>',
    interact: '<svg class="glyph" viewBox="0 0 32 32"><path d="M6 13h20v13H6z M6 13l3-6h14l3 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><rect x="14" y="16" width="4" height="5" fill="currentColor"/></svg>',
    flask: '<svg class="glyph" viewBox="0 0 32 32"><path d="M12 3h8M13 3v8l-7 12a4 4 0 0 0 3.5 6h13a4 4 0 0 0 3.5-6l-7-12V3" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><path d="M9 21h14l2 4H7z" fill="currentColor"/></svg>',
  };
  // Painted icons (web/assets/art); the SVG glyphs above remain the fallback.
  const HERO_ICONS = {
    ember: ['fireball', 'flameBurst', 'meteor'], frost: ['iceShard', 'frostNova', 'blizzard'],
    bramble: ['venomSeed', 'thornTrap', 'overgrowth'], vesper: ['arcaneBolt', 'blink', 'voidRift'],
    sol: ['lightLance', 'radiantShield', 'sunburst'],
  };
  const FLASK_ICONS = ['flaskEmber', 'flaskFrost', 'flaskVenom', 'flaskArcane'];
  function iconSrc(k) {
    const m = window.ART_MANIFEST && window.ART_MANIFEST['icon-' + k];
    return m ? m.src || 'assets/art/' + m.file : null;
  }
  function artSrc(k) {
    const m = window.ART_MANIFEST && window.ART_MANIFEST[k];
    return m ? m.src || 'assets/art/' + m.file : '';
  }
  /** Painted banner pop over the HUD (escaped / defeated / Warden slain / victory). */
  function artBanner(key) {
    const src = artSrc('ban-' + key), el = $('artBanner');
    if (!src || !el) return;
    el.src = src; el.hidden = false; el.classList.remove('go'); void el.offsetWidth; el.classList.add('go');
    clearTimeout(artBanner.t); artBanner.t = setTimeout(() => { el.hidden = true; }, 2700);
  }
  function iconImg(k, cls = 'glyph art') { const src = iconSrc(k); return src ? `<img class="${cls}" src="${src}" alt="" draggable="false">` : null; }
  function buildSkillBar() {
    const hh = A.HEROES[hero];
    const hi = HERO_ICONS[hh.key] || [];
    const art = { primary: hi[0], ability: hi[1], ult: hi[2], dash: 'dash', heal: 'potion' };
    const skills = [
      ['primary', isTouch ? 'CAST' : bindLabel('cast'), hh.primary.name], ['ability', isTouch ? 'SKILL' : bindLabel('ability'), hh.ability.name], ['dash', isTouch ? 'DASH' : bindLabel('dash'), 'Dash'],
      ['ult', isTouch ? 'ULT' : bindLabel('ult'), hh.ult.name], ['heal', 'AUTO', 'Heal · 3 herbs'],
    ];
    const autoIds = settings.auto ? { primary: 1, heal: 1 } : {};
    $('skills').innerHTML = skills.map(([id, key, name]) => `<div class="skill ${id === 'ult' ? 'ult' : ''} ${autoIds[id] ? 'auto' : ''}" id="sk_${id}"><kbd>${autoIds[id] ? 'AUTO' : key}</kbd>${id === 'ult' ? '<i class="charge"></i>' : ''}${iconImg(art[id]) || GLYPHS[id]}<small>${name}</small><i class="cd"></i><span class="cdt"></span></div>`).join('');
    for (const el of $('skills').querySelectorAll('.glyph')) el.style.color = hh.color;
    document.querySelectorAll('.tbtns button[data-act]').forEach((b) => { b.hidden = settings.auto && ['fire', 'heal'].includes(b.dataset.act); });
    document.querySelector('.tbtns').classList.toggle('manual', !settings.auto); // CAST makes the block taller (style.css)
  }
  function buildFlaskBar() {
    const me = view && view.players[slot];
    $('elements').innerHTML = A.ELEMENTS.map((e, i) => `<div class="el ${i === selElement ? 'sel' : ''}" style="--e:${A.ELEMENT_COLORS[i]}"><kbd>${i + 1}</kbd>${i === selElement ? `<b class="el-f">${bindLabel('flask')}</b>` : ''}${iconImg(FLASK_ICONS[i], 'flask-art') || ''}<span>${e.toUpperCase()}</span></div>`).join('');
    // each chip is a throw button: press = throw that element (no separate select step)
    document.querySelectorAll('#elements .el').forEach((el, i) => {
      el.onpointerdown = (e) => { e.preventDefault(); selElement = i; input.acts.flask = true; el.classList.add('sel'); audioInit(); };
      el.onpointerup = el.onpointerleave = el.onpointercancel = () => { input.acts.flask = false; };
    });
    buildTouchFlasks();
  }
  /** Phones hide the flask bar, so the touch controls carry a row of four flask buttons: press = throw that element.
   *  Built once (a finger may be on one while the HUD refreshes); later calls only move the highlight. */
  function buildTouchFlasks() {
    const row = $('tflasks'); if (!row) return;
    if (row.children.length !== A.ELEMENTS.length) {
      row.innerHTML = A.ELEMENTS.map((e, i) => `<button type="button" style="--e:${A.ELEMENT_COLORS[i]}" aria-label="${e} Hex Flask">${iconImg(FLASK_ICONS[i], 'flask-art') || ''}</button>`).join('');
      [...row.children].forEach((b, i) => {
        b.addEventListener('pointerdown', (e) => { e.preventDefault(); selElement = i; input.acts.flask = true; b.classList.add('on'); markTouchFlask(); audioInit(); });
        const up = () => { input.acts.flask = false; b.classList.remove('on'); };
        b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('pointerleave', up);
      });
    }
    markTouchFlask();
  }
  function markTouchFlask() { [...$('tflasks').children].forEach((b, i) => b.classList.toggle('sel', i === selElement)); }
  /** Per-frame HUD writes go to the DOM only when the value changes (the skill bar can be rebuilt, so the last
   *  value lives on the element itself). */
  function setProp(el, name, v) { if (el && el['_' + name] !== v) { el['_' + name] = v; el.style.setProperty(name, v); } }
  function setElText(el, v) { if (el && el._txt !== v) { el._txt = v; el.textContent = v; } }
  function setCd(id, remain, total, ready) {
    const el = $('sk_' + id); if (!el) return;
    const k = total > 0 ? clamp(remain / total, 0, 1) : 0;
    setProp(el.querySelector('.cd'), '--k', k.toFixed(3));
    setElText(el.querySelector('.cdt'), String(remain > 0.05 && total > 0 ? (remain >= 1 ? Math.ceil(remain) : remain.toFixed(1)) : ''));
    el.classList.toggle('ready', !!ready);
  }
  function fmtTime(s) { s = Math.max(0, Math.ceil(s)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }

  let hudTick = 0;
  function updateHUD(s) {
    const me = s.players[slot];
    if (!me) return;
    const hh = A.HEROES[me.hero];
    // vitals
    if (me.hp != null) {
      $('hpFill').style.width = (100 * me.hp / me.maxHp).toFixed(1) + '%';
      $('shieldFill').style.width = (100 * Math.min(1, (me.shield || 0) / me.maxHp)).toFixed(1) + '%';
      setText('hpText', `${me.hp} / ${me.maxHp}`);
      $('hpFill').parentElement.classList.toggle('low', me.hp < me.maxHp * 0.3);
      matchStats.minHp = Math.min(matchStats.minHp, me.hp / me.maxHp);
    }
    setText('reagents', String(me.reagents ?? 0));
    setText('essence', String(me.essence ?? 0));
    $('sealedWrap').hidden = !(me.sealedChests > 0);
    setText('sealed', String(me.sealedChests || 0));
    // timer & phase
    const left = s.duration - s.time;
    setText('timer', fmtTime(left));
    setText('phaseName', s.cfg && s.time < s.cfg.truce ? `TRUCE · ${Math.ceil(s.cfg.truce - s.time)}s` : (PHASES[s.phase] || ['REALM CLOSED'])[0]);
    $('phaseFill').style.width = (100 * s.time / s.duration).toFixed(2) + '%';
    $('timer').parentElement.classList.toggle('panic', s.phase === 'panic');
    // cooldowns
    if (me.cd) {
      setCd('primary', me.cd.primary, hh.primary.cd, me.cd.primary <= 0);
      setCd('ability', me.cd.ability, hh.ability.cd, me.cd.ability <= 0);
      setCd('dash', me.cd.dash, 3, me.cd.dash <= 0);
      const cool = me.cd.flask > 0 || me.reagents < A.FLASK_COST;
      $('elements').classList.toggle('cool', cool); $('tflasks').classList.toggle('cool', cool);
      setCd('heal', me.cd.heal, 1, me.reagents >= A.HEAL_COST);
      const ult = $('sk_ult'); if (ult) { setProp(ult.querySelector('.charge'), '--c', (me.ult / 100).toFixed(3)); ult.classList.toggle('ready', me.ult >= 100); setElText(ult.querySelector('.cdt'), me.ult >= 100 ? '' : Math.floor(me.ult) + '%'); }
    }
    // heartbeat under 30% HP
    if (me.alive && !me.extracted && me.hp != null && me.hp < me.maxHp * 0.3) Sound.play('heartbeat', { gap: 870 });
    if (++hudTick % 6 !== 0) return;
    updateObjective(s, me);
    // rivals
    const rows = s.players.map((p) => {
      let st = p.human ? 'LIVE' : p.tier ? p.tier.toUpperCase() : 'NPC', cls = '';
      if (!p.alive) { st = 'FALLEN'; cls = 'dead'; }
      else if (p.extracted) { st = 'ESCAPED'; cls = 'out'; }
      else if (p.conn === 'reconnecting') st = '<span class="st warn">RECONNECTING</span>';
      else if (p.conn === 'abandoned') st = '<span class="st warn">LEFT</span>';
      else if (p.control === 'bot') st = '<span class="st warn">AUTO-GUARD</span>';
      else if (p.conn === 'afk') st = '<span class="st warn">AFK</span>';
      else if (p.concealed) st = 'HIDDEN';
      return `<div class="rival ${p.id === slot ? 'me' : ''} ${cls}"><i class="dot" style="background:${A.HEROES[p.hero].color}"></i><span class="n">${escapeHtml(p.name)}${p.id === slot ? ' (you)' : ''}</span><span class="st">${st}</span></div>`;
    }).join('');
    setHTML('rivals', rows);
    if (!local) setText('netInfo', net.ws && net.ws.readyState === 1 ? `PING ${Math.round(net.rtt)} MS` : 'RECONNECTING…');
    else setText('netInfo', 'OFFLINE PRACTICE');
    // boss
    const boss = s.monsters.find((m) => m.kind === 'boss');
    $('bossBar').hidden = !(boss && boss.alive);
    if (boss && boss.alive) {
      $('bossFill').style.width = (100 * boss.hp / boss.maxHp).toFixed(1) + '%';
      $('bossFill').parentElement.classList.toggle('enraged', !!boss.enraged);
      const wl = $('bossWard'); wl.textContent = boss.wardBroken ? (boss.staggerT > 0 ? 'STAGGERED' : 'WARD SHATTERED') : 'WARD INTACT · ½ DAMAGE'; wl.classList.toggle('broken', !!boss.wardBroken);
    }
    // pending confidential actions
    const pend = s.flasks.filter((f) => f.mine && (f.pending || f.state === 'sealing'));
    $('pending').hidden = !pend.length;
    if (pend.length) { // under the portrait card, whatever its painted height on this screen
      const card = document.querySelector('.hud-tl');
      if (card) {
        const badge = $('modeBadge'), host = $('pending').offsetParent;
        const bottom = Math.max(card.getBoundingClientRect().bottom, badge && !badge.hidden ? badge.getBoundingClientRect().bottom : 0);
        $('pending').style.top = Math.round(bottom - (host ? host.getBoundingClientRect().top : 0) + 8) + 'px';
      }
    }
    if (pend.length) setText('pendingText', s.mode === 'verified' ? `Sealed hex resolving on Sepolia (${pend.length})…` : 'Sealing hex…');
    // zone name
    const z = me.x != null ? World.ZONES.reduce((b, zz) => (Math.hypot(zz.x - me.x, zz.y - me.y) < Math.hypot(b.x - me.x, b.y - me.y) ? zz : b), World.ZONES[0]) : null;
    setText('zoneName', z ? z.name : 'The Cursed Grove');
    if (hudTick % 30 === 0) buildFlaskBar();
    // spectate
    const out = !me.alive || me.extracted;
    $('spectate').hidden = !out || s.ended;
    if (out) setText('spectateText', me.extracted ? 'You escaped! Watching the realm…' : 'You fell. Spectating');
  }

  // Objective tracker: one clear goal per phase, with live progress.
  function updateObjective(s, me) {
    let goal = '', detail = '';
    const opened = s.chests.filter((c) => c.open).length;
    const mine = me.essence != null ? me.essence : null;
    if (!me.alive) { goal = 'Spectating'; detail = 'You lost the essence you carried'; }
    else if (me.extracted) { goal = 'Escaped'; detail = 'Waiting for the realm to close'; }
    else if (s.time < (s.cfg.truce || 0)) { goal = 'Truce: loot freely'; detail = `Wizards can't hurt each other for ${Math.ceil(s.cfg.truce - s.time)} s`; }
    else switch (s.phase) {
      case 'explore': goal = 'Loot chests · gather herbs'; detail = `${12 - opened} chests left${mine != null ? ` · carrying ${mine}` : ''} · elites in ${fmtTime(Math.max(0, s.cfg.elitesAt - s.time))}`; break;
      case 'elites': {
        const alive = s.monsters.filter((m) => m.chainId === 5 || m.chainId === 6).filter((m) => m.alive).length;
        goal = alive ? 'Hunt an elite and hex it first' : 'Elites down · keep looting'; detail = (alive ? `${alive} elite${alive > 1 ? 's' : ''} roaming` : `${12 - opened} chests left`) + ` · Warden in ${fmtTime(Math.max(0, s.cfg.bossAt - s.time))}`; break;
      }
      case 'boss': {
        const b = s.monsters.find((m) => m.kind === 'boss');
        goal = b && b.alive ? (b.wardBroken ? 'The ward is broken. Strike!' : 'Find the Warden\'s ward element') : 'Prepare to escape';
        detail = `Portals open in ${fmtTime(Math.max(0, s.cfg.portalsAt - s.time))}, then escape to score`; break;
      }
      case 'extract': {
        const P = World.PORTALS.reduce((a, b) => (Math.hypot(b.x - me.x, b.y - me.y) < Math.hypot(a.x - me.x, a.y - me.y) ? b : a));
        goal = 'Reach a portal · stand still for 3 s'; detail = `Nearest portal ${Math.round(Math.hypot(P.x - me.x, P.y - me.y) / 10)} m`; break;
      }
      case 'panic': goal = 'ESCAPE NOW'; detail = `The curse ring is closing · realm ends in ${fmtTime(Math.max(0, s.cfg.duration - s.time))}`; break;
    }
    setHTML('objective', `<small>OBJECTIVE</small><b>${goal}</b><span>${detail}</span>`);
    if (me.alive && !me.extracted && me.hp < me.maxHp * 0.45) tip('lowhp', 'potion', 'Low health', `You heal automatically below 35% while you have 3 herbs (${kbdOf('heal')} heals sooner). Dash (${kbdOf('dash')}) away, or rest by a cauldron.`);
    $('objective').classList.toggle('urgent', s.phase === 'panic' || s.phase === 'extract');
  }

  function updatePrompt(s, me) {
    let msg = '';
    if (me && me.alive && !me.extracted && me.x != null) {
      const open = s.phase === 'extract' || s.phase === 'panic' || s.camp;
      const portal = World.PORTALS.find((p) => Math.hypot(p.x - me.x, p.y - me.y) < 90);
      const chest = World.CHESTS.find((c) => s.chests[c.id] && !s.chests[c.id].open && Math.hypot(c.x - me.x, c.y - me.y) < 70);
      const cauldron = World.CAULDRONS.find((c) => Math.hypot(c.x - me.x, c.y - me.y) < 90);
      if (me.extracting > 0) msg = `Escaping… ${Math.round(me.extracting * 100)}%. Don't move`;
      else if (portal) msg = open ? 'Stand still in the portal to escape' : `Portal sealed · opens at ${fmtTime(s.cfg.portalsAt)}`;
      else if (chest) msg = 'Walk into the chest to open it';
      else if (cauldron) msg = me.hp < me.maxHp ? 'Resting by the cauldron heals you' : 'Cauldron · rest here to heal';
    }
    $('prompt').hidden = !msg;
    if (msg) setHTML('prompt', msg);
  }

  // ---------------------------------------------------------- tutorial --
  const HINTS = [
    { text: () => isTouch ? 'Drag the left stick to move.' : `Move with ${moveKeys()}.`, done: () => matchStats.moved > 260 },
    { text: () => settings.auto ? 'Walk near an enemy and your wizard casts on its own. Hold the mouse button to aim manually.' : isTouch ? 'Tap CAST. It auto-aims at the nearest enemy.' : `Aim with the mouse, hold ${kbdOf('cast')} to cast.`, done: () => matchStats.casts >= 4 },
    { text: () => isTouch ? 'Tap DASH to dodge. You\'re briefly invulnerable.' : `Press ${kbdOf('dash')} to dash through attacks.`, done: () => (view && view.players[slot].cd && view.players[slot].cd.dash > 0) },
    { text: () => 'Walk into a glowing chest to loot essence.', done: () => matchStats.chests >= 1, timeout: 50 },
    { text: () => isTouch ? 'Hex Flask: near an elite, tap a flask colour to throw that element. Watch the hidden result!' : `Hex Flask: near an elite, press ${kbdOf('flask')} to throw (it locks on). ${kbdOf('next')} or the wheel changes the element. Watch the hidden result!`, done: () => matchStats.flasks >= 1, timeout: 60 },
  ];
  let hintStep = 0, hintShownAt = 0, hintsTrained = false, hintExtractSeen = false;
  function updateHints(s) {
    const el = $('hint');
    const mine = s.players[slot];
    if (camp.on || !settings.hints || hintsTrained || (matchMode !== 'practice' && profile.matches >= 3) || s.ended || !mine || !mine.alive || mine.extracted) { el.hidden = true; return; }
    if (s.phase === 'extract' && !hintExtractSeen) {
      el.hidden = false; setHTML('hint', 'Portals are open! Stand still in one for 3 seconds to escape with your essence.');
      if (s.players[slot].extracted || s.time > s.cfg.portalsAt + 14) { hintExtractSeen = true; store.set('hintExtract', true); }
      return;
    }
    const hnt = HINTS[hintStep];
    if (!hnt) { el.hidden = true; return; }
    if (!hintShownAt) hintShownAt = s.time;
    el.hidden = false; setHTML('hint', hnt.text());
    if (hnt.done() || (hnt.timeout && s.time - hintShownAt > hnt.timeout)) { hintStep++; hintShownAt = 0; Sound.play('ui'); }
  }


  // ----------------------------------------------------------- briefing --
  // A one-screen "how to win" shown before the first matches (and on demand): three illustrated steps,
  // the secret-weakness trick, the match timeline and the controls that matter.
  const icoImg = (k, cls = '') => { const src = artSrc('icon-' + k); return src ? `<img class="${cls}" src="${src}" alt="" draggable="false">` : ''; };
  const spriteImg = (k, cls = '') => { const src = artSrc(k); return src ? `<img class="${cls}" src="${src}" alt="" draggable="false">` : ''; };
  /** The realm clock: four painted stages on a gold track (Explore -> Elites -> Warden -> Escape). */
  function timelineHTML() {
    const c = A.DEFAULT_CONFIG;
    const stages = [
      ['explore', 0, spriteImg('chest'), 'Explore', 'Loot chests, herbs & monsters'],
      ['elites', c.elitesAt, spriteImg('eliteGolem'), 'Elites', 'Two guarded monsters, big loot'],
      ['boss', c.bossAt, spriteImg('boss'), 'Warden', 'The guardian wakes, huge loot'],
      ['extract', c.portalsAt, spriteImg('portal'), 'Escape', `Portals open · realm ends at ${fmtTime(c.duration)}`],
    ];
    return `<div class="realm-clock" aria-label="Match timeline">${stages.map(([k, t, img, name, sub]) =>
      `<div class="rc-stage rc-${k}"><span class="rc-medal">${img}</span><span class="rc-time">${fmtTime(t)}</span><b>${name}</b><small>${sub}</small></div>`).join('')}</div>`;
  }
  /** Full "How to play" page: the idea, the loop, alchemy recipes, the clock, why it's secret. */
  function helpHTML() {
    const herbs = (n) => `<span class="rx-n">${spriteImg('herb')}<i>×${n}</i></span>`;
    return `
      <p class="help-idea">You are a wizard in a cursed forest with three rivals. <b>Grab as much essence as you can, then escape through a portal</b> before the realm collapses.
        Defeat a wizard and you take everything they carry, so the richest wizard who <b>escapes</b> wins.</p>
      ${briefHTML(false, true)}
      <h4 class="help-h">Herbs: your only supply</h4>
      <div class="recipes">
        <div class="recipe">
          <div class="rx-row">${herbs(3)}<span class="rx-op">=</span>${icoImg('potion', 'rx-big')}</div>
          <b>Heal</b>
          <p>Automatic below 35% health, or press ${kbdOf('heal')} to heal sooner: <b>+38 HP</b> on the spot. Out of herbs? <b>Rest beside a cauldron</b> to heal slowly, no button needed.</p>
        </div>
        <div class="recipe hex">
          <div class="rx-row">${herbs(2)}<span class="rx-op">=</span><span class="rx-flasks">${icoImg('flaskEmber')}${icoImg('flaskFrost')}${icoImg('flaskVenom')}${icoImg('flaskArcane')}</span></div>
          <b>Hex Flask</b>
          <p>Near an <b>elite or the Warden</b>, press ${kbdOf('flask')} to throw (it locks on); ${kbdOf('next')}, the mouse wheel or <kbd>1</kbd>–<kbd>4</kbd> pick the element. Each hides a <b>secret weakness</b>:
            guess it for a <b>CRITICAL ×2</b>. One flask per elite, three for the Warden.</p>
        </div>
      </div>
      <p class="muted small">Heal now, or keep your herbs to crack the Warden? That choice is yours. Chests open and portals work just by walking in.</p>
      <h4 class="help-h">Why the secrets are really secret</h4>
      <p class="help-zama">In <b>Verified</b> matches the monsters' weaknesses, the chest loot and every wizard's final score are encrypted on the
        Ethereum Sepolia testnet with <b>Zama FHE</b>. The contract computes on encrypted values: it tells you only <i>Resisted / Hit / Critical</i>,
        and it picks the winner without anyone (players, server or us) seeing the scores. In Practice the same rules run in your browser, and the badge says so.</p>`;
  }
  function briefHTML(compact, inHelp) {
    const steps = [
      ['1', 'Loot', icoImg('chest') + icoImg('essence'), 'Open chests and defeat monsters to collect <b>essence</b>, your score.'],
      ['2', 'Survive', icoImg('fireball') + icoImg('dash'), 'Three rival wizards want it too. Whoever defeats you <b>takes everything you carry</b>.'],
      ['3', 'Escape', icoImg('blink') + icoImg('essence'), `Portals open at <b>${fmtTime(A.DEFAULT_CONFIG.portalsAt)}</b>. Stand in one for 3 s. <b>Only escaped essence counts</b>: the richest escapee wins.`],
    ];
    const stepsHTML = `<ol class="brief-steps${compact ? ' compact' : ''}">${steps.map(([n, t, ic, d]) =>
      `<li><span class="bs-n">${n}</span><span class="bs-ic">${ic}</span><b>${t}</b><p>${d}</p></li>`).join('')}</ol>`;
    if (compact) return stepsHTML;
    if (inHelp) return stepsHTML + timelineHTML();
    const keys = isTouch ? '<p class="brief-keys">Left stick moves · <b>CAST</b> auto-aims · <b>DASH</b> dodges · tap a <b>flask colour</b> to throw a Hex Flask.</p>'
      : settings.auto
      ? `<p class="brief-keys"><b>Simple controls are on:</b> no aiming needed. Your wizard casts and heals by itself, and the ability (${kbdOf('ability')}), Ultimate (${kbdOf('ult')}) and Hex Flasks (${kbdOf('flask')}) lock on to the nearest target. You move (${moveKeys()}) and dash (${kbdOf('dash')}). Hold the mouse button to aim by hand. Change any key in Settings, Controls.</p>`
        : `<p class="brief-keys">${moveKeys()} move · ${kbdOf('cast')} cast · ${kbdOf('ability')} ability · ${kbdOf('dash')} dash · ${kbdOf('ult')} ultimate · ${kbdOf('flask')} Hex Flask · healing is automatic</p>`;
    return stepsHTML + `
      <div class="brief-trick"><span class="bt-ic">${icoImg('flaskEmber')}${icoImg('flaskFrost')}${icoImg('flaskVenom')}${icoImg('flaskArcane')}</span>
        <p><b>The secret trick.</b> The two elites and the Warden each hide a <b>secret weakness</b>. Throw a Hex Flask of the right element for a <b>CRITICAL ×2</b>. You only learn how well it worked, and nobody sees which element you picked.</p></div>
      ${timelineHTML()}${keys}`;
  }
  function renderBriefs() {
    $('helpBrief').innerHTML = helpHTML();
  }

  // ---------------------------------------------------------- first-time tips --
  // Short "why" explanations the first time something happens to the player. Each shows once per browser.
  const seenTips = store.get('tips', {});
  const tipQueue = [];
  let tipBusy = false;
  function tip(id, icon, title, html) {
    if (camp.on) return;
    if (!settings.hints || seenTips[id] || tipQueue.some((t) => t.id === id)) return;
    seenTips[id] = 1; store.set('tips', seenTips);
    tipQueue.push({ id, icon, title, html });
    if (!tipBusy) nextTip();
  }
  function nextTip() {
    const el = $('tip'), t = tipQueue.shift();
    if (!t) { tipBusy = false; el.hidden = true; return; }
    tipBusy = true;
    el.innerHTML = `<span class="tip-ic">${icoImg(t.icon)}</span><span class="tip-tx"><small>TIP</small><b>${t.title}</b><span>${t.html}</span></span>`;
    el.hidden = false; el.classList.remove('in'); void el.offsetWidth; el.classList.add('in');
    Sound.play('ui');
    setTimeout(nextTip, 7000);
  }
  function resetTips() { tipQueue.length = 0; tipBusy = false; const el = $('tip'); if (el) el.hidden = true; }

  // ============================================================ RESULTS ==
  function showResults(r) {
    if (scene === 'results') return;
    clearInterval(localTimer);
    const me = r.slots.find((x) => x.slot === r.you) || r.slots[0];
    const win = r.arenaWinner === me.slot;
    const loot = me.essence || 0;
    const res = { extracted: me.extracted, loot, crits: matchStats.crits, wards: matchStats.wards, chests: me.chests, elites: matchStats.elites, kills: me.kills, win, minHpPct: matchStats.minHp };
    // profile
    profile.matches++; if (me.extracted) profile.extractions++; if (win) profile.wins++;
    profile.kills += me.kills; profile.chests += me.chests; profile.crits += matchStats.crits; profile.wards += matchStats.wards;
    if (matchStats.boss) profile.bosses++; profile.elites += matchStats.elites;
    if (me.extracted) profile.bestLoot = Math.max(profile.bestLoot, loot);
    const hk = A.HEROES[me.hero].key;
    const hs = profile.heroes[hk] || (profile.heroes[hk] = { played: 0, extracted: 0, wins: 0, best: 0 });
    hs.played++; if (me.extracted) { hs.extracted++; hs.best = Math.max(hs.best, loot); } if (win) hs.wins++;
    // per-hero mastery XP (cosmetic progression)
    const xpParts = A.matchXp({ extracted: me.extracted, win, kills: me.kills, chests: me.chests, crits: matchStats.crits, wards: matchStats.wards, elites: matchStats.elites, boss: matchStats.boss });
    const xpGain = xpParts.reduce((a, x) => a + x[1], 0);
    const xpBefore = hs.xp || 0;
    hs.xp = xpBefore + xpGain;
    const newAch = [], newAchIds = [];
    for (const [id, name, test] of ACHIEVEMENTS) if (!profile.achievements[id] && test(res, profile)) { profile.achievements[id] = Date.now(); newAch.push(name); newAchIds.push(id); }
    const daily = dailyFor(today());
    if (!profile.daily[today()] && daily.test(res)) { profile.daily[today()] = true; newAch.push('Daily: ' + daily.text); }
    saveProfile();

    const title = $('resTitle');
    $('resBanner').src = artSrc('ban-' + (win ? 'victory' : me.extracted ? 'escaped' : 'defeated'));
    if (win) { title.textContent = 'Realm Champion!'; title.className = 'win'; }
    else if (me.extracted) { title.textContent = 'Escaped!'; title.className = 'win'; }
    else if (!me.alive) { title.textContent = 'Fallen'; title.className = 'lose'; }
    else { title.textContent = 'Lost in the realm'; title.className = 'lose'; }
    $('resEyebrow').textContent = (r.engineMode === 'verified' ? 'VERIFIED MATCH' : matchMode === 'practice' ? 'PRACTICE MATCH' : 'ONLINE MATCH') + ' · REALM COMPLETE';
    const winner = r.arenaWinner != null ? r.slots.find((x) => x.slot === r.arenaWinner) : null;
    // say only what the contract really did: it compares encrypted scores when two or more wizards escaped
    const verifiedWinnerLine = (mask) => {
      let n = 0; for (let b = mask | 0; b; b &= b - 1) n++;
      return n >= 2 ? 'Final scores are secret. The winner is picked on chain by comparing the escaped wizards\' encrypted scores.'
        : n === 1 ? 'Only one wizard escaped, so the realm goes to them. Scores stay secret.'
        : 'Nobody escaped the realm this time.';
    };
    $('resSub').textContent = r.engineMode === 'verified'
      ? verifiedWinnerLine(r.extractedMask)
      : winner ? `${winner.slot === me.slot ? 'You' : winner.name} escaped with the most essence${winner.essence != null ? ' (' + winner.essence + ')' : ''}.` : 'Nobody escaped the realm this time.';
    // stat tiles: painted icon, a counting number, a label
    const ico = (k) => { const src = artSrc('icon-' + k); return src ? `<img src="${src}" alt="" draggable="false">` : ''; };
    const SVG_SWORDS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 3l7 7-1.6 1.6L3 5V3zm16 0v2l-6.4 6.6L12 10l7-7zM8.5 13.5l2 2-3.8 3.8 1.2 1.2-1.4 1.4-1.6-1.6L3 22l-1-1 1.7-1.9-1.6-1.6 1.4-1.4 1.2 1.2zm7 0l3.8 3.8 1.2-1.2 1.4 1.4-1.6 1.6L22 21l-1 1-1.9-1.7-1.6 1.6-1.4-1.4 1.2-1.2-3.8-3.8z" fill="currentColor"/></svg>';
    const SVG_TIME = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h12v2c0 3-2 5-4.2 6.5v3C16 15 18 17 18 20v2H6v-2c0-3 2-5 4.2-6.5v-3C8 9 6 7 6 4z" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 20c0-1.6 1.3-3 3-3s3 1.4 3 3z" fill="currentColor"/></svg>';
    const tile = (icon, v, label, cls = '', count = true) => `<div class="st ${cls}"><i>${icon}</i><b${count ? ` data-count="${v}"` : ''}>${count ? 0 : v}</b><small>${label}</small></div>`;
    $('resStats').innerHTML =
      tile(ico('essence'), me.extracted ? loot : 0, me.extracted ? 'Essence carried out' : 'Essence lost', 'gold') +
      tile(SVG_SWORDS, me.kills, 'Wizards defeated', 'red') +
      tile(ico('chest'), me.chests, 'Chests opened') +
      tile(ico('flaskArcane'), matchStats.crits, 'Critical hexes', 'violet') +
      tile(SVG_TIME, fmtTime(r.endedAt), 'Match time', '', false);
    // the player's own hero card, framed like the menu
    const card = $('resCard'); card.src = artSrc('card-' + A.HEROES[me.hero].key); card.parentElement.style.setProperty('--h', A.HEROES[me.hero].color);
    card.parentElement.classList.toggle('lost', !me.extracted);
    // standings: ranked cards. Escaped wizards first by loot, then the fallen and the lost.
    const impact = (x) => x.kills * 3 + x.chests + (x.extracted ? 4 : 0) + (x.slot === r.arenaWinner ? 3 : 0);
    const mvp = r.slots.reduce((a, b) => (impact(b) > impact(a) ? b : a), r.slots[0]);
    const order = r.slots.slice().sort((a, b) => (b.slot === r.arenaWinner) - (a.slot === r.arenaWinner) || b.extracted - a.extracted || (b.essence || 0) - (a.essence || 0) || b.kills - a.kills);
    $('resStandings').innerHTML = order.map((x, i) => {
      const hh = A.HEROES[x.hero];
      const fate = x.extracted ? ['escaped', 'Escaped'] : x.alive ? ['lost', 'Lost in the realm'] : ['fallen', 'Fallen'];
      const crown = x.slot === r.arenaWinner ? '<span class="crown" title="Realm champion">♛</span>' : '';
      const tags = (x === mvp ? '<span class="mvp-badge">MVP</span>' : '') + (x.human ? '' : '<span class="npc">NPC</span>') + (x.abandoned ? '<span class="npc">left</span>' : '');
      return `<li class="${x.slot === me.slot ? 'me' : ''} ${x.slot === r.arenaWinner ? 'winner' : ''} ${fate[0]}" style="--h:${hh.color};animation-delay:${0.5 + i * 0.12}s">
        <span class="rank">${i + 1}</span>
        <span class="medal"><img src="${artSrc('card-' + hh.key)}" alt="" draggable="false">${crown}</span>
        <span class="who"><b>${escapeHtml(x.name)}</b>${tags}<small>${hh.name} · ${hh.title}</small></span>
        <span class="fate">${fate[1]}</span>
        <span class="num" title="Wizards defeated">${SVG_SWORDS}<b>${x.kills}</b></span>
        <span class="num" title="Chests opened">${ico('chest')}<b>${x.chests}</b></span>
        <span class="num loot" title="Essence carried out">${ico('essence')}<b>${x.essence != null ? x.essence : `<em>${r.engineMode === 'verified' ? 'encrypted' : 'hidden'}</em>`}</b></span>
      </li>`;
    }).join('');
    $('resAchievements').innerHTML = newAch.map((a, i) => {
      const id = newAchIds[i], art = id ? (artSrc('ach-' + id) ? 'ach-' + id : ACH_ART[id]) : 'icon-essence';
      return `<span class="ach" style="animation-delay:${1.6 + i * 0.25}s">${pfImg(art)}<span><small>Achievement unlocked</small><b>${escapeHtml(a.replace(/\s*\(.*\)$/, ''))}</b></span></span>`;
    }).join('');
    const acctHero = account && authToken() ? (account.data.heroes[hk] || (account.data.heroes[hk] = { played: 0, wins: 0, escapes: 0, xp: 0 })) : null;
    const barBefore = acctHero ? acctHero.xp : xpBefore;
    if (acctHero) acctHero.xp += xpGain;
    renderXp(A.HEROES[me.hero], barBefore, barBefore + xpGain, xpParts);
    if (authToken()) {
      // the server records online and verified matches itself; a practice match is reported from here
      if (matchMode === 'practice') fetchAccount({ hero: me.hero, name: playerName(), extracted: me.extracted, alive: me.alive, win, kills: me.kills, chests: me.chests,
        crits: matchStats.crits, wards: matchStats.wards, elites: matchStats.elites, boss: matchStats.boss, loot: me.extracted ? loot : 0, xp: xpGain });
      else setTimeout(() => fetchAccount(), 1500);
    }
    setScene('results');
    Sound.setIntensity(0.1);
    if (me.extracted) Sound.play('escape');
    countUp();
    newAch.forEach((a, i) => setTimeout(() => { toast('Achievement unlocked · ' + a, 2600); Sound.play('achieve'); }, 1800 + i * 2700));
    emit('results', r);
  }
  // Mastery levels: level L needs 50·L·(L+1) total XP (100, 300, 600, 1000, …).
  function xpNeed(L) { return 50 * L * (L + 1); }
  function levelOf(xp) { let L = 0; while (xp >= xpNeed(L + 1)) L++; return { level: L + 1, into: xp - xpNeed(L), span: xpNeed(L + 1) - xpNeed(L) }; }
  /** Live XP while playing: the HUD counter ticks up and a "+N XP" chip floats over your wizard card. */
  let matchXpNow = 0;
  function gainXp(n, label) {
    if (camp.on) return; // camp training never counts
    matchXpNow += n;
    const el = $('xpNow'); if (!el) return;
    el.textContent = matchXpNow;
    const wrap = $('xpWrap'); wrap.classList.remove('bump'); void wrap.offsetWidth; wrap.classList.add('bump');
    const pop = document.createElement('div');
    pop.className = 'xp-pop'; pop.innerHTML = `+${n} XP <small>${label}</small>`;
    document.querySelectorAll('.xp-pop').forEach((x, i, all) => { x.style.setProperty('--lift', (all.length - i) * 30 + 'px'); });
    $('hud').append(pop);
    setTimeout(() => pop.remove(), 2200);
    Sound.play('tick', { gap: 60 });
  }
  function renderXp(hh, before, after, parts) {
    const a = levelOf(before), b = levelOf(after);
    const el = $('resXp');
    el.innerHTML = `<div class="xp-head"><b style="color:${hh.color}">${hh.name} mastery</b><span id="xpLvl">Lv ${a.level}</span></div>
      <div class="xp-bar"><i id="xpFill" style="width:${(100 * a.into / a.span).toFixed(1)}%"></i></div>
      <div class="xp-ledger">${parts.map((p, i) => `<div class="xp-line" style="animation-delay:${0.9 + i * 0.16}s"><span>${p[0]}</span><i></i><b>+${p[1]}</b></div>`).join('')}
        <div class="xp-line total" style="animation-delay:${0.9 + parts.length * 0.16}s"><span>Mastery XP earned</span><i></i><b>+${after - before}</b></div></div>`;
    const fill = $('xpFill');
    setTimeout(() => {
      if (b.level > a.level) {
        fill.style.width = '100%';
        setTimeout(() => {
          fill.style.transition = 'none'; fill.style.width = '0%'; void fill.offsetWidth; fill.style.transition = '';
          fill.style.width = (100 * b.into / b.span).toFixed(1) + '%';
          $('xpLvl').textContent = `Lv ${b.level} · LEVEL UP!`; $('xpLvl').classList.add('up'); Sound.play('levelUp');
        }, 750);
      } else fill.style.width = (100 * b.into / b.span).toFixed(1) + '%';
    }, 700);
  }
  function countUp() {
    const els = [...document.querySelectorAll('#resStats [data-count]')];
    const t0 = performance.now(), dur = settings.reduced ? 1 : 1100;
    const stepFn = (now) => {
      const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      els.forEach((el) => { const v = Math.round(Number(el.dataset.count) * e); if (el.textContent !== String(v)) { el.textContent = v; if (k < 1) Sound.play('tick', { gap: 55 }); } });
      if (k < 1 && scene === 'results') requestAnimationFrame(stepFn);
    };
    requestAnimationFrame(stepFn);
    // rAF pauses in background tabs: make sure the final numbers always land
    setTimeout(() => els.forEach((el) => (el.textContent = el.dataset.count)), dur + 400);
  }
  $('rematch').onclick = () => {
    if (PV) PV.reset();
    if (matchMode === 'practice') startPractice();
    else if (matchMode === 'verifiedSolo') requestVerifiedSolo();
    else if (matchMode === 'friends') queueOnline('private', net.code || undefined);
    else if (matchMode === 'prize') requestPrize();
    else queueOnline(matchMode === 'solo' ? 'solo' : 'quick');
  };
  $('toMenu').onclick = () => { local = null; leaveNetwork(); if (PV) PV.reset(); setScene('menu'); };
  /** Leave the match now: from the spectate bar, or from Settings at any point of a practice or online match. */
  function leaveMatch() {
    closeModals();
    if (local) { local = null; clearInterval(localTimer); setScene('menu'); return; }
    // a Verified Match you leave early still gets settled: the chain layer finishes it in the background
    leaveNetwork(); if (PV) PV.reset(); setScene('menu');
  }
  $('spectateLeave').onclick = leaveMatch;
  $('leaveMatch').onclick = leaveMatch;

  // ============================================================ RENDER ==
  let lastFrame = performance.now(), fpsAcc = 0, fpsN = 0, menuT = 0, frozenSnap = null, cine = null, artWarm = false;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    lastFrame = now;
    const t = now / 1000;
    Art.updateFX(dt);
    // bake every wizard's animation frames while nothing is at stake (menu, queue, camp), so a wizard seen
    // for the first time mid-fight does not stall the frame
    if (!artWarm && (scene === 'menu' || scene === 'queue' || camp.on)) artWarm = Art.prewarm(scene === 'menu' ? 6 : 3);
    if (scene === 'menu') {
      // #menu paints an opaque backdrop over the whole screen (style.css), so the world behind it is not drawn
      if (Math.floor(t * 12) !== Math.floor((t - dt) * 12)) heroCanvases.forEach((c, i) => Art.portrait(c, i, t));
      return;
    }
    if (scene === 'queue') {
      // ambient flythrough behind the queue card
      menuT += dt;
      cam.x = World.CX + Math.cos(menuT * 0.05) * 520; cam.y = World.CY + Math.sin(menuT * 0.07) * 300; cam.z = baseZoom() * dpr * 0.9; clampCamera();
      const bg = local || demoSnap();
      Art.render(ctx, { snap: bg, cam, w, h, t, me: -1, settings: { shake: false } });
      return;
    }
    if (!view) return;
    sendInput(now);
    predict(dt);
    const s = Art.fx.hitstop > 0 && frozenSnap ? frozenSnap : lerpSnap(now) || view;
    frozenSnap = s;
    const me = s.players[slot];
    if (me && me.x != null && pred && !local && me.alive) { me.x = pred.x; me.y = pred.y; }
    renderedMe = me && me.x != null ? { x: me.x, y: me.y } : null;
    // camera
    let focus = me && me.alive && !me.extracted && me.x != null ? me : null;
    if (!focus) focus = s.players.find((p) => p.alive && !p.extracted && p.x != null) || { x: World.CX, y: World.CY };
    let lx = 0, ly = 0;
    if (focus === me && !isTouch && !autoAim()) {
      const wpt = screenToWorld(input.mx, input.my);
      lx = clamp((wpt.x - me.x) * 0.18, -140, 140); ly = clamp((wpt.y - me.y) * 0.18, -110, 110);
    }
    // boss intro: pan to the Warden, zoom in, letterbox
    let cineK = 0;
    if (cine) {
      const ct = (now - cine.start) / cine.dur;
      if (ct >= 1) cine = null;
      else { cineK = ct < 0.15 ? ct / 0.15 : ct > 0.8 ? (1 - ct) / 0.2 : 1; focus = { x: cine.x, y: cine.y + 20 }; lx = 0; ly = 0; }
    }
    const k = 1 - Math.exp(-dt * (cineK > 0 ? 4 : 7));
    cam.x += (focus.x + lx - cam.x) * k; cam.y += (focus.y - 20 + ly - cam.y) * k;
    cam.z = baseZoom() * dpr * (1 + Art.fx.zoomPunch + cineK * 0.28);
    clampCamera();
    if (me && me.x != null && me.moving) matchStats.moved += 200 * dt;
    Art.render(ctx, { snap: s, cam, w, h, t, me: slot, settings, cinema: cineK, extras: (c) => drawExtras(c, s, me) });
    canvas.classList.toggle('no-pointer', scene === 'play' && autoAim() && now - input.movedAt > 1500);
    if (camp.on) updateCamp(view);
    if (scene === 'play') {
      updateHUD(view);
      updatePrompt(view, me);
      updateHints(view);
      Art.minimap($('mini').getContext('2d'), s, slot, 192, 192);
    }
    if (settings.fps) { fpsAcc += dt; fpsN++; if (fpsAcc > 0.5) { $('fps').textContent = `${Math.round(fpsN / fpsAcc)} FPS`; fpsAcc = 0; fpsN = 0; } }
  }

  /** Keep the view inside the decorative forest ring around the map at every aspect ratio and zoom:
   *  zoom in just enough on very wide screens, then clamp the centre (with room for screen shake). */
  function clampCamera() {
    const M = (World.OUTER || 0) - 24;
    const minZ = Math.max(w / (World.W + 2 * M), h / (World.H + 2 * M));
    if (cam.z < minZ) cam.z = minZ;
    const hw = w / 2 / cam.z, hh = h / 2 / cam.z;
    cam.x = clamp(cam.x, -M + hw, World.W + M - hw);
    cam.y = clamp(cam.y, -M + hh, World.H + M - hh);
  }

  // ---------------------------------------------------------- transparent chain demo --
  // Play mode keeps its secrets in this browser (simulated). This view prints them on the map to show what a
  // normal public blockchain would leak. In a Verified Match the values are encrypted on Sepolia, so there is
  // nothing here to print.
  function setXray(on) {
    if (on && engineMode === 'verified') { toast('Nothing to reveal: in a Verified Match the weaknesses, chests and scores are encrypted on Sepolia and never reach this browser.'); on = false; }
    else if (on && (!local || camp.on)) { toast('The transparent chain demo works in a Practice match.'); on = false; }
    xray = !!on;
    $('xrayBtn').textContent = `Transparent chain · ${xray ? 'on' : 'off'}`;
    $('xrayBtn').classList.toggle('on', xray);
    $('xrayNote').hidden = !xray;
    if (xray) Sound.play('ui');
  }
  $('xrayBtn').onclick = () => setXray(!xray);
  $('openJudge').onclick = () => openModal('judge');
  $('toEvidence').onclick = () => $('judgePanel').scrollIntoView({ behavior: settings.reduced ? 'auto' : 'smooth', block: 'start' });

  // ---------------------------------------------------------- on-chain proof page --
  // Every realm the wallet played, read back from the contract's events on Sepolia, each line with its transaction.
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const SEAT = (r, slot) => (slot === r.slot ? 'You' : `Wizard ${slot + 1}`);
  const TARGET = (t) => (t === 4 ? 'the Warden' : t === 5 ? 'elite 1' : t === 6 ? 'elite 2' : `target ${t}`);
  function proofLine(r, it) {
    switch (it.event) {
      case 'RealmCreated': return ['Realm created', it.entry && it.entry !== '0' ? `Prize realm, entry ${(Number(it.entry) / 1e6).toFixed(2)} test cUSDTMock` : 'Free realm, signed roster checked on chain'];
      case 'PlayerJoined': return [`${it.me ? 'You' : `Wizard ${it.slot + 1}`} joined`, 'Session key registered for this realm only'];
      case 'DepositSubmitted': return ['Encrypted deposit sent', 'Amount hidden (ERC-7984)'];
      case 'DepositVerified': return [`Deposit ${it.ok ? 'verified' : 'failed'}`, 'Checked with a Zama KMS proof'];
      case 'RealmActivated': return ['Realm active', 'Secrets can now be used'];
      case 'HexCast': return [`${SEAT(r, it.slot)}: Hex Flask at ${TARGET(it.target)}`, 'Element encrypted in the browser, compared with the hidden weakness on chain'];
      case 'ChestOpened': return [`${SEAT(r, it.slot)}: chest #${it.chestId} opened`, 'Loot drawn on chain, readable only by its owner'];
      case 'RealmFinalized': return ['Match finalized', 'Scores added up encrypted, winner picked by an encrypted argmax'];
      case 'RealmSettled': return [`Winner published: ${SEAT(r, it.arenaWinner)}`, 'Only the winning seat was decrypted, with a KMS proof'];
      case 'PrizeClaimed': return ['Prize claimed', 'Paid as a confidential transfer'];
      case 'RefundClaimed': return ['Refund claimed', ''];
      case 'RealmRefunding': return ['Refunds opened', 'Deposits can be claimed back'];
      case 'RealmCancelled': return ['Realm cancelled', ''];
      default: return [it.event, ''];
    }
  }
  let proofTab = null; // 'all' or 'mine'; first opening picks 'mine' when a wallet is connected
  async function renderProof() {
    const el = $('proofBody');
    if (!proofTab) proofTab = PV && PV.account() ? 'mine' : 'all';
    const allTab = proofTab === 'all';
    const head = `<div class="eyebrow">READ LIVE FROM SEPOLIA</div>
      <div class="proof-tabs" role="tablist"><button type="button" role="tab" data-ptab="all" aria-selected="${allTab}" class="${allTab ? 'on' : ''}">All matches</button><button type="button" role="tab" data-ptab="mine" aria-selected="${!allTab}" class="${allTab ? '' : 'on'}">My matches</button></div>
      <p class="proof-intro">${allTab
        ? 'Every match played on the contract, by anyone. Only public facts are shown: who joined, each transaction and the winner. Weaknesses, loot and scores stay encrypted on chain.'
        : 'Every match your wallet played on chain.'} Read straight from the contract's own events; each step links to its transaction on Etherscan. Nothing here comes from our server.</p>`;
    const wireTabs = () => el.querySelectorAll('[data-ptab]').forEach((b) => { b.onclick = () => { if (proofTab !== b.dataset.ptab) { proofTab = b.dataset.ptab; renderProof(); } }; });
    const show = (html) => { el.innerHTML = head + html; wireTabs(); };
    if (!PV || !PV.enabled()) { show('<p class="proof-empty">Verified mode is not configured on this server.</p>'); return; }
    if (!allTab && !PV.account()) {
      show('<div class="proof-empty"><p>Connect your wallet to load your matches from Sepolia.</p><button class="primary" id="proofConnect" type="button">Connect wallet</button></div>');
      $('proofConnect').onclick = async () => { await PV.connectWallet(); if (PV.account()) renderProof(); };
      return;
    }
    show('<p class="proof-empty">Reading Sepolia… the first time takes a few seconds.</p>');
    const tabNow = proofTab;
    let list;
    try { list = allTab ? await PV.allHistory() : await PV.history(); } catch (e) { if (tabNow === proofTab) show(`<p class="proof-empty bad">Could not read Sepolia right now: ${esc((e.shortMessage || e.message || '').slice(0, 140))}</p>`); return; }
    if ($('modal-proof').hidden || tabNow !== proofTab) return;
    if (!list || !list.length) { show(allTab ? '<p class="proof-empty">No matches on the contract yet.</p>' : '<p class="proof-empty">No on-chain matches for this wallet yet. Play a <b>Verified Match</b> and it shows up here.</p>'); return; }
    const fmt = (t, sec) => (t ? new Date(t).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) }) : '');
    const tx = (h) => `<a href="https://sepolia.etherscan.io/tx/${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(h.slice(0, 8))}…${esc(h.slice(-4))}</a>`;
    const count = (r, ev) => r.items.filter((i) => i.event === ev).length;
    const wins = list.filter((r) => r.arenaWinner != null && r.arenaWinner === r.slot).length;
    const wallets = new Set(list.flatMap((r) => (r.players || []).filter(Boolean))).size;
    const addr = (a) => `<a href="https://sepolia.etherscan.io/address/${esc(a)}" target="_blank" rel="noopener noreferrer">${esc(a.slice(0, 6))}…${esc(a.slice(-4))}</a>`;
    const txs = list.reduce((n, r) => n + new Set(r.items.map((i) => i.hash)).size, 0);
    const tile = (icon, v, label, cls = '') => `<div class="st ${cls}"><i>${icon}</i><b>${v}</b><small>${label}</small></div>`;
    const rows = list.map((r, i) => {
      const won = r.arenaWinner != null && r.arenaWinner === r.slot;
      const prize = r.entry && r.entry !== '0';
      const fate = r.status === 'Settled' ? (won ? 'Champion' : r.slot == null ? `Wizard ${r.arenaWinner + 1} won` : `Won by Wizard ${r.arenaWinner + 1}`) : r.status === 'Active' ? 'Not finalized' : r.status;
      const seatTxt = r.slot != null ? `${allTab ? 'you were Wizard' : 'Wizard'} ${r.slot + 1}` : (() => { const n = (r.players || []).filter(Boolean).length; return `${n} wallet${n === 1 ? '' : 's'}`; })();
      const roster = (r.players || []).map((a, s) => (a ? `<span>${s === r.slot ? '<b>You</b>' : `Wizard ${s + 1}`} ${addr(a)}${s === r.arenaWinner && r.status === 'Settled' ? ' ♛' : ''}</span>` : '')).join('');
      const steps = r.items.map((it) => { const [t, d] = proofLine(r, it); return `<li><div><b>${esc(t)}</b><small>${esc([fmt(it.time, true), d].filter(Boolean).join(' · '))}</small></div>${tx(it.hash)}</li>`; }).join('');
      return `<div class="proof-match">
        <ol class="standings-list pf-history"><li class="${won ? 'winner escaped' : r.status === 'Settled' ? 'escaped' : ''}" data-proof="${i}" tabindex="0" role="button" aria-expanded="${i === 0}">
          <span class="medal">${pfImg(prize ? 'icon-trophy' : 'icon-flaskArcane') || pfImg('icon-flaskArcane')}${won ? '<span class="crown">♛</span>' : ''}</span>
          <span class="who"><b>${prize ? 'Prize Match' : 'Verified Match'}</b><small>${esc(fmt(r.time) || `block ${r.block}`)} · ${esc(seatTxt)}</small></span>
          <span class="fate">${esc(fate)}</span>
          <span class="num" title="Hex Flasks thrown">${pfImg('icon-flaskArcane')}<b>${count(r, 'HexCast')}</b></span>
          <span class="num" title="Chests opened">${pfImg('icon-chest')}<b>${count(r, 'ChestOpened')}</b></span>
          <span class="num" title="Transactions">${PF_SHIELD}<b>${new Set(r.items.map((x) => x.hash)).size}</b></span>
          <span class="proof-more">${i === 0 ? 'Hide' : 'Show'} steps</span></li></ol>
        <div class="proof-steps-wrap"${i === 0 ? '' : ' hidden'}><p class="proof-id">Realm ${esc(r.realmId.slice(0, 10))}…${esc(r.realmId.slice(-6))}</p>${roster ? `<p class="proof-roster">${roster}</p>` : ''}<ol class="tx-list">${steps}</ol></div></div>`;
    }).join('');
    show(`<div class="res-stats pf-stats">
        ${tile(pfImg('icon-potion'), list.length, 'Matches on chain')}
        ${allTab ? tile(pfImg('icon-wallet') || PF_SHIELD, wallets, 'Wallets', 'gold') : tile(PF_CROWN, wins, 'Wins', 'gold pf-crown')}
        ${tile(pfImg('icon-flaskArcane'), list.reduce((n, r) => n + count(r, 'HexCast'), 0), 'Hex Flasks', 'violet')}
        ${tile(pfImg('icon-chest'), list.reduce((n, r) => n + count(r, 'ChestOpened'), 0), 'Chests')}
        ${tile(PF_SHIELD, txs, 'Transactions')}
      </div>
      <div class="res-h">${allTab ? 'All matches' : 'Your matches'}</div><div class="proof-list">${rows}</div>`);
    el.querySelectorAll('[data-proof]').forEach((li) => {
      const toggle = () => {
        const wrap = li.closest('.proof-match').querySelector('.proof-steps-wrap');
        wrap.hidden = !wrap.hidden; li.setAttribute('aria-expanded', String(!wrap.hidden));
        li.querySelector('.proof-more').textContent = wrap.hidden ? 'Show steps' : 'Hide steps';
      };
      li.onclick = toggle;
      li.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
    });
  }

  function placeXray() { // just under the wizards panel, whatever size the painted panel ends up
    const r = document.querySelector('.hud-tr').getBoundingClientRect(), box = $('xrayBox');
    box.hidden = !((local && !camp.on) || engineMode === 'verified');
    if (r.height) { box.style.top = Math.round(r.bottom + 8) + 'px'; box.style.right = Math.round(innerWidth - r.right) + 'px'; }
    // the kill feed starts under the button (or under the panel when the button is hidden), never on top of it
    const feedEl = $('feed'), z = parseFloat(getComputedStyle(feedEl).zoom) || 1;
    const below = !box.hidden && box.getBoundingClientRect().height ? box.getBoundingClientRect().bottom : r.bottom;
    if (r.height && innerWidth > 760) feedEl.style.top = Math.round((below + 8) / z) + 'px';
    // touch Settings button: left of the wizards panel when it shows, else the corner from style.css
    const gear = $('touchMenu');
    gear.style.top = r.height ? Math.round(r.top) + 'px' : '';
    gear.style.right = r.height ? Math.round(innerWidth - r.left + 10) + 'px' : '';
  }
  addEventListener('resize', () => { if (scene === 'play') placeXray(); });
  function xrayTag(c, x, y, lines, color) {
    c.save();
    c.font = '700 15px Nunito, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    const w = Math.max(...lines.map((l) => c.measureText(l).width)) + 22, h = lines.length * 19 + 10;
    c.fillStyle = 'rgba(20,12,4,0.86)'; c.strokeStyle = color; c.lineWidth = 2;
    c.beginPath(); c.roundRect(x - w / 2, y - h, w, h, 8); c.fill(); c.stroke();
    c.beginPath(); c.moveTo(x - 7, y); c.lineTo(x + 7, y); c.lineTo(x, y + 8); c.closePath(); c.fillStyle = color; c.fill();
    lines.forEach((l, i) => { c.fillStyle = i ? '#ffe9c2' : color; c.fillText(l, x, y - h + 15 + i * 19); });
    c.restore();
  }
  function drawXray(c, s, me) {
    if (!xray || !local || !local.secrets || engineMode === 'verified') return;
    const E = A.ELEMENTS, tr = local.secrets.traits;
    for (const m of s.monsters) {
      if (!m.alive || m.chainId == null || !tr[m.chainId]) continue;
      const t = tr[m.chainId], lines = [`Weak to ${E[t.weak]}`, `Resists ${E[t.res]}`];
      if (t.ward != null && !m.wardBroken) lines.push(`Ward breaks on ${E[t.ward]}`);
      xrayTag(c, m.x, m.y - (m.kind === 'boss' ? 190 : 140), lines, A.ELEMENT_COLORS[t.weak]);
    }
    for (const ch of World.CHESTS) {
      const st = s.chests && s.chests.find((q) => q.id === ch.id);
      if (!st || st.open) continue;
      const v = local.secrets.peekChest(ch.id);
      xrayTag(c, ch.x, ch.y - 46, [`Chest: ${v} essence`].concat(v >= 48 ? ['the rare one'] : []), v >= 48 ? '#ffd04a' : '#e8c48a');
    }
    for (const p of local.players) {
      if (!p.alive || p.extracted || (me && p.id === me.id)) continue;
      const sp = s.players.find((q) => q.id === p.id);
      if (sp && sp.x != null) xrayTag(c, sp.x, sp.y - 150, [`Carrying ${p.essence} essence`], '#ff9a7a');
    }
  }

  /** The one thing to do next, for the guide arrow: a chest while exploring, an elite once they wake, the
   *  Warden while it lives, a portal at the end. Falls back to the nearest chest when a target is gone. */
  function matchGoal(s, me) {
    const near = (list) => list.reduce((a, b) => (!a || Math.hypot(b.x - me.x, b.y - me.y) < Math.hypot(a.x - me.x, a.y - me.y) ? b : a), null);
    if (s.phase === 'extract' || s.phase === 'panic') { const P = near(World.PORTALS); return P && { x: P.x, y: P.y - 30, color: s.phase === 'panic' ? '#ff9ad8' : '#bff6ff', far: 40 }; }
    const alive = (k) => s.monsters.filter((m) => m.alive && m.x != null && k(m));
    if (s.phase === 'boss') { const b = near(alive((m) => m.kind === 'boss')); if (b) return { x: b.x, y: b.y - 40, color: '#ff8a6a', far: 260 }; }
    if (s.phase === 'elites' || s.phase === 'boss') { const e = near(alive((m) => m.kind === 'eliteGolem' || m.kind === 'eliteImp')); if (e) return { x: e.x, y: e.y - 30, color: '#d9a2ff', far: 260 }; }
    const open = new Set((s.chests || []).filter((c) => c.open).map((c) => c.id));
    const ch = near(World.CHESTS.filter((c) => !c.hidden && !open.has(c.id)));
    return ch && { x: ch.x, y: ch.y - 10, color: '#ffd76a', far: 150 };
  }
  /** Guide arrow around your wizard pointing at matchGoal(). It fades out once you are close. */
  function drawGoalArrow(c, s, me) {
    if (s.camp || settings.guide === false) return;
    const t = matchGoal(s, me); if (!t) return;
    const d = Math.hypot(t.x - me.x, t.y - me.y);
    const sp = window.Game.worldToScreen(t.x, t.y);
    const onScreen = sp.x > 60 && sp.x < innerWidth - 60 && sp.y > 60 && sp.y < innerHeight - 60;
    if (t.far === 40 ? onScreen : d < t.far) return;
    const fade = t.far === 40 ? 1 : Math.min(1, (d - t.far) / 160);
    const now = performance.now(), a = Math.atan2(t.y - me.y, t.x - me.x), r = 100 + Math.sin(now / 160) * 6;
    c.save(); c.globalAlpha = 0.9 * fade;
    c.translate(me.x + Math.cos(a) * r, me.y - 20 + Math.sin(a) * r * 0.8); c.rotate(a); c.scale(1.3, 1.3);
    c.shadowColor = t.color; c.shadowBlur = 12;
    c.fillStyle = t.color; c.strokeStyle = 'rgba(10,8,20,0.85)'; c.lineWidth = 2.5;
    c.beginPath(); c.moveTo(20, 0); c.lineTo(-9, -13); c.lineTo(-3, 0); c.lineTo(-9, 13); c.closePath(); c.fill(); c.stroke();
    c.restore();
  }

  function drawExtras(c, s, me) {
    drawXray(c, s, me);
    if (s.camp) { // the camp is a lantern-lit clearing: the forest beyond fades to dusk
      const C = World.CAMP, g = c.createRadialGradient(C.x, C.y, C.r - 40, C.x, C.y, C.r + 140);
      g.addColorStop(0, 'rgba(6,16,14,0)'); g.addColorStop(0.45, 'rgba(6,16,14,0.45)'); g.addColorStop(1, 'rgba(4,10,10,0.86)');
      c.fillStyle = g; c.fillRect(C.x - 2400, C.y - 2400, 4800, 4800);
      c.save(); c.strokeStyle = 'rgba(255,217,138,0.22)'; c.setLineDash([10, 14]); c.lineWidth = 2;
      c.beginPath(); c.arc(C.x, C.y, C.r + 14, 0, Math.PI * 2); c.stroke(); c.restore();
      if (camp.on && me && me.x != null) drawCampGuide(c, s, me);
    }
    if (!me || !me.alive || me.extracted || me.x == null || scene !== 'play') return;
    drawGoalArrow(c, s, me);
    // aim reticle + hex target
    if (!isTouch || settings.auto) {
      const manual = !isTouch && !autoAim();
      const wpt = manual ? screenToWorld(input.mx, input.my) : null;
      c.save();
      if (manual) {
        c.strokeStyle = 'rgba(255,255,255,0.55)'; c.lineWidth = 1.5;
        c.beginPath(); c.arc(wpt.x, wpt.y, 9, 0, TAU); c.stroke();
        c.beginPath(); c.moveTo(wpt.x - 14, wpt.y); c.lineTo(wpt.x - 5, wpt.y); c.moveTo(wpt.x + 5, wpt.y); c.lineTo(wpt.x + 14, wpt.y); c.moveTo(wpt.x, wpt.y - 14); c.lineTo(wpt.x, wpt.y - 5); c.moveTo(wpt.x, wpt.y + 5); c.lineTo(wpt.x, wpt.y + 14); c.stroke();
      }
      const tgt = manual ? hexTargetAt(me, wpt.x, wpt.y) : autoFlaskTarget(me);
      if (tgt && tgt.hero != null) { // a rival wizard: the flask just splashes (see SPLASH_WORDS)
        const ok = me.reagents >= 2, col = A.ELEMENT_COLORS[selElement];
        c.strokeStyle = ok ? col : 'rgba(150,150,170,0.6)';
        c.setLineDash([6, 5]); c.lineDashOffset = -performance.now() / 50; c.lineWidth = 2;
        c.beginPath(); c.ellipse(tgt.x, tgt.y, 30, 18, 0, 0, TAU); c.stroke(); c.setLineDash([]);
        c.font = '700 11px system-ui'; c.textAlign = 'center'; c.fillStyle = ok ? col : '#9aa4b8';
        c.fillText(ok ? `${isTouch ? 'TAP A FLASK' : bindLabel('flask')} · ${SPLASH_WORDS[selElement]}` : 'NEED 2 HERBS', tgt.x, tgt.y + 30);
      } else if (tgt) {
        const used = (me.flasks && me.flasks[tgt.chainId]) || 0, lim = A.flaskLimit(tgt.chainId);
        const ok = used < lim && me.reagents >= 2;
        c.strokeStyle = ok ? 'rgba(210,160,255,0.9)' : 'rgba(150,150,170,0.6)';
        c.setLineDash([6, 5]); c.lineDashOffset = -performance.now() / 50; c.lineWidth = 2;
        c.beginPath(); c.ellipse(tgt.x, tgt.y, (tgt.r || 16) + 14, ((tgt.r || 16) + 14) * 0.6, 0, 0, TAU); c.stroke(); c.setLineDash([]);
        c.font = '700 11px system-ui'; c.textAlign = 'center'; c.fillStyle = ok ? '#e2c8ff' : '#9aa4b8';
        c.fillText(ok ? `${isTouch ? 'TAP A FLASK' : bindLabel('flask')} · HEX (${lim - used} left)` : used >= lim ? 'HEX USED' : 'NEED 2 HERBS', tgt.x, tgt.y + 30);
      }
      c.restore();
    }
  }

  // Decorative background match for the menu (NPC-only simulation, practice mode).
  let demo = null, demoView = null, demoLast = 0;
  function demoSnap() {
    const now = performance.now();
    if (!demo || demo.ended) { demo = A.create([], { mode: 'practice', seed: (Math.random() * 1e9) | 0 }); }
    if (now - demoLast > 33) {
      demoLast = now;
      A.step(demo, {}, 1 / 30);
      demoView = A.view(demo, -1);
      for (const e of demoView.events) if (e.id > (demoSnap.last || 0)) { demoSnap.last = e.id; if (e.type !== 'hit' || Math.random() < 0.5) Art.onEvent(e, demoView, -1, { shake: false }); }
    }
    return demoView;
  }

  // ========================================================= GAME BUS ==
  function emit(type, data) { (listeners[type] || []).slice().forEach((fn) => { try { fn(data); } catch (e) { console.error(e); } }); }
  window.Game = {
    on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); return () => this.off(type, fn); },
    off(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    send, connect, toast, feed, queue: queueOnline, startPractice, setScene,
    /** World point -> CSS pixel position on screen (for tests, tooltips and overlays). */
    worldToScreen(x, y) { return { x: ((x - cam.x) * cam.z + w / 2) / dpr, y: ((y - cam.y) * cam.z + h / 2) / dpr }; },
    get state() { return { scene, matchMode, engineMode, slot, hero, name: playerName(), view, local, token: net.token }; },
    /** The element this browser threw for a Hex Flask action (kept local, encrypted by verified.js). */
    hexElement(actionId) { return hexEl.has(actionId) ? hexEl.get(actionId) : null; },
    /** Optional: set by the chain layer to take over the Prize Match button. */
    prizeHandler: null,
    /** Practice/local only: apply a hex result to the local engine. */
    applyLocalHex(actionId, code, pot) { return local ? A.applyHexResult(local, actionId, code, pot) : false; },
  };

  // ============================================================== BOOT ==
  if (PV) PV.init({ send: (o) => send(o), toast: (text) => toast(text, 4200) });
  /** Painted frames are drawn inside each card's box, so scrolled content would slide over the gold border.
   *  Keep the title (and results banner) and the button row fixed, and scroll only the middle, inside the frame. */
  function frameScrollAreas() {
    document.querySelectorAll('.modal > .card, #results > .card').forEach((card) => {
      if (card.querySelector(':scope > .card-scroll')) return;
      const kids = [...card.children];
      let a = 0, b = kids.length;
      while (a < b && kids[a].matches('h2, h3, .res-banner, .eyebrow')) a++;
      while (b > a && kids[b - 1].matches('.row, .brief-again')) b--;
      const wrap = document.createElement('div');
      wrap.className = 'card-scroll';
      kids.slice(a, b).forEach((k) => wrap.appendChild(k));
      card.insertBefore(wrap, kids[b] || null);
      card.classList.add('framed');
    });
  }
  frameScrollAreas();
  buildMenu();
  setScene('menu');
  requestAnimationFrame(frame);
})();
