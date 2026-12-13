'use strict';
// Balance guard rails from headless NPC-vs-NPC matches (the full 200-match report: npm run sim).
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulate } = require('./sim-util.cjs');

test('120 simulated matches stay inside the balance envelope', () => {
  const r = simulate(120, { seedBase: 9000 });
  // Matches resolve: most have an escaped winner, nobody stalls to the guard.
  assert.ok(r.noWinner / r.matches <= 0.15, `no-winner rate ${r.noWinner}/${r.matches}`);
  assert.ok(r.avgDuration > 120 && r.avgDuration <= 240, `avg duration ${r.avgDuration}`);
  // Extraction is a real decision: neither trivial nor hopeless.
  assert.ok(r.extractionRate > 0.25 && r.extractionRate < 0.8, `extraction rate ${r.extractionRate}`);
  // No hero dominates or is useless (1.0 = wins in proportion to picks).
  r.winIndex.forEach((w, i) => assert.ok(w > 0.5 && w < 1.6, `hero ${i} win index ${w.toFixed(2)}`));
  // PvE and hex systems are exercised.
  assert.ok(r.bossKills > 0, 'the Warden is sometimes defeated');
  assert.ok(r.eliteKills > r.matches / 2, 'elites are fought');
  assert.ok(r.hexCodes.every((c) => c > 0), `every hex outcome occurs: ${r.hexCodes}`);
  assert.ok(r.kills > 0 && r.envKills >= 0);
});
