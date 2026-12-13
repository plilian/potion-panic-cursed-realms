// Headless bot-vs-bot match simulation used by tests/balance.test.cjs and docs/GAMEPLAY.md numbers.
// Usage: node tests/sim-util.cjs [matches]
const A = require('../web/engine.js');

function simulate(n, opts = {}) {
  const out = {
    matches: n, wins: [0, 0, 0, 0, 0], picks: [0, 0, 0, 0, 0], extractByHero: [0, 0, 0, 0, 0],
    extracted: 0, wizards: 0, durations: [], bossKills: 0, eliteKills: 0, noWinner: 0, kills: 0, envKills: 0,
    hexes: 0, hexCodes: [0, 0, 0, 0], chests: 0, winnerEssence: [],
  };
  for (let s = 1; s <= n; s++) {
    const g = A.create(opts.humans || [], { seed: (opts.seedBase || 1000) + s, secretSeed: s * 7 + 3 });
    let guard = 0;
    while (!g.ended && guard++ < 20000) A.step(g, {}, 1 / 30);
    out.durations.push(g.time);
    for (const p of g.players) {
      out.picks[p.hero]++; out.wizards++;
      if (p.extracted) { out.extracted++; out.extractByHero[p.hero]++; }
    }
    if (g.winner != null) { out.wins[g.players[g.winner].hero]++; out.winnerEssence.push(g.players[g.winner].essence); } else out.noWinner++;
    for (const e of g.log) {
      if (e.type === 'bossKill') out.bossKills++;
      if (e.type === 'eliteKill') out.eliteKills++;
      if (e.type === 'kill') { if (e.killer >= 0) out.kills++; else out.envKills++; }
      if (e.type === 'hex') { out.hexes++; out.hexCodes[e.code]++; }
      if (e.type === 'chest') out.chests++;
    }
  }
  out.avgDuration = out.durations.reduce((a, b) => a + b, 0) / n;
  out.extractionRate = out.extracted / out.wizards;
  // win share relative to pick share (1.0 = fair)
  out.winIndex = out.wins.map((w, i) => (out.picks[i] ? (w / (n - out.noWinner || 1)) / (out.picks[i] / out.wizards) : 0));
  out.extractRateByHero = out.extractByHero.map((e, i) => (out.picks[i] ? e / out.picks[i] : 0));
  out.avgWinnerEssence = out.winnerEssence.reduce((a, b) => a + b, 0) / Math.max(1, out.winnerEssence.length);
  return out;
}

module.exports = { simulate };

if (require.main === module) {
  const t0 = Date.now();
  const r = simulate(Number(process.argv[2] || 100));
  const fmt = (a) => a.map((x) => Math.round(x * 100) / 100);
  console.log(JSON.stringify({
    matches: r.matches, avgDuration: Math.round(r.avgDuration), extractionRate: Math.round(r.extractionRate * 100) / 100,
    noWinner: r.noWinner, picks: r.picks, wins: r.wins, winIndex: fmt(r.winIndex), extractRateByHero: fmt(r.extractRateByHero),
    kills: r.kills, envKills: r.envKills, bossKills: r.bossKills, eliteKills: r.eliteKills, chests: r.chests, hexes: r.hexes, hexCodes: r.hexCodes,
    avgWinnerEssence: Math.round(r.avgWinnerEssence), ms: Date.now() - t0,
  }, null, 1));
}
