import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import * as path from "path";
import { pathToFileURL } from "url";
import { BOSS, encryptSpell, now, publishFinal } from "./helpers";

// Native ESM import from CommonJS-compiled TypeScript (keeps `import()` from becoming `require()`).
const dynImport = new Function("p", "return import(p)") as (p: string) => Promise<any>;

/**
 * Cross-check: the attestations produced by the real game-server module (server/chain-bridge.mjs, viem)
 * are accepted by the contract, and tampered ones are rejected. This guards the server<->contract
 * signature format (typehashes, abi encoding, chain/contract domain, eth_sign prefix).
 */
describe("Server bridge attestations (server/chain-bridge.mjs) against PotionPanicRealms", function () {
  before(function () {
    if (!fhevm.isMock) this.skip();
  });

  it("roster, chest, hex and final report signed by the server are accepted; tampering is rejected", async () => {
    const [deployer, p0, p1] = await ethers.getSigners();
    const attestorKey = ethers.Wallet.createRandom().privateKey;
    const attestor = new ethers.Wallet(attestorKey);
    const token = await (await ethers.getContractFactory("TestConfidentialToken")).deploy();
    const realms = await (
      await ethers.getContractFactory("PotionPanicRealms")
    ).deploy(await token.getAddress(), attestor.address, 8000, 1500, 100_000_000n);
    const realmsAddr = await realms.getAddress();
    const { chainId } = await ethers.provider.getNetwork();

    const bridgeMod = await dynImport(pathToFileURL(path.join(__dirname, "..", "..", "server", "chain-bridge.mjs")).href);
    const cfg = bridgeMod.loadChainConfig({ REALMS_ADDRESS: realmsAddr, ATTESTOR_PRIVATE_KEY: attestorKey, DEPLOYMENT_FILE: "__none__" });
    cfg.chainId = Number(chainId);
    let chainNow = await now();
    cfg.now = () => chainNow;
    const bridge = bridgeMod.createChainBridge(cfg);
    expect(bridge.enabled).to.eq(true);
    expect(bridge.attestor).to.eq(attestor.address);

    // roster: 2 humans (slots 0, 1) + 3 NPC slots
    const roster = await bridge.signRoster({ wallets: [p0.address, p1.address], humanMask: 0b11, entry: 0n, duration: 240 });
    const tampered = { ...roster, humanMask: 0b111 };
    await expect(
      realms
        .connect(p0)
        .joinRealm(tampered.realmId, tampered.players, tampered.humanMask, 0, tampered.duration, tampered.joinDeadline, tampered.sig, 0, ethers.ZeroAddress, 0),
    ).to.be.reverted;
    for (const [slot, p] of [
      [0, p0],
      [1, p1],
    ] as const) {
      await (
        await realms
          .connect(p)
          .joinRealm(roster.realmId, roster.players, roster.humanMask, BigInt(roster.entry), roster.duration, roster.joinDeadline, roster.sig, slot, ethers.ZeroAddress, 0)
      ).wait();
    }
    chainNow = await now();

    // chest attestation (kind 2)
    const chest = await bridge.signAction(roster.realmId, bridgeMod.KIND_CHEST, 0, 4, 0x40000004);
    await expect(realms.connect(p1).openChest(roster.realmId, 1, 4, chest.actionId, chest.deadline, chest.sig)).to.be.reverted; // other slot
    await (await realms.connect(p0).openChest(roster.realmId, 0, 4, chest.actionId, chest.deadline, chest.sig)).wait();

    // hex attestation (kind 1) on the boss
    const hex = await bridge.signAction(roster.realmId, bridgeMod.KIND_HEX, 1, BOSS, 77);
    const enc = await encryptSpell({ realmsAddr } as any, p1.address, 2);
    await expect(
      realms.connect(p1).castHex(roster.realmId, 1, 2, hex.actionId, hex.deadline, hex.sig, enc.handles[0], enc.inputProof),
    ).to.be.reverted; // different target than attested
    const rc = await (await realms.connect(p1).castHex(roster.realmId, 1, BOSS, hex.actionId, hex.deadline, hex.sig, enc.handles[0], enc.inputProof)).wait();
    expect(rc!.status).to.eq(1);

    // final report built from engine chainEvents: NPC slot 3 killed by slot 0, slot 1 opened chest 7, boss slain by slot 1
    const events = bridgeMod.reportToEvents({ chainEvents: [[1, 3, 0], [2, 1, 7], [3, 1, 0]] });
    const report = await bridge.signReport(roster.realmId, 0b00011, events);
    await expect(realms.finalize(roster.realmId, 0b00111, report.events, report.sig)).to.be.reverted; // altered mask
    await (await realms.finalize(roster.realmId, report.extractedMask, report.events, report.sig)).wait();
    await publishFinal({ realms } as any, roster.realmId, deployer);
    const r = await realms.getRealm(roster.realmId);
    expect(Number(r[0])).to.eq(4); // Settled
    expect([0, 1]).to.include(Number(r[6])); // arena winner is one of the extractors
  });

  it("environment kills (-1 killer) map to 255 and at most 64 events are reported", async () => {
    const bridgeMod = await dynImport(pathToFileURL(path.join(__dirname, "..", "..", "server", "chain-bridge.mjs")).href);
    const evs = bridgeMod.reportToEvents({ chainEvents: [[1, 2, -1], ...Array.from({ length: 80 }, () => [2, 0, 1])] });
    expect(evs[0]).to.deep.eq([1, 2, 255]);
    expect(evs.length).to.eq(64);
  });
});
