import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import {
  World,
  ZERO,
  balanceOf,
  confirmDeposit,
  deployWorld,
  fundAndOperator,
  hcu,
  increase,
  join,
  now,
  openChest,
  packEvents,
  publishFinal,
  signReport,
  signRoster,
} from "./helpers";

const ENTRY = 1_000_000n;
const W_LEN = 3600; // accelerated "weekly" track for tests
const M_LEN = 4 * 3600; // accelerated "monthly" track

describe("PotionPanicSeasons", function () {
  let w: World;

  before(function () {
    if (!fhevm.isMock) this.skip();
  });

  beforeEach(async () => {
    w = await deployWorld({ weekly: W_LEN, monthly: M_LEN, minMatches: 2 });
    for (let i = 0; i < 6; i++) await fundAndOperator(w, w.players[i], ENTRY * 20n);
  });

  /** Play one funded match between the given player indices; `extract` = indices that extract. */
  async function playMatch(idx: number[], extract: number[], chestsBySlot: number[][]) {
    const ps = [ZERO, ZERO, ZERO, ZERO];
    idx.forEach((p, slot) => (ps[slot] = w.players[p].address));
    const r = await signRoster(w, ps, ENTRY);
    for (let s = 0; s < idx.length; s++) await (await join(w, r, s, w.players[idx[s]])).wait();
    for (let s = 0; s < idx.length; s++) await confirmDeposit(w, r.realmId, s, w.players[idx[0]]);
    for (let s = 0; s < idx.length; s++)
      for (const c of chestsBySlot[s] ?? []) await openChest(w, r.realmId, w.players[idx[s]], s, c);
    const mask = extract.reduce((m, p) => m | (1 << idx.indexOf(p)), 0);
    const events = packEvents([]);
    const sig = await signReport(w, r.realmId, mask, events);
    await (await w.realms.finalize(r.realmId, mask, events, sig)).wait();
    const info = await w.realms.getRealm(r.realmId);
    if (info.status === 3n) await publishFinal(w, r.realmId, w.players[idx[0]]);
    return r;
  }

  it("accumulates weekly + monthly allocations from real matches only (no fee, no double counting)", async () => {
    await playMatch([0, 1], [0, 1], [[0, 1], [2]]);
    await playMatch([0, 2, 3], [2], [[0], [1, 2], [3]]);
    const wk = await w.seasons.currentSeason(0);
    const mo = await w.seasons.currentSeason(1);
    const weekly = await w.seasons.getSeason(0, wk);
    const monthly = await w.seasons.getSeason(1, mo);
    const pools = ENTRY * 2n + ENTRY * 3n;
    const expectedWeekly = (ENTRY * 2n * 1500n) / 10000n + (ENTRY * 3n * 1500n) / 10000n;
    expect(weekly.pool).to.eq(expectedWeekly);
    const ledger = await w.realms.ledger();
    expect(weekly.pool + monthly.pool).to.eq(ledger.seasonAllocated);
    expect(ledger.prizeAllocated + ledger.seasonAllocated).to.eq(pools);
    expect(weekly.participantCount).to.eq(4);
    // each player can decrypt their own season points; others cannot
    const [pts0] = await w.seasons.playerSeason(0, wk, w.players[0].address);
    const mine = await fhevm.userDecryptEuint(FhevmType.euint32, pts0, w.seasonsAddr, w.players[0]);
    expect(Number(mine)).to.be.greaterThan(0);
    let leaked = false;
    try {
      await fhevm.userDecryptEuint(FhevmType.euint32, pts0, w.seasonsAddr, w.players[1]);
      leaked = true;
    } catch {}
    expect(leaked).to.eq(false);
  });

  it("full lifecycle: encrypted top-3 ranking in batches, verified publication, claims, minimum matches", async () => {
    // players 0,1,2 play 2 matches each (eligible); player 3 plays only 1 (not eligible)
    await playMatch([0, 1], [0, 1], [[0, 1, 2], [3]]);
    await playMatch([2, 0], [2, 0], [[0, 1], [2]]);
    await playMatch([1, 2, 3], [1, 2, 3], [[0], [1], [2, 3, 4]]);
    const wk = await w.seasons.currentSeason(0);
    await expect(w.seasons.rankBatch(0, wk, 10)).to.be.revertedWithCustomError(w.seasons, "BadState");
    await increase(W_LEN + 3600 + 5);
    const b1 = await (await w.seasons.rankBatch(0, wk, 2)).wait();
    const step = hcu(b1);
    console.log(`      rankBatch(2 participants): gas=${step.gas} HCU=${step.hcu} depth=${step.depth}`);
    await (await w.seasons.rankBatch(0, wk, 2)).wait();
    const s = await w.seasons.getSeason(0, wk);
    expect(s.rankingDone).to.eq(true);
    expect(s.eligible).to.eq(3);

    // compute the expected order from each player's own decryption of their points
    const list = await w.seasons.participants(0, wk);
    const pts: Record<string, number> = {};
    for (let i = 0; i < list.length; i++) {
      const signer = w.players.find((p) => p.address === list[i])!;
      const [h, matches] = await w.seasons.playerSeason(0, wk, list[i]);
      pts[list[i]] = matches >= 2n ? Number(await fhevm.userDecryptEuint(FhevmType.euint32, h, w.seasonsAddr, signer)) : -1;
    }
    const handles = (await w.seasons.topHandles(0, wk)).slice(0, 3);
    const res = await fhevm.publicDecrypt(handles);
    const positions = handles.map((h) => Number(res.clearValues[h as `0x${string}`]));
    // forged order is rejected
    await expect(w.seasons.publishWinners(0, wk, [...positions].reverse(), res.decryptionProof)).to.be.reverted;
    await (await w.seasons.publishWinners(0, wk, positions, res.decryptionProof)).wait();
    const pub = await w.seasons.getSeason(0, wk);
    const winners = pub.winners;
    expect(pts[winners[0]]).to.be.at.least(pts[winners[1]]);
    expect(pts[winners[1]]).to.be.at.least(pts[winners[2]]);
    expect(winners).to.not.include(w.players[3].address); // played only one match
    expect(pub.rewards[0] + pub.rewards[1] + pub.rewards[2]).to.eq(pub.pool);

    const champion = w.players.find((p) => p.address === winners[0])!;
    const before = await balanceOf(w, champion);
    await (await w.seasons.connect(champion).claim(0, wk)).wait();
    await expect(w.seasons.connect(champion).claim(0, wk)).to.be.revertedWithCustomError(w.seasons, "NotWinner");
    await expect(w.seasons.connect(w.players[3]).claim(0, wk)).to.be.revertedWithCustomError(w.seasons, "NotWinner");
    expect(await balanceOf(w, champion)).to.eq(before + pub.rewards[0]);
  });

  it("season with no eligible player rolls its whole pool into the next season", async () => {
    await playMatch([0, 1], [0], [[0], []]); // each player only 1 match < minMatches
    const wk = await w.seasons.currentSeason(0);
    const pool = (await w.seasons.getSeason(0, wk)).pool;
    await increase(W_LEN + 3600 + 5);
    await (await w.seasons.rankBatch(0, wk, 10)).wait();
    const s = await w.seasons.getSeason(0, wk);
    expect(s.published).to.eq(true);
    expect(s.rolledOut).to.eq(pool);
    const next = await w.seasons.currentSeason(0);
    expect((await w.seasons.getSeason(0, next)).pool).to.eq(pool);
  });

  it("unclaimed rewards roll over after the claim window; balances match accounting", async () => {
    await playMatch([0, 1], [0, 1], [[0], [1]]);
    await playMatch([0, 1], [0, 1], [[2], [3]]);
    const wk = await w.seasons.currentSeason(0);
    await increase(W_LEN + 3600 + 5);
    await (await w.seasons.rankBatch(0, wk, 10)).wait();
    const handles = (await w.seasons.topHandles(0, wk)).slice(0, 2);
    const res = await fhevm.publicDecrypt(handles);
    await (
      await w.seasons.publishWinners(0, wk, handles.map((h) => Number(res.clearValues[h as `0x${string}`])), res.decryptionProof)
    ).wait();
    const pool = (await w.seasons.getSeason(0, wk)).pool;
    await expect(w.seasons.sweepUnclaimed(0, wk)).to.be.revertedWithCustomError(w.seasons, "BadState");
    await increase(2 * W_LEN + 10);
    await expect(w.seasons.connect(w.players[0]).claim(0, wk)).to.be.revertedWithCustomError(w.seasons, "BadState");
    await (await w.seasons.sweepUnclaimed(0, wk)).wait();
    const s = await w.seasons.getSeason(0, wk);
    expect(s.rolledOut).to.eq(pool);
    const cur = await w.seasons.currentSeason(0);
    expect((await w.seasons.getSeason(0, cur)).pool).to.be.at.least(pool);
    // money conservation: season contract balance == all pools not yet paid out
    const bal = await fhevm.debugger.decryptEuint(FhevmType.euint64, await w.token.confidentialBalanceOf(w.seasonsAddr));
    expect(bal).to.eq(await w.seasons.totalReceived());
  });


  it("a match that settles after its season started ranking is credited to the next season (no double counting)", async () => {
    // activate a funded match inside season wk, but settle it only after wk's ranking has begun
    const ps = [w.players[0].address, w.players[1].address, ZERO, ZERO];
    const r = await signRoster(w, ps, ENTRY, { joinDeadline: (await now()) + 600 });
    await (await join(w, r, 0, w.players[0])).wait();
    await (await join(w, r, 1, w.players[1])).wait();
    await confirmDeposit(w, r.realmId, 0, w.players[0]);
    await confirmDeposit(w, r.realmId, 1, w.players[0]);
    const wk = await w.seasons.currentSeason(0);
    await playMatch([2, 3], [2, 3], [[0], [1]]); // gives season wk a participant
    await increase(W_LEN + 3600 + 5);
    await (await w.seasons.rankBatch(0, wk, 10)).wait();
    const before = await w.seasons.getSeason(0, wk);
    const events = packEvents([]);
    const sig = await signReport(w, r.realmId, 0b11, events);
    await (await w.realms.finalize(r.realmId, 0b11, events, sig)).wait();
    await publishFinal(w, r.realmId, w.players[0]);
    const after = await w.seasons.getSeason(0, wk);
    expect(after.pool).to.eq(before.pool); // ranked season untouched
    const next = await w.seasons.getSeason(0, wk + 1n);
    expect(next.pool).to.eq((ENTRY * 2n * 1500n) / 10000n);
  });

  it("caps counted matches per season (anti-grinding) and only the realms contract can record", async () => {
    await expect(w.seasons.recordMatch(0, [w.players[0].address], [ethers.ZeroHash], 0, 0)).to.be.revertedWithCustomError(
      w.seasons,
      "NotRealms",
    );
    expect(await w.seasons.maxCountedWeekly()).to.eq(15);
    expect(await w.seasons.maxCountedMonthly()).to.eq(40);
  });
});
