'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../web/engine.js');
const { createProfileStore } = require('../server/profiles.cjs');

const WALLET = '0x1111111111111111111111111111111111111111';

function playOut(seed) {
  const g = A.create([{ name: 'Ann', hero: 2, human: true, wallet: WALLET }], { seed, secretSeed: seed + 1 });
  for (let i = 0; i < 30 * 60 * 5 && !g.ended; i++) A.step(g, {}, 1 / 30);
  return A.report(g);
}

test('server-side match stats come from the engine log and score like the browser', () => {
  const rep = playOut(41);
  const st = A.slotStats(rep, 0);
  assert.equal(st.kills, rep.slots[0].kills.length);
  assert.equal(st.chests, rep.slots[0].chestsOpened.length);
  assert.equal(st.extracted, rep.slots[0].extracted);
  const parts = A.matchXp(Object.assign({}, st, { win: rep.arenaWinner === 0 }));
  assert.equal(parts[0][0], 'Match played');
  assert.ok(parts.every((p) => p[1] > 0));
});

test('wallet profiles keep totals, mastery and history, and survive a restart', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-prof-')), 'profiles.json');
  const store = createProfileStore(file);
  assert.equal(store.view(WALLET).totals.matches, 0);
  store.record(WALLET, { mode: 'quick', room: 'R1', hero: 1, heroKey: 'frost', name: 'Ann', extracted: true, alive: true, win: true, kills: 2, chests: 3, crits: 1, wards: 0, elites: 0, boss: false, loot: 150, xp: 200 });
  store.record(WALLET, { mode: 'verified', room: 'R2', realmId: '0xabc', slot: 2, hero: 1, heroKey: 'frost', name: 'Ann', extracted: true, alive: true, win: null, kills: 0, chests: 1, crits: 0, wards: 0, elites: 0, boss: false, loot: null, xp: 80 });
  const v = store.view(WALLET);
  assert.equal(v.totals.matches, 2);
  assert.equal(v.totals.wins, 1); // the verified match waits for the contract
  assert.equal(v.heroes.frost.xp, 280);
  assert.equal(v.history[0].winKnown, false);
  assert.equal(v.history[0].loot, null); // verified loot stays encrypted on chain
  // practice results come from the browser: clamped and kept apart
  store.recordPractice(WALLET, { hero: 0, extracted: true, alive: true, win: true, kills: 50, chests: 99, xp: 99999, loot: 10 ** 9 }, A.HEROES.map((h) => h.key));
  const p = store.view(WALLET);
  assert.equal(p.practice.matches, 1);
  assert.equal(p.practice.kills, 3);
  assert.equal(p.practice.chests, 12);
  assert.equal(p.heroes.ember.xp, 500);
  assert.equal(p.history[0].selfReported, true);
  store.flush();
  const again = createProfileStore(file);
  assert.equal(again.view(WALLET).totals.matches, 2);
  assert.equal(again.view(WALLET.toUpperCase().replace('0X', '0x')).practice.matches, 1); // addresses are case-insensitive
  assert.equal(again.view('not an address').totals.matches, 0);
});

test('usernames: the word filter blocks abuse, keeps normal names, and names are unique per wallet', () => {
  const { checkName } = require('../web/names.js');
  for (const n of ['Darius', 'Frosty Mage', 'Aryan', 'Torpedo', 'Class Act', 'Cucumber', 'Scunthorpe', 'Assassin', 'Peacock', 'Mage_42', 'Éowyn']) {
    assert.ok(checkName(n).ok, `${n} should be allowed`);
  }
  for (const n of ['fuck', 'F.u_c k', 'fvck', 'sh1t', 'BigAss', 'n1gger', 'KKK', 'Hitler88', 'admin', 'x', '12345', 'faggot', 'r3tard', '1488er', 'www.site.com']) {
    assert.ok(!checkName(n).ok, `${n} should be blocked`);
  }
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-names-')), 'p.json');
  const store = createProfileStore(file);
  const OTHER = '0x2222222222222222222222222222222222222222';
  assert.equal(store.setName(WALLET, 'Night Owl').ok, true);
  assert.equal(store.nameOf(WALLET.toUpperCase().replace('0X', '0x')), 'Night Owl');
  assert.equal(store.setName(OTHER, 'night  owl').ok, false, 'taken, ignoring case and spacing');
  assert.equal(store.setName(OTHER, 'sh1thead').ok, false, 'filtered on the server too');
  assert.equal(store.setName(WALLET, 'Night Owl').ok, true, 'keeping your own name is fine');
  store.record(WALLET, { mode: 'quick', heroKey: 'ember', name: 'Someone Else', extracted: true, alive: true, win: false, xp: 40 });
  assert.equal(store.view(WALLET).name, 'Night Owl', 'playing a match never renames the wallet');
});
