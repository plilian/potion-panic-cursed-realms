/*
 * Potion Panic: procedural WebAudio: spell SFX, generative music, forest ambience.
 * Everything is synthesized at runtime (no audio files): layered noise, FM and pitch-dropping
 * impacts through one shared reverb, with distance fade and stereo pan for sounds around you.
 */
(function () {
  'use strict';
  let ctx = null, master, musicBus, sfxBus, ambBus, noiseBuf;
  const vol = { master: 0.8, music: 0.5, sfx: 0.8 };
  let intensity = 0; // 0 explore .. 1 panic
  let musicOn = false, nextNote = 0, step = 0, schedTimer = null, ambTimer = null;
  const lastPlay = {};

  let verb, verbSend, out = null; // out: where the sound being built goes (a per-play gain + panner)
  function init() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
    try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; }
    master = ctx.createGain(); master.connect(ctx.destination);
    const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -14; comp.ratio.value = 4; comp.attack.value = 0.004; comp.release.value = 0.2;
    comp.connect(master);
    // one shared forest reverb: a short, dark tail generated from decaying noise
    verb = ctx.createConvolver(); verb.buffer = impulse(2.2, 3.2);
    const vf = ctx.createBiquadFilter(); vf.type = 'lowpass'; vf.frequency.value = 4200;
    const vg = ctx.createGain(); vg.gain.value = 0.55;
    verb.connect(vf); vf.connect(vg); vg.connect(comp);
    musicBus = ctx.createGain(); musicBus.connect(comp);
    sfxBus = ctx.createGain(); sfxBus.connect(comp);
    ambBus = ctx.createGain(); ambBus.connect(comp);
    verbSend = ctx.createGain(); verbSend.gain.value = 0.32; sfxBus.connect(verbSend); verbSend.connect(verb);
    const mv = ctx.createGain(); mv.gain.value = 0.25; musicBus.connect(mv); mv.connect(verb);
    noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    applyVolumes();
    startAmbience();
    loadSamples();
  }
  // ---------------------------------------------------------------- samples --
  // Recorded foley from Kenney's CC0 packs (web/assets/sfx): footsteps, punches, glass, wood, cloth,
  // coins, a creaky lid and UI clicks. Spells stay synthesized. If a file fails to load, the synth
  // layers of each sound still play, so nothing goes silent.
  const n5 = (p, k = 5) => Array.from({ length: k }, (_, i) => p + '00' + i);
  const SETS = {
    step: n5('footstep_grass_'), punch: n5('impactPunch_medium_'), punchH: n5('impactPunch_heavy_'),
    glass: n5('impactGlass_medium_'), glassH: n5('impactGlass_heavy_', 3), wood: n5('impactWood_heavy_', 4), woodM: n5('impactWood_medium_', 3),
    plate: n5('impactPlate_light_', 3), rock: n5('impactMining_', 3), soft: n5('impactSoft_heavy_', 3),
    cloth: ['cloth1', 'cloth2', 'cloth3', 'cloth4'], creak: ['creak1', 'creak2'], latch: ['metalLatch'], coins: ['handleCoins', 'handleCoins2'],
    door: ['doorOpen_1'], page: ['bookFlip1'], pot: ['metalPot1'],
    click: ['click_001', 'click_002', 'click_003'], select: ['select_001', 'select_002'], tick: ['tick_001', 'tick_002'], error: ['error_004'],
    confirm: ['confirmation_002'], open: ['open_001'], close: ['close_001'], scratch: ['scratch_002'], drop: ['drop_002'],
  };
  const buffers = {};
  function loadSamples() {
    const inline = window.SFX_INLINE || null;
    for (const f of new Set(Object.values(SETS).flat().concat(Object.values(VOICE)))) {
      const get = inline && inline[f]
        ? Promise.resolve(Uint8Array.from(atob(inline[f]), (ch) => ch.charCodeAt(0)).buffer)
        : fetch('assets/sfx/' + f + '.ogg').then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))));
      get.then((ab) => ctx.decodeAudioData(ab)).then((b) => { buffers[f] = b; }).catch(() => {});
    }
  }
  /** Play a random take from a sample set, slightly detuned so repeats never sound identical. */
  function smp(set, v = 1, rate = 1, when = 0) {
    const list = (SETS[set] || []).filter((f) => buffers[f]);
    if (!ctx || !list.length) return false;
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = buffers[list[Math.floor(Math.random() * list.length)]];
    src.playbackRate.value = rate * (0.93 + Math.random() * 0.14);
    g.gain.value = v;
    src.connect(g); g.connect(dest()); src.start(ctx.currentTime + when);
    return true;
  }
  function impulse(sec, decay) {
    const n = Math.floor(ctx.sampleRate * sec), b = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) { const d = b.getChannelData(ch); for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, decay); }
    return b;
  }
  function applyVolumes() {
    if (!ctx) return;
    master.gain.value = vol.master;
    musicBus.gain.value = vol.music * 0.55;
    sfxBus.gain.value = vol.sfx * 0.9;
    ambBus.gain.value = vol.music * 0.35;
  }
  function setVolume(kind, v) { vol[kind] = Math.max(0, Math.min(1, v)); applyVolumes(); }

  // ----------------------------------------------------------- building blocks --
  const dest = () => out || sfxBus;
  function env(g, t, a, peak, d) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
  }
  // A plain oscillator note with a pitch slide (slide = end frequency / start frequency).
  function tone(freq, dur, type = 'sine', peak = 0.2, bus = null, slide = 0, when = 0, attack = 0.005) {
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq * slide), t + attack + dur);
    env(g, t, attack, peak, dur);
    o.connect(g); g.connect(bus || dest()); o.start(t); o.stop(t + attack + dur + 0.05);
  }
  // Filtered noise with a filter sweep: whooshes, hisses, crunches, rumbles.
  function noise(dur, filterType = 'bandpass', freq = 1000, q = 1, peak = 0.2, bus = null, sweep = 0, when = 0, attack = 0.004) {
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const s = ctx.createBufferSource(); s.buffer = noiseBuf; s.loop = true;
    const f = ctx.createBiquadFilter(); f.type = filterType; f.frequency.setValueAtTime(freq, t); f.Q.value = q;
    if (sweep) f.frequency.exponentialRampToValueAtTime(Math.max(40, freq * sweep), t + attack + dur);
    const g = ctx.createGain(); env(g, t, attack, peak, dur);
    s.connect(f); f.connect(g); g.connect(bus || dest()); s.start(t, Math.random() * 1.5); s.stop(t + attack + dur + 0.05);
  }
  // Two-operator FM: bells, glass, ice, metallic rings and arcane zaps.
  function fm(freq, ratio, index, dur, peak = 0.1, when = 0, slide = 0, attack = 0.002) {
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const c = ctx.createOscillator(), m = ctx.createOscillator(), mg = ctx.createGain(), g = ctx.createGain();
    c.frequency.setValueAtTime(freq, t); m.frequency.setValueAtTime(freq * ratio, t);
    if (slide) { c.frequency.exponentialRampToValueAtTime(Math.max(20, freq * slide), t + dur); m.frequency.exponentialRampToValueAtTime(Math.max(20, freq * ratio * slide), t + dur); }
    mg.gain.setValueAtTime(freq * index, t); mg.gain.exponentialRampToValueAtTime(Math.max(1, freq * index * 0.05), t + dur);
    env(g, t, attack, peak, dur);
    m.connect(mg); mg.connect(c.frequency); c.connect(g); g.connect(dest());
    c.start(t); m.start(t); c.stop(t + dur + 0.05); m.stop(t + dur + 0.05);
  }
  // Low body of an impact: a sine that drops in pitch (the "thump" you feel).
  function thump(f0, f1, dur, peak, when = 0) { tone(f0, dur, 'sine', peak, null, f1 / f0, when, 0.002); }
  // Random tiny clicks: fire crackle, gravel, splinters, shattering glass.
  function crackle(dur, n, freq, peak, when = 0) { for (let i = 0; i < n; i++) noise(0.012 + Math.random() * 0.02, 'bandpass', freq * (0.6 + Math.random() * 0.9), 3, peak * (0.4 + Math.random() * 0.6), null, 0, when + Math.random() * dur, 0.001); }
  // Rising sine blips: bubbles in a potion or a bog.
  function bubbles(n, base, dur, peak, when = 0) { for (let i = 0; i < n; i++) tone(base * (0.8 + Math.random() * 0.8), 0.05 + Math.random() * 0.04, 'sine', peak, null, 1.9, when + Math.random() * dur, 0.004); }
  function chord(freqs, dur, type, peak, step = 0, when = 0, attack = 0.01) { freqs.forEach((f, i) => tone(f, dur, type, peak, null, 0, when + i * step, attack)); }
  const whoosh = (dur, f0, f1, peak, when = 0) => noise(dur, 'bandpass', f0, 1.4, peak, null, f1 / f0, when, dur * 0.35);

  const SFX = {
    // ---- spells (your own casts play full; other wizards' casts play by distance)
    cast_ember() { whoosh(0.26, 500, 2600, 0.16); crackle(0.22, 7, 2500, 0.08, 0.02); thump(180, 90, 0.12, 0.08); },
    cast_frost() { whoosh(0.16, 2500, 6000, 0.07); fm(2093, 3.01, 1.4, 0.22, 0.05); fm(2794, 2.5, 1.2, 0.16, 0.035, 0.03); crackle(0.08, 4, 6500, 0.05); },
    cast_bramble() { noise(0.09, 'lowpass', 600, 1, 0.16, null, 0.5); bubbles(3, 520, 0.12, 0.035, 0.02); whoosh(0.14, 700, 1400, 0.05); },
    cast_vesper() { fm(1200, 1.5, 3, 0.12, 0.06, 0, 0.3); tone(2400, 0.06, 'sine', 0.025, null, 0.5, 0.01); noise(0.06, 'highpass', 5000, 0.7, 0.04); },
    cast_sol() { whoosh(0.18, 1500, 5000, 0.08); chord([880, 1320], 0.16, 'triangle', 0.035, 0, 0, 0.01); fm(1760, 2, 0.8, 0.2, 0.03, 0.02); },
    // ---- combat
    hit() { noise(0.018, 'highpass', 3200, 0.7, 0.16, null, 0, 0, 0.001); thump(190, 70, 0.1, 0.14); noise(0.07, 'bandpass', 1100, 1.6, 0.09, null, 0.5); },
    hurt() { thump(130, 45, 0.2, 0.22); noise(0.16, 'bandpass', 700, 2.2, 0.14, null, 0.6); noise(0.025, 'highpass', 2600, 0.7, 0.12, null, 0, 0, 0.001); },
    dodge() { whoosh(0.18, 2600, 900, 0.07); fm(1568, 2, 0.6, 0.1, 0.025); },
    shieldHit() { fm(960, 3.5, 2.2, 0.35, 0.07); noise(0.03, 'highpass', 4000, 0.7, 0.06); },
    impact() { noise(0.05, 'bandpass', 1500, 1.2, 0.06, null, 0.6); thump(140, 70, 0.08, 0.05); },
    explode() { thump(95, 32, 0.7, 0.42); noise(1.1, 'lowpass', 3200, 0.6, 0.34, null, 0.07, 0, 0.003); crackle(0.7, 14, 1800, 0.07, 0.05); noise(0.05, 'highpass', 3000, 0.6, 0.2, null, 0, 0, 0.001); },
    slam() { thump(75, 28, 0.5, 0.4); noise(0.6, 'lowpass', 700, 0.8, 0.28, null, 0.25); crackle(0.5, 10, 900, 0.08, 0.04); },
    dash() { whoosh(0.24, 380, 3200, 0.17); noise(0.1, 'highpass', 5000, 0.7, 0.03, null, 0, 0.05); },
    thorn() { crackle(0.14, 8, 3000, 0.08); noise(0.1, 'bandpass', 1800, 4, 0.06, null, 0.6); },
    break() { thump(160, 60, 0.15, 0.16); crackle(0.25, 12, 1400, 0.1); noise(0.2, 'bandpass', 600, 1.2, 0.14, null, 0.5); },
    roar() { tone(82, 0.9, 'sawtooth', 0.09, null, 0.7, 0, 0.12); fm(110, 0.5, 4, 0.9, 0.07, 0, 0.75, 0.15); noise(0.9, 'bandpass', 650, 3, 0.12, null, 0.6, 0, 0.15); },
    summon() { noise(0.5, 'lowpass', 900, 1, 0.1, null, 0.4, 0, 0.2); fm(220, 1.41, 2, 0.5, 0.04, 0.05, 0.8); },
    death() { thump(120, 30, 0.8, 0.3); tone(330, 0.7, 'sawtooth', 0.05, null, 0.3, 0.05, 0.02); noise(0.6, 'lowpass', 1400, 1, 0.14, null, 0.25); },
    kill() { thump(110, 45, 0.25, 0.2); chord([392, 587], 0.3, 'sawtooth', 0.035, 0.04, 0.02); noise(0.3, 'highpass', 3000, 0.5, 0.05, null, 0.4, 0.02); },
    // ---- abilities
    ab_burst() { thump(110, 40, 0.4, 0.3); whoosh(0.4, 300, 2600, 0.2); crackle(0.4, 14, 2200, 0.08, 0.05); },
    ab_nova() { noise(0.04, 'highpass', 5000, 0.7, 0.18, null, 0, 0, 0.001); crackle(0.35, 16, 5200, 0.07); fm(1318, 3.01, 2, 0.6, 0.06); whoosh(0.4, 3000, 900, 0.08); },
    ab_trap() { noise(0.25, 'bandpass', 420, 3, 0.12, null, 1.6); crackle(0.25, 8, 1100, 0.06, 0.05); thump(150, 80, 0.12, 0.08); },
    ab_blink() { whoosh(0.16, 4000, 600, 0.1); fm(880, 1.5, 4, 0.22, 0.06, 0, 2.2); tone(1760, 0.1, 'sine', 0.03, null, 0.5, 0.12); },
    ab_shield() { fm(523, 2, 1.2, 0.8, 0.06, 0, 0, 0.06); chord([659, 784, 1046], 0.7, 'triangle', 0.025, 0.05, 0.02, 0.06); },
    ult() { noise(1.1, 'bandpass', 300, 1.2, 0.16, null, 8, 0, 0.5); tone(110, 1.0, 'sawtooth', 0.07, null, 4, 0, 0.4); thump(70, 30, 0.6, 0.3, 0.95); },
    // ---- loot and items
    pickup() { noise(0.12, 'bandpass', 2600, 1.5, 0.05, null, 0.6); tone(988, 0.08, 'triangle', 0.05, null, 0, 0.03); },
    essence() { fm(1568, 2, 0.9, 0.22, 0.05); fm(2093, 2, 0.7, 0.28, 0.04, 0.06); },
    chest() { tone(140, 0.35, 'sawtooth', 0.03, null, 1.4, 0, 0.12); noise(0.3, 'bandpass', 900, 6, 0.05, null, 1.6, 0, 0.1); noise(0.02, 'highpass', 2500, 1, 0.12, null, 0, 0.36, 0.001); [784, 988, 1175, 1568].forEach((f, i) => fm(f, 2, 0.8, 0.5, 0.05, 0.4 + i * 0.07)); },
    rare() { [784, 988, 1175, 1568, 1976].forEach((f, i) => fm(f, 2, 1, 0.8, 0.07, i * 0.08)); noise(1, 'highpass', 6000, 0.5, 0.05, null, 0, 0.1, 0.2); },
    heal() { bubbles(6, 600, 0.3, 0.04); chord([523, 659, 784], 0.6, 'sine', 0.05, 0.07, 0.15, 0.06); noise(0.6, 'highpass', 5000, 0.5, 0.03, null, 0, 0.15, 0.3); },
    brew() { bubbles(8, 300, 0.5, 0.05); noise(0.5, 'lowpass', 500, 1, 0.05, null, 0.6, 0, 0.2); },
    // ---- Hex Flasks
    hexThrow() { whoosh(0.3, 600, 1800, 0.08); noise(0.2, 'bandpass', 500, 4, 0.05, null, 1.5, 0.02); },
    hexSeal() { crackle(0.12, 10, 4200, 0.08); fm(1760, 2.76, 1.6, 0.35, 0.05); noise(0.9, 'bandpass', 300, 6, 0.04, null, 1.4, 0.05, 0.3); },
    hex0() { thump(120, 70, 0.25, 0.12); tone(220, 0.35, 'triangle', 0.05, null, 0.7, 0.02); },
    hex1() { thump(160, 60, 0.18, 0.16); fm(880, 2, 0.8, 0.3, 0.05, 0.02); },
    hex2() { noise(0.03, 'highpass', 3000, 0.6, 0.18, null, 0, 0, 0.001); thump(150, 40, 0.35, 0.28); [880, 1318, 1760].forEach((f, i) => fm(f, 2, 1.2, 0.45, 0.05, 0.03 + i * 0.05)); },
    hex3() { crackle(0.4, 26, 5000, 0.09); thump(90, 30, 0.6, 0.3); [1318, 1046, 784, 523].forEach((f, i) => fm(f, 2.01, 1.4, 0.9, 0.06, 0.05 + i * 0.07)); noise(1.2, 'highpass', 4000, 0.5, 0.06, null, 0.4, 0.05, 0.05); },
    // ---- realm events
    portal() { noise(1.4, 'bandpass', 220, 2, 0.06, null, 2.4, 0, 0.5); fm(110, 1.5, 1, 1.4, 0.05, 0, 1.5, 0.4); },
    extractStart() { noise(0.6, 'bandpass', 400, 3, 0.06, null, 3, 0, 0.3); fm(330, 1.5, 1.2, 0.6, 0.03, 0, 1.5, 0.2); },
    extract() { whoosh(0.6, 300, 4000, 0.12); [523, 659, 784, 1046, 1318].forEach((f, i) => fm(f, 2, 0.9, 0.6, 0.06, 0.1 + i * 0.08)); },
    escape() { whoosh(0.8, 250, 5000, 0.14); [392, 523, 659, 784, 1046, 1318].forEach((f, i) => fm(f, 2, 1, 0.9, 0.06, i * 0.07)); noise(1.4, 'highpass', 5000, 0.4, 0.05, null, 0.3, 0.2, 0.2); },
    boss() { tone(55, 1.8, 'sawtooth', 0.1, null, 0.8, 0, 0.2); fm(73, 0.5, 5, 1.6, 0.08, 0.1, 0.7, 0.3); noise(1.5, 'bandpass', 380, 2, 0.2, null, 0.5, 0, 0.3); },
    bossIntro() { tone(41, 2.6, 'sawtooth', 0.14, null, 0.85, 0, 0.4); fm(55, 0.5, 6, 2.4, 0.09, 0.2, 0.8, 0.5); noise(2.2, 'lowpass', 300, 1, 0.3, null, 0.4, 0, 0.6); [196, 185, 165].forEach((f, i) => tone(f, 0.9, 'sawtooth', 0.045, null, 1, 0.8 + i * 0.5, 0.05)); },
    bossKill() { thump(80, 25, 1.2, 0.4); [392, 494, 587, 784].forEach((f, i) => tone(f, 1.2, 'sawtooth', 0.04, null, 1, 0.2 + i * 0.1, 0.03)); noise(1.5, 'highpass', 4000, 0.5, 0.06, null, 0.4, 0.2, 0.2); },
    eliteKill() { thump(100, 35, 0.6, 0.3); [523, 659, 784].forEach((f, i) => tone(f, 0.6, 'sawtooth', 0.035, null, 1, 0.12 + i * 0.08, 0.02)); },
    phase() { [262, 330, 392].forEach((f, i) => fm(f, 2, 0.6, 0.8, 0.05, i * 0.12)); },
    sting() { tone(196, 0.6, 'sawtooth', 0.06, null, 1, 0, 0.01); chord([392, 494, 587], 0.6, 'sawtooth', 0.04, 0.03, 0.02, 0.01); whoosh(0.5, 400, 3000, 0.1); thump(90, 40, 0.4, 0.25); },
    // the 3-2-1 before a match: warm low beeps, then a horn-like GO
    count() { tone(440, 0.16, 'square', 0.035, null, 0, 0, 0.004); tone(440, 0.16, 'sine', 0.06); },
    go() { chord([392, 523, 659, 784], 0.7, 'sawtooth', 0.04, 0, 0, 0.02); thump(110, 50, 0.35, 0.25); whoosh(0.5, 400, 3200, 0.1); },
    // ---- interface
    ui() { noise(0.012, 'bandpass', 2800, 2, 0.06, null, 0, 0, 0.001); tone(1046, 0.04, 'sine', 0.035); },
    hover() { tone(1568, 0.025, 'sine', 0.016); },
    tick() { noise(0.01, 'highpass', 5000, 1, 0.04, null, 0, 0, 0.001); },
    deny() { tone(196, 0.12, 'square', 0.03, null, 0.9); tone(185, 0.14, 'square', 0.025, null, 0.9, 0.07); },
    heartbeat() { thump(62, 40, 0.12, 0.22); thump(55, 38, 0.14, 0.18, 0.16); },
    streak() { [523, 659, 784, 1046, 1318].forEach((f, i) => fm(f, 2, 0.8, 0.3, 0.045, i * 0.045)); },
    levelUp() { [523, 659, 784, 1046].forEach((f, i) => fm(f, 2, 1, 0.5, 0.07, i * 0.08)); [1318, 1568].forEach((f, i) => fm(f, 2, 0.8, 0.8, 0.06, 0.34 + i * 0.1)); },
    achieve() { [880, 1108, 1318].forEach((f, i) => fm(f, 2, 0.9, 0.6, 0.07, i * 0.09)); },
    campDummyBack() { noise(0.2, 'bandpass', 500, 2, 0.05, null, 1.5); thump(170, 90, 0.1, 0.06, 0.15); },
  };
  Object.assign(SFX, {
    step() { smp('step', 0.22); },
    hit() { if (!smp('punch', 0.55)) noise(0.018, 'highpass', 3200, 0.7, 0.16, null, 0, 0, 0.001); thump(190, 70, 0.1, 0.1); noise(0.06, 'bandpass', 1100, 1.6, 0.05, null, 0.5); },
    hurt() { smp('punchH', 0.7); thump(130, 45, 0.2, 0.18); noise(0.14, 'bandpass', 700, 2.2, 0.08, null, 0.6); },
    kill() { smp('punchH', 0.8, 0.85); thump(110, 45, 0.25, 0.2); chord([392, 587], 0.3, 'sawtooth', 0.035, 0.04, 0.02); },
    impact() { if (!smp('soft', 0.18, 1.3)) { noise(0.05, 'bandpass', 1500, 1.2, 0.06, null, 0.6); } thump(140, 70, 0.08, 0.04); },
    shieldHit() { smp('plate', 0.45, 1.2); fm(960, 3.5, 2.2, 0.35, 0.05); },
    slam() { smp('rock', 0.7, 0.8); thump(75, 28, 0.5, 0.4); noise(0.6, 'lowpass', 700, 0.8, 0.22, null, 0.25); },
    explode() { smp('punchH', 0.6, 0.6); smp('rock', 0.4, 0.7, 0.05); thump(95, 32, 0.7, 0.42); noise(1.1, 'lowpass', 3200, 0.6, 0.3, null, 0.07, 0, 0.003); crackle(0.7, 12, 1800, 0.06, 0.05); },
    break() { smp('wood', 0.75); crackle(0.25, 8, 1400, 0.06, 0.03); },
    campDummyBack() { smp('woodM', 0.35, 1.1); smp('cloth', 0.3, 1, 0.1); },
    dash() { smp('cloth', 0.5, 1.15); whoosh(0.24, 380, 3200, 0.13); },
    dodge() { smp('cloth', 0.45, 1.3); whoosh(0.18, 2600, 900, 0.06); },
    thorn() { smp('scratch', 0.35, 0.8); crackle(0.14, 6, 3000, 0.06); },
    pickup() { smp('cloth', 0.3, 1.4); tone(988, 0.08, 'triangle', 0.04, null, 0, 0.03); },
    essence() { smp('coins', 0.45, 1.1); fm(1568, 2, 0.9, 0.22, 0.035, 0.02); },
    chest() { smp('creak', 0.55); smp('latch', 0.5, 1, 0.3); [784, 988, 1175, 1568].forEach((f, i) => fm(f, 2, 0.8, 0.5, 0.045, 0.42 + i * 0.07)); },
    hexThrow() { smp('cloth', 0.3, 1.4); whoosh(0.3, 600, 1800, 0.07); },
    hexSeal() { smp('glass', 0.6); fm(1760, 2.76, 1.6, 0.35, 0.04, 0.02); noise(0.9, 'bandpass', 300, 6, 0.04, null, 1.4, 0.05, 0.3); },
    hex3() { smp('glassH', 0.8); crackle(0.4, 16, 5000, 0.07); thump(90, 30, 0.6, 0.3); [1318, 1046, 784, 523].forEach((f, i) => fm(f, 2.01, 1.4, 0.9, 0.06, 0.05 + i * 0.07)); },
    heal() { smp('pot', 0.25, 1.5); bubbles(6, 600, 0.3, 0.04); chord([523, 659, 784], 0.6, 'sine', 0.05, 0.07, 0.15, 0.06); },
    ui() { if (!smp('click', 0.5)) { noise(0.012, 'bandpass', 2800, 2, 0.06, null, 0, 0, 0.001); tone(1046, 0.04, 'sine', 0.035); } },
    hover() { if (!smp('tick', 0.2)) tone(1568, 0.025, 'sine', 0.016); },
    tick() { smp('tick', 0.25) || noise(0.01, 'highpass', 5000, 1, 0.04, null, 0, 0, 0.001); },
    deny() { if (!smp('error', 0.45)) { tone(196, 0.12, 'square', 0.03, null, 0.9); tone(185, 0.14, 'square', 0.025, null, 0.9, 0.07); } },
    achieve() { smp('confirm', 0.5); [880, 1108, 1318].forEach((f, i) => fm(f, 2, 0.9, 0.6, 0.05, 0.05 + i * 0.09)); },
    count() { smp('select', 0.55, 0.9); tone(440, 0.16, 'sine', 0.05); },
  });
  // Listener position (your wizard) for sounds that happen somewhere in the world.
  const ear = { x: null, y: null };
  function listen(x, y) { ear.x = x; ear.y = y; }
  /** play(name, { gap, x, y, vol }): with x/y the sound fades with distance and pans left/right. */
  function play(name, opts = {}) {
    if (!ctx || !SFX[name]) return;
    const now = performance.now();
    const gap = opts.gap ?? 40;
    if (lastPlay[name] && now - lastPlay[name] < gap) return;
    let v = opts.vol ?? 1, pan = 0;
    if (opts.x != null && ear.x != null) {
      const dx = opts.x - ear.x, dy = opts.y - ear.y, d = Math.hypot(dx, dy);
      if (d > 1100) return;
      v *= Math.max(0, 1 - d / 1100) ** 1.6;
      pan = Math.max(-0.8, Math.min(0.8, dx / 700));
      if (v < 0.03) return;
    }
    lastPlay[name] = now;
    const g = ctx.createGain(); g.gain.value = v;
    let node = g;
    if (pan && ctx.createStereoPanner) { const p = ctx.createStereoPanner(); p.pan.value = pan; g.connect(p); node = p; }
    node.connect(sfxBus);
    out = g;
    try { SFX[name](); } finally { out = null; }
    setTimeout(() => { try { node.disconnect(); if (node !== g) g.disconnect(); } catch (e) {} }, 4000);
  }

  // --------------------------------------------------------------- music --
  // Generative: soft pad chords + pentatonic plucks; tempo and drums rise with intensity.
  const SCALE = [0, 3, 5, 7, 10, 12, 15, 17];
  const CHORDS = [[0, 7, 12, 15], [-4, 3, 8, 12], [-2, 5, 10, 14], [-7, 0, 5, 9]];
  const ROOT = 146.83; // D3
  const hz = (semi) => ROOT * Math.pow(2, semi / 12);
  function startMusic() {
    if (!ctx || musicOn) return;
    musicOn = true; nextNote = ctx.currentTime + 0.1; step = 0;
    schedTimer = setInterval(schedule, 60);
  }
  function stopMusic() { musicOn = false; clearInterval(schedTimer); }
  function schedule() {
    if (!ctx || !musicOn) return;
    const bpm = 84 + intensity * 46;
    const sixteenth = 60 / bpm / 4;
    while (nextNote < ctx.currentTime + 0.25) {
      const when = nextNote - ctx.currentTime;
      const bar = Math.floor(step / 16), chord = CHORDS[bar % 4];
      if (step % 16 === 0) for (const n of chord) pad(hz(n), sixteenth * 16, when);
      if (step % 2 === 0 && Math.random() < 0.55 + intensity * 0.2) {
        const n = SCALE[Math.floor(Math.random() * SCALE.length)] + 12 + (Math.random() < 0.2 ? 12 : 0);
        pluck(hz(n), when);
      }
      if (intensity > 0.25 && step % 4 === 0) kick(when, intensity);
      if (intensity > 0.55 && step % 4 === 2) hat(when);
      if (intensity > 0.8 && step % 8 === 4) snare(when);
      nextNote += sixteenth; step++;
    }
  }
  function pad(f, dur, when) {
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain(), fl = ctx.createBiquadFilter();
    o.type = 'sawtooth'; o2.type = 'triangle'; o.frequency.value = f; o2.frequency.value = f * 1.005;
    fl.type = 'lowpass'; fl.frequency.value = 700 + intensity * 900; fl.Q.value = 0.5;
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.035, t + dur * 0.3); g.gain.linearRampToValueAtTime(0.0001, t + dur);
    o.connect(fl); o2.connect(fl); fl.connect(g); g.connect(musicBus);
    o.start(t); o2.start(t); o.stop(t + dur + 0.1); o2.stop(t + dur + 0.1);
  }
  function pluck(f, when) {
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'triangle'; o.frequency.value = f;
    env(g, t, 0.004, 0.05, 0.45);
    o.connect(g); g.connect(musicBus); o.start(t); o.stop(t + 0.5);
  }
  function kick(when, k) {
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.setValueAtTime(120, t); o.frequency.exponentialRampToValueAtTime(40, t + 0.15);
    env(g, t, 0.002, 0.12 * k, 0.18);
    o.connect(g); g.connect(musicBus); o.start(t); o.stop(t + 0.25);
  }
  function hat(when) {
    const t = ctx.currentTime + when;
    const s = ctx.createBufferSource(); s.buffer = noiseBuf;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 7000;
    const g = ctx.createGain(); env(g, t, 0.001, 0.03, 0.05);
    s.connect(f); f.connect(g); g.connect(musicBus); s.start(t, Math.random()); s.stop(t + 0.08);
  }
  function snare(when) {
    const t = ctx.currentTime + when;
    const s = ctx.createBufferSource(); s.buffer = noiseBuf;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1800;
    const g = ctx.createGain(); env(g, t, 0.001, 0.06, 0.14);
    s.connect(f); f.connect(g); g.connect(musicBus); s.start(t, Math.random()); s.stop(t + 0.2);
  }

  // ------------------------------------------------------------- ambience --
  function startAmbience() {
    // wind bed
    const s = ctx.createBufferSource(); s.buffer = noiseBuf; s.loop = true;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 420;
    const g = ctx.createGain(); g.gain.value = 0.05;
    const lfo = ctx.createOscillator(), lg = ctx.createGain(); lfo.frequency.value = 0.07; lg.gain.value = 160;
    lfo.connect(lg); lg.connect(f.frequency); lfo.start();
    s.connect(f); f.connect(g); g.connect(ambBus); s.start();
    // birds / crickets
    ambTimer = setInterval(() => {
      if (!ctx || ctx.state !== 'running') return;
      if (Math.random() < 0.35) {
        const base = 2200 + Math.random() * 1600;
        for (let i = 0; i < 2 + Math.floor(Math.random() * 3); i++) tone(base * (1 + Math.random() * 0.2), 0.07, 'sine', 0.015, ambBus, 1.3, i * 0.11);
      }
      if (Math.random() < 0.25) for (let i = 0; i < 6; i++) tone(4400, 0.02, 'square', 0.004, ambBus, 1, i * 0.05);
    }, 1400);
  }

  function setIntensity(k) { intensity = Math.max(0, Math.min(1, k)); }

  // Announcer: recorded voice clips for the three calls (web/assets/sfx/voice/, credited in docs/ASSETS.md),
  // played through the effects bus with a little extra reverb. No text-to-speech: if a clip is missing the
  // call keeps its sting and stays silent.
  const VOICE = { 'First blood': 'voice/first_blood', 'Double kill': 'voice/double_kill', 'Unstoppable': 'voice/unstoppable' };
  function say(text) {
    const f = VOICE[text], b = f && buffers[f];
    if (!ctx || !b) return;
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = b; g.gain.value = 1.1;
    src.connect(g); g.connect(sfxBus); if (verbSend) g.connect(verbSend);
    src.start(ctx.currentTime + 0.05);
  }
  window.Sound = { init, play, listen, startMusic, stopMusic, setVolume, setIntensity, vol, say };
})();
