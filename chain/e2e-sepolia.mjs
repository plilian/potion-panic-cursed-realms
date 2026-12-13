/**
 * End-to-end verified round on Ethereum Sepolia with the real Zama relayer.
 *
 *   node e2e-sepolia.mjs            (reads ../contracts/.env and ../web/config/deployment.sepolia.json)
 *
 * Plays one funded 2-human + 2-NPC realm through every on-chain step the game uses:
 * faucet/wrap -> operator -> join (+deposit +session key) -> verified deposits -> sealed chests ->
 * encrypted hex flasks (elites + Warden) -> private decryption of own loot -> signed final report
 * -> encrypted argmax -> KMS-verified winner publication -> prize claim -> session sweep.
 * Writes evidence (tx hashes, gas, latencies) to ../docs/sepolia-e2e.json. Nothing is simulated:
 * any failure throws.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  parseEther,
  formatEther,
  encodeAbiParameters,
  keccak256,
  toBytes,
  decodeEventLog,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ZamaSDK } from "@zama-fhe/sdk";
import { node } from "@zama-fhe/sdk/node";
import { createConfig } from "@zama-fhe/sdk/viem";
import { sepolia as zs } from "@zama-fhe/sdk/chains";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(
  fs
    .readFileSync(path.join(here, "..", "contracts", ".env"), "utf8")
    .split(/\r?\n/)
    .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]]),
);
const dep = JSON.parse(fs.readFileSync(path.join(here, "..", "web", "config", "deployment.sepolia.json"), "utf8"));
const ABI = JSON.parse(fs.readFileSync(path.join(here, "abi.json"), "utf8"));
const RPC = env.SEPOLIA_RPC_URL || zs.network;
const ENTRY = BigInt(process.env.E2E_ENTRY || 1_000_000);
const TOKEN_ABI = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function underlying() view returns (address)",
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function decimals() view returns (uint8)",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function mint(address to, uint256 amount)",
]);

const pc = createPublicClient({ chain: sepolia, transport: http(RPC) });
const chain = { ...zs, network: RPC };
const evidence = { network: "sepolia", contracts: dep, startedAt: new Date().toISOString(), steps: [], latencies: {} };

function wallet(pk) {
  const account = privateKeyToAccount(pk);
  const wc = createWalletClient({ account, chain: sepolia, transport: http(RPC) });
  const sdk = new ZamaSDK(createConfig({ chains: [chain], publicClient: pc, walletClient: wc, relayers: { [chain.id]: node() } }));
  return { account, wc, sdk, address: account.address };
}

// Public RPCs are load-balanced: a read right after a receipt can hit a node that has not seen that block yet
// (this returned a zero handle on the first live run). Reads therefore pin the latest receipt's block and retry.
let lastBlock = 0n;
async function read(params) {
  for (let i = 0; ; i++) {
    try {
      return await pc.readContract(lastBlock ? { ...params, blockNumber: lastBlock } : params);
    } catch (e) {
      if (i >= 30) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function send(who, label, params) {
  const t0 = Date.now();
  // Same load-balancing issue for writes: the pre-send gas estimate can run on a node that is behind the block
  // our last receipt is in. A failed estimate spends nothing, so wait for the node and retry (bounded).
  let hash;
  for (let i = 0; ; i++) {
    try {
      hash = await who.wc.writeContract({ chain: sepolia, account: who.account, ...params });
      break;
    } catch (e) {
      const stale = /reverted|BadState|NotParticipant/.test(String(e && (e.shortMessage || e.message)));
      if (!stale || i >= 8) throw e;
      console.log(`    (gas estimate for ${label} hit a lagging RPC node, retrying)`);
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
  const receipt = await pc.waitForTransactionReceipt({ hash, timeout: 300_000 });
  const ms = Date.now() - t0;
  if (receipt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  if (receipt.blockNumber > lastBlock) lastBlock = receipt.blockNumber;
  const step = { label, hash, url: `https://sepolia.etherscan.io/tx/${hash}`, gasUsed: Number(receipt.gasUsed), confirmMs: ms, block: Number(receipt.blockNumber) };
  evidence.steps.push(step);
  console.log(`  ✓ ${label.padEnd(44)} gas=${String(step.gasUsed).padStart(9)}  ${(ms / 1000).toFixed(1)}s  ${hash}`);
  return receipt;
}

const sign = (attestor, digest) => attestor.signMessage({ message: { raw: toBytes(digest) } });
const T = {
  roster: keccak256(toBytes("PotionPanicRoster(uint256 chainId,address realms,bytes32 realmId,address[4] players,uint8 humanMask,uint64 entry,uint32 duration,uint40 joinDeadline)")),
  action: keccak256(toBytes("PotionPanicAction(uint256 chainId,address realms,bytes32 realmId,uint8 kind,uint8 slot,uint8 target,uint32 actionId,uint40 deadline)")),
  report: keccak256(toBytes("PotionPanicReport(uint256 chainId,address realms,bytes32 realmId,uint8 extractedMask,bytes events)")),
};
let nextAction = Math.floor(Date.now() / 1000) % 1_000_000;

async function attest(attestor, realmId, kind, slot, target) {
  const actionId = nextAction++;
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const digest = keccak256(
    encodeAbiParameters(
      ["bytes32", "uint256", "address", "bytes32", "uint8", "uint8", "uint8", "uint32", "uint40"].map((type) => ({ type })),
      [T.action, 11155111n, dep.realms, realmId, kind, slot, target, actionId, deadline],
    ),
  );
  return { actionId, deadline, sig: await sign(attestor, digest) };
}

async function publicDecrypt(sdk, handles, label) {
  const t0 = Date.now();
  for (let i = 0; i < 30; i++) {
    try {
      const out = await sdk.decryption.decryptPublicValues(handles);
      const ms = Date.now() - t0;
      (evidence.latencies[label] ||= []).push(ms);
      console.log(`    · public decryption (${label}) ${(ms / 1000).toFixed(1)}s`);
      return out;
    } catch (e) {
      if (i === 29) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

let sweepLater = null; // returns leftover session gas to the owners; set once session keys exist
async function main() {
  const deployer = wallet(env.DEPLOYER_PRIVATE_KEY);
  const attestor = privateKeyToAccount(env.ATTESTOR_PRIVATE_KEY);
  if (attestor.address.toLowerCase() !== dep.attestor.toLowerCase()) throw new Error("attestor key does not match deployment");
  const A = wallet(env.E2E_PLAYER_A_KEY);
  const B = wallet(env.E2E_PLAYER_B_KEY);
  console.log("Realms", dep.realms, "token", dep.token);

  // 0. gas for the two test players (from the deployer; testnet only)
  for (const p of [A, B]) {
    const bal = await pc.getBalance({ address: p.address });
    if (bal < parseEther("0.004")) {
      const hash = await deployer.wc.sendTransaction({ chain: sepolia, account: deployer.account, to: p.address, value: parseEther("0.006") });
      await pc.waitForTransactionReceipt({ hash });
      console.log(`  funded ${p.address} with 0.006 SepoliaETH (${hash})`);
    }
  }

  // 1. test tokens: public mint of the official mock underlying, wrap into cUSDTMock, operator approval
  const underlying = await read({ address: dep.token, abi: TOKEN_ABI, functionName: "underlying" });
  for (const [name, p] of [["A", A], ["B", B]]) {
    const amount = ENTRY * 3n;
    await send(p, `${name}: mint mock USDT (public faucet)`, { address: underlying, abi: ERC20_ABI, functionName: "mint", args: [p.address, amount] });
    await send(p, `${name}: approve wrapper`, { address: underlying, abi: ERC20_ABI, functionName: "approve", args: [dep.token, amount] });
    await send(p, `${name}: wrap into cUSDTMock (ERC-7984)`, { address: dep.token, abi: TOKEN_ABI, functionName: "wrap", args: [p.address, amount] });
    if (!(await read({ address: dep.token, abi: TOKEN_ABI, functionName: "isOperator", args: [p.address, dep.realms] })))
      await send(p, `${name}: setOperator(realms, 7d)`, { address: dep.token, abi: TOKEN_ABI, functionName: "setOperator", args: [dep.realms, Math.floor(Date.now() / 1000) + 7 * 86400] });
  }

  // 2. server-signed roster: slots 0,1 humans; 2,3 NPCs
  const realmId = `0x${crypto.randomBytes(32).toString("hex")}`;
  const players = [A.address, B.address, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000"];
  const humanMask = 0b11;
  const duration = 240;
  const joinDeadline = Math.floor(Date.now() / 1000) + 1800;
  const rosterDigest = keccak256(
    encodeAbiParameters(
      ["bytes32", "uint256", "address", "bytes32", "address[4]", "uint8", "uint64", "uint32", "uint40"].map((type) => ({ type })),
      [T.roster, 11155111n, dep.realms, realmId, players, humanMask, ENTRY, duration, joinDeadline],
    ),
  );
  const rosterSig = await sign(attestor, rosterDigest);
  evidence.realmId = realmId;
  console.log("Realm", realmId);

  // 3. join + deposit + session key (one wallet confirmation per player in the real UI)
  const sessions = {};
  sweepLater = async () => {
    for (const [slot, owner] of [[0, A], [1, B]]) {
      const s = sessions[slot];
      if (!s) continue;
      const b = await pc.getBalance({ address: s.address });
      const gp = (await pc.getGasPrice()) * 2n + 1n;
      if (b > gp * 21000n) {
        const hash = await s.wc.sendTransaction({ chain: sepolia, account: s.account, to: owner.address, value: b - gp * 21000n, gas: 21000n, gasPrice: gp });
        await pc.waitForTransactionReceipt({ hash });
        console.log(`  swept ${formatEther(b - gp * 21000n)} ETH from session ${slot} back to its owner`);
      }
    }
  };
  for (const [slot, p, name] of [[0, A, "A"], [1, B, "B"]]) {
    const sk = generatePrivateKey();
    sessions[slot] = wallet(sk);
    await send(p, `${name}: joinRealm (+deposit +session key)`, {
      address: dep.realms,
      abi: ABI.PotionPanicRealms,
      functionName: "joinRealm",
      args: [realmId, players, humanMask, ENTRY, duration, joinDeadline, rosterSig, slot, sessions[slot].address, Math.floor(Date.now() / 1000) + 3600],
      value: parseEther("0.0025"),
    });
  }

  // 4. verify deposits with KMS-signed public decryption (anyone can relay; here session keys pay)
  for (const slot of [0, 1]) {
    const h = await read({ address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "depositOkHandle", args: [realmId, slot] });
    const out = await publicDecrypt(sessions[0].sdk, [h], "depositOk");
    const ok = Boolean(out.clearValues[h]);
    if (!ok) throw new Error(`deposit ${slot} failed`);
    await send(sessions[0], `confirmDeposit #${slot} (KMS proof)`, { address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "confirmDeposit", args: [realmId, slot, ok, out.decryptionProof] });
  }
  const st = await read({ address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "getRealm", args: [realmId] });
  if (Number(st[0]) !== 2) throw new Error("realm not active");
  console.log("  realm ACTIVE at", Number(st[10]));

  // 5. sealed chests (session keys, server attestations)
  for (const [slot, chest] of [[0, 0], [0, 1], [1, 2]]) {
    const att = await attest(attestor, realmId, 2, slot, chest);
    await send(sessions[slot], `slot ${slot}: openChest ${chest} (encrypted loot)`, { address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "openChest", args: [realmId, slot, chest, att.actionId, att.deadline, att.sig] });
  }

  // 6. encrypted hex flasks (element only): A -> elite 6, B -> the Warden, A -> elite 7
  const hexes = [];
  for (const [slot, target, element] of [[0, 5, 1], [1, 4, 3], [0, 6, 0]]) {
    const s = sessions[slot];
    const att = await attest(attestor, realmId, 1, slot, target);
    const t0 = Date.now();
    const enc = await s.sdk.encrypt({ values: [{ value: BigInt(element), type: "euint8" }], contractAddress: dep.realms, userAddress: s.address });
    const encMs = Date.now() - t0;
    (evidence.latencies.encrypt ||= []).push(encMs);
    console.log(`    · input encryption + proof ${(encMs / 1000).toFixed(1)}s`);
    const rc = await send(s, `slot ${slot}: castHex -> target ${target} (encrypted)`, {
      address: dep.realms,
      abi: ABI.PotionPanicRealms,
      functionName: "castHex",
      args: [realmId, slot, target, att.actionId, att.deadline, att.sig, enc.encryptedValues[0], enc.inputProof],
    });
    let handle;
    for (const log of rc.logs) {
      try {
        const ev = decodeEventLog({ abi: ABI.PotionPanicRealms, data: log.data, topics: log.topics });
        if (ev.eventName === "HexCast") handle = ev.args.resultHandle;
      } catch {}
    }
    const out = await publicDecrypt(s.sdk, [handle], "hexResult");
    const v = Number(out.clearValues[handle]);
    const tierName = ["RESISTED", "NORMAL", "CRITICAL", "WARD SHATTERED"][v & 3];
    hexes.push({ slot, target, tier: tierName, published: v, totalMs: Date.now() - t0 });
    console.log(`    → outcome: ${tierName} (only the tier is public; end-to-end ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }
  evidence.hexes = hexes;

  // 7. private decryption of own secrets with the session key (no wallet pop-up)
  const carriedH = await read({ address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "carriedHandle", args: [realmId, 0] });
  const t0 = Date.now();
  const mine = await sessions[0].sdk.decryption.decryptValues([{ encryptedValue: carriedH, contractAddress: dep.realms }]);
  evidence.latencies.userDecrypt = [Date.now() - t0];
  console.log(`    · user decryption (session key) ${((Date.now() - t0) / 1000).toFixed(1)}s: A carries ${mine[carriedH]} essence (visible only to A)`);
  evidence.playerAPrivateView = "decrypted locally by player A only (values not published)";

  // 8. signed final report: NPC 3 opened chest 3; B slew the boss; A, B, NPC3 extracted
  const events = [2, 3, 3, 3, 1, 0];
  const evBytes = `0x${Buffer.from(events).toString("hex")}`;
  const extractedMask = 0b01011;
  const repDigest = keccak256(
    encodeAbiParameters(
      ["bytes32", "uint256", "address", "bytes32", "uint8", "bytes32"].map((type) => ({ type })),
      [T.report, 11155111n, dep.realms, realmId, extractedMask, keccak256(evBytes)],
    ),
  );
  const repSig = await sign(attestor, repDigest);
  await send(sessions[1], "finalize (encrypted argmax: prize + arena)", { address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "finalize", args: [realmId, extractedMask, evBytes, repSig] });

  // 9. publish verified winners
  const [prizeH, arenaH] = await read({ address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "winnerHandles", args: [realmId] });
  const handles = [prizeH, arenaH].filter((h) => !/^0x0+$/.test(h));
  const out = await publicDecrypt(sessions[1].sdk, handles, "winners");
  const prize = /^0x0+$/.test(prizeH) ? 0 : Number(out.clearValues[prizeH]);
  const arena = /^0x0+$/.test(arenaH) ? 0 : Number(out.clearValues[arenaH]);
  await send(sessions[1], "publishResults (KMS-verified winners)", { address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "publishResults", args: [realmId, prize, arena, out.decryptionProof] });
  const fin = await read({ address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "getRealm", args: [realmId] });
  evidence.result = { status: Number(fin[0]), prizeWinnerSlot: Number(fin[5]), arenaWinnerSlot: Number(fin[6]), prizeAmount: String(fin[9]) };
  console.log("  settled:", evidence.result);

  // 10. prize claim by the winner (main wallet)
  // the winner decrypts their own balance before and after the claim: the difference must equal the prize
  // (test wallets are reused across runs, so the absolute balance is not meaningful)
  const winner = Number(fin[5]) === 0 ? A : B;
  const myBalance = async () => {
    // right after a transfer the relayer may not see the new balance permission yet: wait and retry
    for (let tries = 0; ; tries++) {
      const h = await read({ address: dep.token, abi: TOKEN_ABI, functionName: "confidentialBalanceOf", args: [winner.address] });
      try {
        return BigInt((await winner.sdk.decryption.decryptValues([{ encryptedValue: h, contractAddress: dep.token }]))[h]);
      } catch (e) {
        if (tries >= 8 || !/NOT_ENTITLED|not authorized|not entitled/i.test(String(e?.code || e?.message || e))) throw e;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  };
  const before = await myBalance();
  await send(winner, "claimPrize (confidential transfer)", { address: dep.realms, abi: ABI.PotionPanicRealms, functionName: "claimPrize", args: [realmId] });
  const after = await myBalance();
  console.log(`  winner balance change (decrypted by the winner only): +${Number(after - before) / 1e6} cUSDTMock`);
  evidence.winnerBalanceCheck = { prize: String(fin[9]), received: String(after - before), ok: after - before === BigInt(fin[9]) };
  if (after - before !== BigInt(fin[9])) throw new Error("claimed amount does not match the published prize");

  // 11. return unused session budgets
  await sweepLater();
  sweepLater = null;
  evidence.finishedAt = new Date().toISOString();
  fs.writeFileSync(path.join(here, "..", "docs", "sepolia-e2e.json"), JSON.stringify(evidence, null, 2));
  console.log("Evidence written to docs/sepolia-e2e.json");
  process.exit(0);
}

main().catch(async (e) => {
  evidence.error = String(e?.message || e);
  // never strand session gas: return it even when a later step failed
  if (sweepLater) { try { await sweepLater(); } catch (err) { console.error("session sweep failed:", err?.message || err); } }
  fs.writeFileSync(path.join(here, "..", "docs", "sepolia-e2e.failed.json"), JSON.stringify(evidence, null, 2));
  console.error("E2E FAILED:", e);
  process.exit(1);
});
