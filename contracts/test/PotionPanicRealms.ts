import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import {
  BOSS,
  NONE,
  ZERO,
  World,
  balanceOf,
  carried,
  castHex,
  confirmDeposit,
  debugDecrypt8,
  deployWorld,
  encryptSpell,
  expectedTier,
  fundAndOperator,
  hcu,
  increase,
  join,
  now,
  openChest,
  packEvents,
  publishFinal,
  signAction,
  signReport,
  signRoster,
  actionId,
} from "./helpers";

const ENTRY = 1_000_000n; // 1.0 token at 6 decimals
const HCU_LIMIT = 20_000_000;
const measurements: Record<string, { hcu: number; depth: number; gas: number }> = {};

describe("PotionPanicRealms", function () {
  let w: World;

  before(function () {
    if (!fhevm.isMock) {
      console.warn("This suite runs against the FHEVM mock only");
      this.skip();
    }
  });

  beforeEach(async () => {
    w = await deployWorld();
  });

  after(() => {
    if (Object.keys(measurements).length) {
      console.log("\n    Gas / HCU measurements (mock coprocessor):");
      for (const [k, v] of Object.entries(measurements)) console.log(`      ${k.padEnd(34)} gas=${v.gas}  HCU=${v.hcu}  depth=${v.depth}`);
    }
  });

  const humans = (n: number) => {
    const ps = [ZERO, ZERO, ZERO, ZERO];
    for (let i = 0; i < n; i++) ps[i] = w.players[i].address;
    return ps;
  };

  describe("roster & joining", () => {
    it("creates a free realm from a server-signed roster with 1 human + 3 NPC slots", async () => {
      const r = await signRoster(w, humans(1));
      const rc = await (await join(w, r, 0, w.players[0])).wait();
      measurements["joinRealm (free, no session)"] = hcu(rc);
      const info = await w.realms.getRealm(r.realmId);
      expect(info.status).to.eq(2); // Active
      expect(info.humanMask).to.eq(1);
      expect(info.prizeWinner).to.eq(NONE);
    });

    it("supports every human count 1..4 with NPC filling", async () => {
      for (let n = 1; n <= 4; n++) {
        const r = await signRoster(w, humans(n));
        for (let i = 0; i < n; i++) await (await join(w, r, i, w.players[i])).wait();
        const info = await w.realms.getRealm(r.realmId);
        expect(info.joinedMask).to.eq((1 << n) - 1);
      }
    });

    it("rejects forged rosters, wrong slots, duplicate joins and altered rosters", async () => {
      const forged = await signRoster(w, humans(2), 0n, { signer: w.players[4] });
      await expect(join(w, forged, 0, w.players[0])).to.be.revertedWithCustomError(w.realms, "BadSignature");
      const r = await signRoster(w, humans(2));
      await expect(join(w, r, 1, w.players[0])).to.be.revertedWithCustomError(w.realms, "NotParticipant");
      await expect(join(w, r, 2, w.players[0])).to.be.revertedWithCustomError(w.realms, "NotParticipant");
      await (await join(w, r, 0, w.players[0])).wait();
      await expect(join(w, r, 0, w.players[0])).to.be.revertedWithCustomError(w.realms, "AlreadyUsed");
      const altered = { ...r, players: [w.players[0].address, w.players[3].address, ZERO, ZERO] };
      await expect(join(w, altered, 1, w.players[3])).to.be.revertedWithCustomError(w.realms, "BadArgument");
      // a stranger (not on the roster) can never join an active realm
      await expect(join(w, r, 2, w.players[5])).to.be.revertedWithCustomError(w.realms, "NotParticipant");
    });

    it("rejects funded realms with fewer than two humans", async () => {
      const r = await signRoster(w, humans(1), ENTRY);
      await fundAndOperator(w, w.players[0], ENTRY);
      await expect(join(w, r, 0, w.players[0])).to.be.revertedWithCustomError(w.realms, "BadArgument");
    });

    it("joining creates no extra per-player secret: the only hidden inputs are flasks, loot and scores", async () => {
      const r = await signRoster(w, humans(2));
      const rc = await (await join(w, r, 0, w.players[0])).wait();
      // joining a free realm draws no FHE randomness (no unused ciphertexts)
      expect(hcu(rc).hcu).to.eq(0);
    });
  });

  describe("session keys", () => {
    it("forwards the user-funded gas budget and lets the session act without wallet pop-ups", async () => {
      const r = await signRoster(w, humans(1));
      const session = ethers.Wallet.createRandom().connect(ethers.provider);
      const budget = ethers.parseEther("0.01");
      await (await join(w, r, 0, w.players[0], { key: session.address, value: budget })).wait();
      expect(await ethers.provider.getBalance(session.address)).to.eq(budget);
      const res = await castHex(w, r.realmId, session, 0, 5, 2);
      measurements["castHex (elite, session key)"] = hcu(res.receipt);
      expect(res.tier).to.be.within(0, 2);
    });

    it("caps the budget, binds the key to one realm, expires and can be revoked", async () => {
      const r = await signRoster(w, humans(1));
      const r2 = await signRoster(w, [w.players[1].address, ZERO, ZERO, ZERO]);
      const session = ethers.Wallet.createRandom().connect(ethers.provider);
      await expect(
        join(w, r, 0, w.players[0], { key: session.address, value: ethers.parseEther("0.06") }),
      ).to.be.revertedWithCustomError(w.realms, "BadArgument");
      await (await join(w, r, 0, w.players[0], { key: session.address, value: ethers.parseEther("0.02") })).wait();
      await (await join(w, r2, 0, w.players[1])).wait();
      // the session cannot act for another realm / another wallet's slot
      const id = actionId();
      const att = await signAction(w, r2.realmId, 2, 0, 0, id);
      await expect(
        w.realms.connect(session).openChest(r2.realmId, 0, 0, id, att.deadline, att.sig),
      ).to.be.revertedWithCustomError(w.realms, "NotParticipant");
      // a session key cannot be re-registered by someone else
      const r3 = await signRoster(w, [w.players[2].address, ZERO, ZERO, ZERO]);
      await expect(join(w, r3, 0, w.players[2], { key: session.address })).to.be.revertedWithCustomError(
        w.realms,
        "BadArgument",
      );
      // revoke
      await (await w.realms.connect(w.players[0]).revokeSession(session.address)).wait();
      const id2 = actionId();
      const att2 = await signAction(w, r.realmId, 2, 0, 1, id2);
      await expect(
        w.realms.connect(session).openChest(r.realmId, 0, 1, id2, att2.deadline, att2.sig),
      ).to.be.revertedWithCustomError(w.realms, "Expired");
    });

    it("rejects an expired session", async () => {
      const r = await signRoster(w, humans(1));
      const session = ethers.Wallet.createRandom().connect(ethers.provider);
      await (await join(w, r, 0, w.players[0], { key: session.address, expiry: (await now()) + 60, value: ethers.parseEther("0.01") })).wait();
      await increase(120);
      const id = actionId();
      const att = await signAction(w, r.realmId, 2, 0, 0, id);
      await expect(
        w.realms.connect(session).openChest(r.realmId, 0, 0, id, att.deadline, att.sig),
      ).to.be.revertedWithCustomError(w.realms, "Expired");
    });
  });

  describe("encrypted enemies & hex flasks", () => {
    it("computes resisted/normal/critical from encrypted traits nobody can decrypt (every element, both elites)", async () => {
      const r = await signRoster(w, humans(4));
      for (let i = 0; i < 4; i++) await (await join(w, r, i, w.players[i])).wait();
      const tiers = new Set<number>();
      for (const target of [5, 6]) {
        for (let caster = 0; caster < 4; caster++) {
          const element = (caster + target) % 4;
          const res = await castHex(w, r.realmId, w.players[caster], caster, target, element);
          const [, wh, rh] = await w.realms.profileHandles(r.realmId, target);
          const weak = await debugDecrypt8(wh);
          const resist = await debugDecrypt8(rh);
          expect(weak).to.not.eq(resist);
          expect(res.tier).to.eq(expectedTier(element, weak, resist));
          tiers.add(res.tier);
        }
      }
      expect(tiers.size).to.be.greaterThan(1);
    });

    it("never grants anyone (players, attestor, deployer) decryption rights on raw profiles", async () => {
      const r = await signRoster(w, humans(2));
      await (await join(w, r, 0, w.players[0])).wait();
      await (await join(w, r, 1, w.players[1])).wait();
      await castHex(w, r.realmId, w.players[0], 0, BOSS, 1);
      const [init, wh, rh, ward] = await w.realms.profileHandles(r.realmId, BOSS);
      expect(init).to.eq(true);
      for (const h of [wh, rh, ward]) {
        for (const who of [w.players[0], w.players[1], w.attestor, w.deployer]) {
          let ok = false;
          try {
            await fhevm.userDecryptEuint(FhevmType.euint8, h, w.realmsAddr, who);
            ok = true;
          } catch {}
          expect(ok).to.eq(false);
        }
        let pub = false;
        try {
          await fhevm.publicDecryptEuint(FhevmType.euint8, h);
          pub = true;
        } catch {}
        expect(pub, "profile publicly decryptable").to.eq(false);
      }
    });

    it("boss: ward shatters exactly once, 3 flasks per player, then limit", async () => {
      const r = await signRoster(w, humans(4));
      for (let i = 0; i < 4; i++) await (await join(w, r, i, w.players[i])).wait();
      // touch the boss once to create its profile, then read the ward with the mock debugger (test only)
      await castHex(w, r.realmId, w.players[0], 0, BOSS, 0);
      const [, , , wardH] = await w.realms.profileHandles(r.realmId, BOSS);
      const ward = await debugDecrypt8(wardH);
      let shattered = 0;
      const first = await castHex(w, r.realmId, w.players[1], 1, BOSS, ward);
      measurements["castHex (boss)"] = hcu(first.receipt);
      if (first.tier === 3) shattered++;
      const second = await castHex(w, r.realmId, w.players[2], 2, BOSS, ward);
      if (second.tier === 3) shattered++;
      // the first cast (element 0) may already have shattered it if ward == 0
      expect(shattered + (ward === 0 ? 1 : 0)).to.eq(1);
      await castHex(w, r.realmId, w.players[3], 3, BOSS, 1);
      await castHex(w, r.realmId, w.players[3], 3, BOSS, 2);
      await castHex(w, r.realmId, w.players[3], 3, BOSS, 3);
      const id = actionId();
      const att = await signAction(w, r.realmId, 1, 3, BOSS, id);
      const enc = await encryptSpell(w, w.players[3].address, 0);
      await expect(
        w.realms.connect(w.players[3]).castHex(r.realmId, 3, BOSS, id, att.deadline, att.sig, enc.handles[0], enc.inputProof),
      ).to.be.revertedWithCustomError(w.realms, "LimitReached");
    });

    it("limits probing: monsters only, one flask per (player, elite), no replay, no cross-slot attestation", async () => {
      const r = await signRoster(w, humans(2));
      await (await join(w, r, 0, w.players[0])).wait();
      await (await join(w, r, 1, w.players[1])).wait();
      const first = await castHex(w, r.realmId, w.players[0], 0, 5, 1);
      expect(first.tier).to.be.within(0, 2);
      const id = actionId();
      const att = await signAction(w, r.realmId, 1, 0, 5, id);
      let enc = await encryptSpell(w, w.players[0].address, 2);
      await expect(
        w.realms.connect(w.players[0]).castHex(r.realmId, 0, 5, id, att.deadline, att.sig, enc.handles[0], enc.inputProof),
      ).to.be.revertedWithCustomError(w.realms, "LimitReached");
      // replay of a used action id
      enc = await encryptSpell(w, w.players[0].address, 2);
      const usedAtt = await signAction(w, r.realmId, 1, 0, 6, first.id);
      await expect(
        w.realms.connect(w.players[0]).castHex(r.realmId, 0, 6, first.id, usedAtt.deadline, usedAtt.sig, enc.handles[0], enc.inputProof),
      ).to.be.revertedWithCustomError(w.realms, "AlreadyUsed");
      // wizards (slots 0-3, including yourself) are not hex targets
      for (const target of [0, 1, 3]) {
        const idw = actionId();
        const attw = await signAction(w, r.realmId, 1, 0, target, idw);
        await expect(
          w.realms.connect(w.players[0]).castHex(r.realmId, 0, target, idw, attw.deadline, attw.sig, enc.handles[0], enc.inputProof),
        ).to.be.revertedWithCustomError(w.realms, "BadArgument");
      }
      // attestation issued for slot 1 cannot be used by slot 0
      const id3 = actionId();
      const att3 = await signAction(w, r.realmId, 1, 1, 6, id3);
      await expect(
        w.realms.connect(w.players[0]).castHex(r.realmId, 0, 6, id3, att3.deadline, att3.sig, enc.handles[0], enc.inputProof),
      ).to.be.revertedWithCustomError(w.realms, "BadSignature");
      // a proof made for player 1 cannot be replayed by player 0
      const id4 = actionId();
      const att4 = await signAction(w, r.realmId, 1, 0, 6, id4);
      const foreign = await encryptSpell(w, w.players[1].address, 1);
      await expect(
        w.realms.connect(w.players[0]).castHex(r.realmId, 0, 6, id4, att4.deadline, att4.sig, foreign.handles[0], foreign.inputProof),
      ).to.be.reverted;
      // expired attestation
      const id5 = actionId();
      const att5 = await signAction(w, r.realmId, 1, 0, 6, id5, (await now()) - 1);
      await expect(
        w.realms.connect(w.players[0]).castHex(r.realmId, 0, 6, id5, att5.deadline, att5.sig, enc.handles[0], enc.inputProof),
      ).to.be.revertedWithCustomError(w.realms, "Expired");
    });

    it("a hex reveals only the tier: the element stays secret and carried essence is untouched", async () => {
      const r = await signRoster(w, humans(2));
      await (await join(w, r, 0, w.players[0])).wait();
      await (await join(w, r, 1, w.players[1])).wait();
      for (let c = 0; c < 3; c++) await openChest(w, r.realmId, w.players[0], 0, c);
      const before = await carried(w, r.realmId, 0, w.players[0]);
      // high bits of the encrypted input are ignored: element 2 + garbage still reads as element 2
      const res = await castHex(w, r.realmId, w.players[0], 0, 5, 2 | 0b11110000);
      const [, wh, rh] = await w.realms.profileHandles(r.realmId, 5);
      expect(res.result).to.be.within(0, 3);
      expect(res.tier).to.eq(expectedTier(2, await debugDecrypt8(wh), await debugDecrypt8(rh)));
      expect(await carried(w, r.realmId, 0, w.players[0])).to.eq(before);
    });
  });

  describe("sealed loot", () => {
    it("chest loot is encrypted, decryptable only by the opener, and a chest opens once", async () => {
      const r = await signRoster(w, humans(2));
      await (await join(w, r, 0, w.players[0])).wait();
      await (await join(w, r, 1, w.players[1])).wait();
      const rc = await openChest(w, r.realmId, w.players[0], 0, 5);
      measurements["openChest"] = hcu(rc);
      const v = await carried(w, r.realmId, 0, w.players[0]);
      expect(v === 0 ? false : (v >= 8 && v <= 23) || (v >= 56 && v <= 71)).to.eq(true);
      let leaked = false;
      try {
        await carried(w, r.realmId, 0, w.players[1]);
        leaked = true;
      } catch {}
      expect(leaked).to.eq(false);
      await expect(openChest(w, r.realmId, w.players[1], 1, 5)).to.be.revertedWithCustomError(w.realms, "AlreadyUsed");
      const id = actionId();
      const att = await signAction(w, r.realmId, 2, 0, 12, id);
      await expect(
        w.realms.connect(w.players[0]).openChest(r.realmId, 0, 12, id, att.deadline, att.sig),
      ).to.be.revertedWithCustomError(w.realms, "BadArgument");
    });

    it("rare relic distribution: values fall in the two documented bands", async () => {
      const r = await signRoster(w, humans(1));
      await (await join(w, r, 0, w.players[0])).wait();
      let last = 0;
      for (let c = 0; c < 12; c++) {
        await openChest(w, r.realmId, w.players[0], 0, c);
        const total = await carried(w, r.realmId, 0, w.players[0]);
        const d = total - last;
        expect((d >= 8 && d <= 23) || (d >= 56 && d <= 71), `chest value ${d}`).to.eq(true);
        last = total;
      }
    });
  });

  describe("finalization & confidential scoring (free realm)", () => {
    it("applies kills (sealed satchel transfer), NPC chests, boss relic; argmax picks the right winners", async () => {
      const r = await signRoster(w, humans(3));
      for (let i = 0; i < 3; i++) await (await join(w, r, i, w.players[i])).wait();
      await openChest(w, r.realmId, w.players[0], 0, 0);
      await openChest(w, r.realmId, w.players[1], 1, 1);
      await openChest(w, r.realmId, w.players[2], 2, 2);
      const v0 = await carried(w, r.realmId, 0, w.players[0]);
      // slot 1 kills slot 0 and takes its satchel; NPC 3 opens chests 3 & 4; slot 2 slays boss
      const events = packEvents([
        [1, 0, 1],
        [2, 3, 3],
        [2, 3, 4],
        [2, 0, 1], // already opened on-chain: ignored
        [3, 2, 0],
      ]);
      const extracted = 0b01110; // slots 1,2,3 extracted
      const sig = await signReport(w, r.realmId, extracted, events);
      const rc = await (await w.realms.connect(w.players[1]).finalize(r.realmId, extracted, events, sig)).wait();
      measurements["finalize (3 humans, 5 events)"] = hcu(rc);
      expect(hcu(rc).hcu).to.be.lessThan(HCU_LIMIT);
      expect(await carried(w, r.realmId, 0, w.players[0])).to.eq(0);
      const v1 = await carried(w, r.realmId, 1, w.players[1]);
      expect(v1).to.be.at.least(v0 + 8);
      const scores: number[] = [];
      for (let i = 0; i < 4; i++) {
        const h = await w.realms.finalScoreHandle(r.realmId, i);
        scores.push(h === ethers.ZeroHash ? -1 : Number(await fhevm.debugger.decryptEuint(FhevmType.euint32, h)));
      }
      const info = await w.realms.getRealm(r.realmId);
      expect(info.status).to.eq(3); // Finalizing (free: arena only)
      const pub = await publishFinal(w, r.realmId, w.players[2]);
      measurements["publishResults (free)"] = hcu(pub.tx);
      const best = Math.max(...scores);
      expect(scores[pub.arena]).to.eq(best);
      const after = await w.realms.getRealm(r.realmId);
      expect(after.status).to.eq(4); // Settled
      expect(after.arenaWinner).to.eq(pub.arena);
      expect(after.prizeWinner).to.eq(NONE);
    });

    it("rejects forged reports, forged decryptions and double finalization", async () => {
      const r = await signRoster(w, humans(2));
      await (await join(w, r, 0, w.players[0])).wait();
      await (await join(w, r, 1, w.players[1])).wait();
      await openChest(w, r.realmId, w.players[0], 0, 0);
      await openChest(w, r.realmId, w.players[1], 1, 1);
      const events = packEvents([]);
      const forged = await signReport(w, r.realmId, 0b11, events, w.players[0]);
      await expect(w.realms.finalize(r.realmId, 0b11, events, forged)).to.be.revertedWithCustomError(w.realms, "BadSignature");
      const sig = await signReport(w, r.realmId, 0b11, events);
      await expect(w.realms.finalize(r.realmId, 0b01, events, sig)).to.be.revertedWithCustomError(w.realms, "BadSignature");
      await (await w.realms.finalize(r.realmId, 0b11, events, sig)).wait();
      await expect(w.realms.finalize(r.realmId, 0b11, events, sig)).to.be.revertedWithCustomError(w.realms, "BadState");
      // forged winner: real proof, wrong clear value
      const [, arenaH] = await w.realms.winnerHandles(r.realmId);
      const res = await fhevm.publicDecrypt([arenaH]);
      const real = Number(res.clearValues[arenaH as `0x${string}`]);
      await expect(w.realms.publishResults(r.realmId, 0, 1 - real, res.decryptionProof)).to.be.reverted;
      await (await w.realms.publishResults(r.realmId, 0, real, res.decryptionProof)).wait();
      await expect(w.realms.publishResults(r.realmId, 0, real, res.decryptionProof)).to.be.revertedWithCustomError(
        w.realms,
        "BadState",
      );
      // gameplay is closed after finalization
      await expect(openChest(w, r.realmId, w.players[0], 0, 7)).to.be.revertedWithCustomError(w.realms, "BadState");
    });

    it("an NPC can win the arena; a single extractor settles without any decryption", async () => {
      const r = await signRoster(w, humans(1));
      await (await join(w, r, 0, w.players[0])).wait();
      const events = packEvents([[2, 3, 0]]);
      const sig = await signReport(w, r.realmId, 0b1000, events);
      await (await w.realms.finalize(r.realmId, 0b1000, events, sig)).wait();
      const info = await w.realms.getRealm(r.realmId);
      expect(info.status).to.eq(4);
      expect(info.arenaWinner).to.eq(3);
    });
  });

  describe("funded prize matches (ERC-7984 escrow, zero fee)", () => {
    async function fundedRealm(n: number, balances?: bigint[]) {
      for (let i = 0; i < n; i++) await fundAndOperator(w, w.players[i], balances?.[i] ?? ENTRY * 3n);
      const r = await signRoster(w, humans(n), ENTRY);
      for (let i = 0; i < n; i++) {
        const rc = await (await join(w, r, i, w.players[i])).wait();
        if (i === 0) measurements["joinRealm (funded deposit)"] = hcu(rc);
      }
      return r;
    }

    it("2 humans + 2 NPCs: verified deposits, activation, encrypted prize winner, claim, season allocation", async () => {
      const r = await fundedRealm(2);
      expect((await w.realms.getRealm(r.realmId)).status).to.eq(1); // Funding
      // gameplay is impossible before funding completes
      await expect(openChest(w, r.realmId, w.players[0], 0, 0)).to.be.revertedWithCustomError(w.realms, "BadState");
      expect(await confirmDeposit(w, r.realmId, 0, w.players[3])).to.eq(true);
      expect(await confirmDeposit(w, r.realmId, 1, w.players[3])).to.eq(true);
      const info = await w.realms.getRealm(r.realmId);
      expect(info.status).to.eq(2);
      expect(await balanceOf(w, w.players[0])).to.eq(ENTRY * 2n);

      await openChest(w, r.realmId, w.players[0], 0, 0);
      await openChest(w, r.realmId, w.players[1], 1, 1);
      await openChest(w, r.realmId, w.players[1], 1, 2);
      // NPC 2 hoards loot and extracts: arena winner can be an NPC, never a prize winner
      const events = packEvents([
        [2, 2, 3],
        [2, 2, 4],
        [2, 2, 5],
        [2, 2, 6],
        [3, 2, 0],
      ]);
      const sig = await signReport(w, r.realmId, 0b00111, events);
      const fin = await (await w.realms.finalize(r.realmId, 0b00111, events, sig)).wait();
      measurements["finalize (funded, 2 humans)"] = hcu(fin);
      const pub = await publishFinal(w, r.realmId, w.players[0]);
      measurements["publishResults (funded + seasons)"] = hcu(pub.tx);
      const s0 = Number(await fhevm.debugger.decryptEuint(FhevmType.euint32, await w.realms.finalScoreHandle(r.realmId, 0)));
      const s1 = Number(await fhevm.debugger.decryptEuint(FhevmType.euint32, await w.realms.finalScoreHandle(r.realmId, 1)));
      const s2 = Number(await fhevm.debugger.decryptEuint(FhevmType.euint32, await w.realms.finalScoreHandle(r.realmId, 2)));
      expect(pub.prize).to.eq(s0 > s1 ? 0 : s1 > s0 ? 1 : pub.prize);
      expect(pub.arena).to.eq(2); // boss relic (>=60) + 4 chests beats 1-2 chests... unless rare relics
      expect([0, 1]).to.include(pub.prize);
      expect(s2).to.be.greaterThan(0);

      const settled = await w.realms.getRealm(r.realmId);
      expect(settled.status).to.eq(4);
      const pool = ENTRY * 2n;
      const prize = (pool * 8000n) / 10000n;
      expect(settled.prizeAmount).to.eq(prize);
      // only the winner can claim, once
      const loser = pub.prize === 0 ? w.players[1] : w.players[0];
      const winner = pub.prize === 0 ? w.players[0] : w.players[1];
      await expect(w.realms.connect(loser).claimPrize(r.realmId)).to.be.revertedWithCustomError(w.realms, "NotParticipant");
      const claim = await (await w.realms.connect(winner).claimPrize(r.realmId)).wait();
      measurements["claimPrize"] = hcu(claim);
      await expect(w.realms.connect(winner).claimPrize(r.realmId)).to.be.revertedWithCustomError(w.realms, "AlreadyUsed");
      expect(await balanceOf(w, winner)).to.eq(ENTRY * 2n + prize);
      expect(await balanceOf(w, loser)).to.eq(ENTRY * 2n);
      // seasons received exactly the remainder; nobody else got anything (zero platform fee)
      const seasonShare = pool - prize;
      const realmsBal = await fhevm.debugger.decryptEuint(FhevmType.euint64, await w.token.confidentialBalanceOf(w.realmsAddr));
      const seasonsBal = await fhevm.debugger.decryptEuint(FhevmType.euint64, await w.token.confidentialBalanceOf(w.seasonsAddr));
      expect(realmsBal).to.eq(0n);
      expect(seasonsBal).to.eq(seasonShare);
      const ledger = await w.realms.ledger();
      expect(ledger.confirmedDeposits).to.eq(pool);
      expect(ledger.prizeAllocated + ledger.seasonAllocated + ledger.refundAllocated).to.eq(ledger.confirmedDeposits);
      // NPCs never refundable / claimable; refunds impossible in a settled realm
      await expect(w.realms.connect(loser).claimRefund(r.realmId, pub.prize === 0 ? 1 : 0)).to.be.revertedWithCustomError(
        w.realms,
        "BadState",
      );
    });

    it("4 humans: pool funded only by the 4 deposits, nothing created or lost", async () => {
      const r = await fundedRealm(4);
      for (let i = 0; i < 4; i++) await confirmDeposit(w, r.realmId, i, w.players[5]);
      for (let i = 0; i < 4; i++) await openChest(w, r.realmId, w.players[i], i, i);
      const events = packEvents([[1, 3, 2]]);
      const sig = await signReport(w, r.realmId, 0b01111, events);
      const rc = await (await w.realms.connect(w.players[0]).finalize(r.realmId, 0b01111, events, sig)).wait();
      measurements["finalize (funded, 4 humans)"] = hcu(rc);
      expect(hcu(rc).hcu).to.be.lessThan(HCU_LIMIT);
      const pub = await publishFinal(w, r.realmId, w.players[1]);
      expect(pub.prize).to.be.within(0, 3);
      const winner = w.players[pub.prize];
      await (await w.realms.connect(winner).claimPrize(r.realmId)).wait();
      const pool = ENTRY * 4n;
      const ledger = await w.realms.ledger();
      expect(ledger.confirmedDeposits).to.eq(pool);
      expect(ledger.prizePaid).to.eq((pool * 8000n) / 10000n);
      expect(ledger.prizeAllocated + ledger.seasonAllocated).to.eq(pool);
      let sum = 0n;
      for (let i = 0; i < 4; i++) sum += await balanceOf(w, w.players[i]);
      const seasonsBal = await fhevm.debugger.decryptEuint(FhevmType.euint64, await w.token.confidentialBalanceOf(w.seasonsAddr));
      expect(sum + seasonsBal).to.eq(ENTRY * 3n * 4n); // all money is with players or the player season pool
    });

    it("failed deposit (insufficient confidential balance) is detected via verified decryption and refunds everyone", async () => {
      const r = await fundedRealm(2, [ENTRY * 3n, ENTRY / 2n]);
      expect(await confirmDeposit(w, r.realmId, 0, w.players[0])).to.eq(true);
      expect(await confirmDeposit(w, r.realmId, 1, w.players[0])).to.eq(false);
      expect((await w.realms.getRealm(r.realmId)).status).to.eq(6); // Cancelled
      await (await w.realms.connect(w.players[0]).claimRefund(r.realmId, 0)).wait();
      await (await w.realms.connect(w.players[1]).claimRefund(r.realmId, 1)).wait();
      expect(await balanceOf(w, w.players[0])).to.eq(ENTRY * 3n);
      expect(await balanceOf(w, w.players[1])).to.eq(ENTRY / 2n); // nothing was taken
      await expect(w.realms.connect(w.players[0]).claimRefund(r.realmId, 0)).to.be.revertedWithCustomError(
        w.realms,
        "AlreadyUsed",
      );
    });

    it("partial funding times out -> cancelFunding -> refunds; cannot cancel early", async () => {
      for (let i = 0; i < 3; i++) await fundAndOperator(w, w.players[i], ENTRY * 2n);
      const r = await signRoster(w, humans(3), ENTRY, { joinDeadline: (await now()) + 300 });
      await (await join(w, r, 0, w.players[0])).wait();
      await (await join(w, r, 1, w.players[1])).wait();
      await confirmDeposit(w, r.realmId, 0, w.players[0]);
      await expect(w.realms.cancelFunding(r.realmId)).to.be.revertedWithCustomError(w.realms, "BadState");
      await increase(400);
      await expect(join(w, r, 2, w.players[2])).to.be.revertedWithCustomError(w.realms, "Expired");
      await (await w.realms.connect(w.players[5]).cancelFunding(r.realmId)).wait();
      await (await w.realms.connect(w.players[0]).claimRefund(r.realmId, 0)).wait();
      await (await w.realms.connect(w.players[1]).claimRefund(r.realmId, 1)).wait(); // unconfirmed but real deposit
      await expect(w.realms.connect(w.players[2]).claimRefund(r.realmId, 2)).to.be.revertedWithCustomError(
        w.realms,
        "NotParticipant",
      );
      for (let i = 0; i < 3; i++) expect(await balanceOf(w, w.players[i])).to.eq(ENTRY * 2n);
    });

    it("no eligible human extracts -> full refunds, nothing to seasons (even if an NPC extracted)", async () => {
      const r = await fundedRealm(3);
      for (let i = 0; i < 3; i++) await confirmDeposit(w, r.realmId, i, w.players[0]);
      const events = packEvents([[2, 3, 0]]);
      const sig = await signReport(w, r.realmId, 0b1000, events);
      await (await w.realms.finalize(r.realmId, 0b1000, events, sig)).wait();
      const info = await w.realms.getRealm(r.realmId);
      expect(info.status).to.eq(5); // Refunding
      expect(info.arenaWinner).to.eq(3);
      for (let i = 0; i < 3; i++) await (await w.realms.connect(w.players[i]).claimRefund(r.realmId, i)).wait();
      for (let i = 0; i < 3; i++) expect(await balanceOf(w, w.players[i])).to.eq(ENTRY * 3n);
      const ledger = await w.realms.ledger();
      expect(ledger.seasonAllocated).to.eq(0n);
      expect(ledger.refundAllocated).to.eq(ledger.confirmedDeposits);
    });

    it("abandoning / losing never refunds when another funded human extracts", async () => {
      const r = await fundedRealm(2);
      await confirmDeposit(w, r.realmId, 0, w.players[0]);
      await confirmDeposit(w, r.realmId, 1, w.players[0]);
      const events = packEvents([[1, 1, 0]]); // slot 1 (abandoned, bot-controlled) was killed by slot 0
      const sig = await signReport(w, r.realmId, 0b00001, events);
      await (await w.realms.finalize(r.realmId, 0b00001, events, sig)).wait();
      const info = await w.realms.getRealm(r.realmId);
      expect(info.status).to.eq(4); // single eligible extractor => settled without decryption
      expect(info.prizeWinner).to.eq(0);
      await expect(w.realms.connect(w.players[1]).claimRefund(r.realmId, 1)).to.be.revertedWithCustomError(
        w.realms,
        "BadState",
      );
    });

    it("server disappears: stale active realm becomes refundable after the grace period", async () => {
      const r = await fundedRealm(2);
      await confirmDeposit(w, r.realmId, 0, w.players[0]);
      await confirmDeposit(w, r.realmId, 1, w.players[0]);
      await expect(w.realms.cancelStale(r.realmId)).to.be.revertedWithCustomError(w.realms, "BadState");
      await increase(240 + 30 * 60 + 5);
      await (await w.realms.cancelStale(r.realmId)).wait();
      await (await w.realms.connect(w.players[0]).claimRefund(r.realmId, 0)).wait();
      expect(await balanceOf(w, w.players[0])).to.eq(ENTRY * 3n);
    });

    it("rule changes never affect existing realms; owner has no path to escrowed funds", async () => {
      const r = await fundedRealm(2);
      await (await w.realms.setConfig(w.players[6].address, 9000, 500, 1n)).wait();
      await confirmDeposit(w, r.realmId, 0, w.players[0]);
      await confirmDeposit(w, r.realmId, 1, w.players[0]);
      const rules = await w.realms.getRules(r.realmId);
      expect(rules[0]).to.eq(8000);
      expect(rules[2]).to.eq(w.attestor.address); // old attestor still governs this realm
      await expect(w.realms.connect(w.players[0]).setConfig(w.players[0].address, 9000, 0, 1n)).to.be.reverted;
      const fns = w.realms.interface.fragments.filter((f) => f.type === "function").map((f: any) => f.name);
      for (const bad of ["withdraw", "sweep", "rescue", "emergencyWithdraw", "setFee"]) expect(fns).to.not.include(bad);
    });
  });
});
