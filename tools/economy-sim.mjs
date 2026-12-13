#!/usr/bin/env node
/**
 * Potion Panic economy & mechanism simulation.
 *
 * Models the exact on-chain rules of PotionPanicRealms / PotionPanicSeasons:
 *  - funded realm needs >= 2 humans; pool = entry * funded humans; NPCs never pay or receive
 *  - prize winner = funded human with highest extracted loot; nobody eligible extracts => full refund
 *  - prize = pool * winnerBps; weekly = pool * weeklyBps; monthly = remainder (no fee, no rounding loss)
 *  - season points per match = min(loot, 150) + 25 if extracted, +50 if prize winner; first 15 (weekly) /
 *    40 (monthly) matches count; >= minMatches to rank; top-3 paid 50/30/20 (65/35, 100 with fewer)
 *  - empty season => rollover
 * Gas figures are the FHEVM mock gas from the contract test-suite (docs/COSTS.md section 1); the three
 * calls the mock does not measure use the Sepolia figures (sections 3 and 4). Real Sepolia gas for the
 * mock-measured calls was 2 to 5 times higher. The gas PRICE is a parameter because Sepolia gas prices vary
 * by orders of magnitude. Token allocation results do not depend on gas.
 *
 * Usage: node tools/economy-sim.mjs [--json]
 */

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Gas per call. Mock figures from docs/COSTS.md section 1 (Hardhat FHEVM mock, 2026-12-12), except where noted.
const GAS = {
  joinFunded: 549_501,
  joinFree: 119_935,
  confirmDeposit: 389_000, // not measured on the mock: Sepolia, 388,411 and 390,245 (COSTS.md section 3)
  chest: 263_875,
  hexElite: 550_944, // first flask on an elite, including drawing its hidden profile
  hexWarden: 446_430, // a later flask on the Warden
  finalize: 1_509_727, // funded, 2 humans
  publish: 1_185_965, // funded + season recording
  claimPrize: 359_777,
  claimRefund: 1_073_564, // not measured on the mock: average of the 4 Sepolia refunds (COSTS.md section 4)
  setOperator: 130_000, // not measured on the mock: about 0.13 M on Sepolia (COSTS.md section 3)
};

const ALLOCATIONS = [
  { name: "100/0/0 (no seasons)", winner: 10000, weekly: 0 },
  { name: "90/10/0", winner: 9000, weekly: 1000 },
  { name: "80/15/5 (recommended)", winner: 8000, weekly: 1500 },
  { name: "70/20/10", winner: 7000, weekly: 2000 },
  { name: "60/25/15", winner: 6000, weekly: 2500 },
];

const SCENARIOS = [
  { name: "1 active player", players: 1, matchesPerDay: 6, humansPerMatch: [1] },
  { name: "2 active players", players: 2, matchesPerDay: 6, humansPerMatch: [2] },
  // humansPerMatch never exceeds 4: the contract has 4 wizard slots (SLOTS = 4)
  { name: "5 active players", players: 5, matchesPerDay: 8, humansPerMatch: [2, 3, 4] },
  { name: "low activity (20 players)", players: 20, matchesPerDay: 6, humansPerMatch: [2, 2, 3] },
  { name: "medium activity (60 players)", players: 60, matchesPerDay: 30, humansPerMatch: [2, 3, 4, 4] },
  { name: "high activity (200 players)", players: 200, matchesPerDay: 140, humansPerMatch: [3, 4, 4, 4] },
];

function simulate({ scenario, alloc, entry = 1_000_000, days = 28, seed = 7, extractRate = 0.62, grinder = false }) {
  const r = rng(seed);
  const players = Array.from({ length: scenario.players }, (_, i) => ({
    id: i,
    skill: 0.25 + r() * 1.5, // uneven skill
    deposits: 0,
    prizes: 0,
    seasonRewards: 0,
    matches: 0,
    wins: 0,
    freeMatches: 0,
    gas: GAS.setOperator,
  }));
  if (grinder && players.length > 1) players[0].skill = 0.9; // average skill but plays 4x more
  const weekPts = new Map();
  const monthPts = new Map();
  const weekPools = [];
  let monthPool = 0;
  let weekPool = 0;
  let refunds = 0;
  let cancelled = 0;
  let total = { deposits: 0, prizes: 0, seasons: 0, refunds: 0, platform: 0 };
  let funded = 0;
  for (let day = 0; day < days; day++) {
    for (let m = 0; m < scenario.matchesPerDay; m++) {
      const n = scenario.humansPerMatch[Math.floor(r() * scenario.humansPerMatch.length)];
      if (n > players.length) continue;
      // pick participants (grinder joins 4x as often)
      const pool = [...players];
      const chosen = [];
      while (chosen.length < n) {
        const weights = pool.map((p) => (grinder && p.id === 0 ? 4 : 1));
        const sum = weights.reduce((a, b) => a + b, 0);
        let x = r() * sum;
        let k = 0;
        while (x > weights[k]) x -= weights[k++];
        chosen.push(pool.splice(k, 1)[0]);
      }
      if (n < 2) {
        // solo/free match: no deposit, no prize, gas only for confidential actions
        for (const p of chosen) {
          p.gas += GAS.joinFree + 3 * GAS.chest + GAS.hexElite + GAS.hexWarden;
          p.freeMatches++;
        }
        continue;
      }
      // 3% of funded matches fail funding (wallet rejection / failed deposit) => refunds, no game
      if (r() < 0.03) {
        cancelled++;
        for (const p of chosen) {
          p.gas += GAS.joinFunded + GAS.claimRefund;
        }
        continue;
      }
      funded++;
      const pot = entry * n;
      total.deposits += pot;
      for (const p of chosen) {
        p.deposits += entry;
        p.matches++;
        p.gas += GAS.joinFunded + GAS.confirmDeposit + 3 * GAS.chest + GAS.hexElite + GAS.hexWarden;
      }
      // loot ~ skill * noise; extraction probability rises with skill
      const results = chosen.map((p) => {
        const ext = r() < Math.min(0.95, extractRate * (0.6 + 0.4 * p.skill));
        const loot = Math.round((25 + 90 * p.skill) * (0.4 + r() * 1.2));
        return { p, ext, loot };
      });
      // a random participant pays finalize + publish
      results[Math.floor(r() * results.length)].p.gas += GAS.finalize + GAS.publish;
      const eligible = results.filter((x) => x.ext);
      if (eligible.length === 0) {
        refunds++;
        total.refunds += pot;
        for (const x of results) {
          x.p.deposits -= entry;
          x.p.gas += GAS.claimRefund;
        }
        continue;
      }
      eligible.sort((a, b) => b.loot - a.loot);
      const win = eligible[0];
      const prize = Math.floor((pot * alloc.winner) / 10000);
      const weekly = Math.floor((pot * alloc.weekly) / 10000);
      const monthly = pot - prize - weekly;
      total.prizes += prize;
      total.seasons += weekly + monthly;
      win.p.prizes += prize;
      win.p.wins++;
      win.p.gas += GAS.claimPrize;
      weekPool += weekly;
      monthPool += monthly;
      for (const x of results) {
        let pts = x.ext ? Math.min(x.loot, 150) + 25 : 0;
        if (x === win) pts += 50;
        for (const [map, cap] of [
          [weekPts, 15],
          [monthPts, 40],
        ]) {
          const e = map.get(x.p.id) || { pts: 0, n: 0 };
          if (e.n < cap) {
            e.pts += pts;
            e.n++;
          }
          map.set(x.p.id, e);
        }
      }
    }
    if ((day + 1) % 7 === 0) {
      weekPools.push(weekPool);
      weekPool = payTop(weekPts, weekPool, players, 3);
      weekPts.clear();
    }
  }
  const monthLeft = payTop(monthPts, monthPool, players, 3);
  const platform = 0;
  const conserved =
    total.deposits === total.prizes + total.seasons + total.refunds &&
    players.reduce((a, p) => a + p.seasonRewards, 0) + monthLeft + weekPool ===
      total.seasons;
  // ROI by skill tercile
  const sorted = [...players].filter((p) => p.matches > 0).sort((a, b) => a.skill - b.skill);
  const third = Math.max(1, Math.floor(sorted.length / 3));
  const roi = (arr) => {
    const dep = arr.reduce((a, p) => a + p.deposits, 0);
    const back = arr.reduce((a, p) => a + p.prizes + p.seasonRewards, 0);
    return dep ? (back / dep - 1) * 100 : 0;
  };
  const gasPerMatch = players.reduce((a, p) => a + p.gas, 0) / Math.max(1, players.reduce((a, p) => a + p.matches + p.freeMatches, 0));
  return {
    funded,
    cancelled,
    refunds,
    deposits: total.deposits,
    avgPrizeX: funded ? total.prizes / (funded - refunds) / entry : 0,
    avgWeeklyPool: weekPools.length ? weekPools.reduce((a, b) => a + b, 0) / weekPools.length / entry : 0,
    monthPool: monthPool / entry,
    roiLow: roi(sorted.slice(0, third)),
    roiMid: roi(sorted.slice(third, 2 * third)),
    roiHigh: roi(sorted.slice(2 * third)),
    grinder: grinder ? players[0] : null,
    gasPerPlayerMatch: Math.round(gasPerMatch),
    platform,
    conserved,
  };
}

function payTop(map, pool, players, k) {
  const ranked = [...map.entries()].filter(([, e]) => e.n >= 3).sort((a, b) => b[1].pts - a[1].pts).slice(0, k);
  if (ranked.length === 0) return pool; // rollover
  const curve = ranked.length === 1 ? [1] : ranked.length === 2 ? [0.65, 0.35] : [0.5, 0.3, 0.2];
  let paid = 0;
  ranked.forEach(([id], i) => {
    const amt = Math.floor(pool * curve[i]);
    players[id].seasonRewards += amt;
    paid += amt;
  });
  players[ranked[0][0]].seasonRewards += pool - paid; // remainder to champion
  return 0;
}

const json = process.argv.includes("--json");
const out = [];
for (const scenario of SCENARIOS) {
  for (const alloc of ALLOCATIONS) out.push({ scenario: scenario.name, alloc: alloc.name, ...simulate({ scenario, alloc }) });
}
const grind = simulate({ scenario: SCENARIOS[4], alloc: ALLOCATIONS[2], grinder: true });
const lowExtract = simulate({ scenario: SCENARIOS[4], alloc: ALLOCATIONS[2], extractRate: 0.25 });

if (json) {
  console.log(JSON.stringify({ out, grind, lowExtract }, null, 2));
} else {
  const f = (x, d = 2) => (typeof x === "number" ? x.toFixed(d) : x);
  console.log("| scenario | allocation | funded matches | refunded (no extract) | avg prize (x entry) | avg weekly pool (x entry) | month pool before payout (x entry) | ROI low/mid/high skill % | gas/player-match | platform revenue | conserved |");
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const o of out)
    console.log(
      `| ${o.scenario} | ${o.alloc} | ${o.funded} | ${o.refunds} | ${f(o.avgPrizeX)} | ${f(o.avgWeeklyPool, 1)} | ${f(o.monthPool, 1)} | ${f(o.roiLow, 0)} / ${f(o.roiMid, 0)} / ${f(o.roiHigh, 0)} | ${o.gasPerPlayerMatch.toLocaleString()} | ${o.platform} | ${o.conserved} |`,
    );
  console.log(`\nGrinder (average skill, 4x match volume, medium activity, 80/15/5): matches=${grind.grinder.matches} wins=${grind.grinder.wins} deposits=${grind.grinder.deposits / 1e6} prizes=${grind.grinder.prizes / 1e6} seasonRewards=${grind.grinder.seasonRewards / 1e6} (tokens)`);
  console.log(`Low extraction world (25% base extract rate): funded=${lowExtract.funded} refunded=${lowExtract.refunds} conserved=${lowExtract.conserved}`);
  for (const gwei of [1, 5, 20]) {
    const eth = (grind.gasPerPlayerMatch * gwei) / 1e9;
    console.log(`Gas cost per player per funded match at ${gwei} gwei (mostly FHEVM mock gas; Sepolia measured 2 to 5 times more, see docs/COSTS.md): ${eth.toFixed(5)} SepoliaETH`);
  }
}
