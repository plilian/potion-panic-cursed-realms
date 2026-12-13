/**
 * Refund path on Ethereum Sepolia: a funded realm whose funding never completed.
 *
 *   node refund-realm.mjs <realmId>     (reads ../contracts/.env and ../web/config/deployment.sepolia.json)
 *
 * After the join deadline anyone may call cancelFunding(); every player who deposited then pulls their own
 * encrypted deposit back with claimRefund() (they pay that gas). Uses the e2e test players' keys. Appends
 * the evidence (tx hashes, gas, ledger before/after) to ../docs/sepolia-refund.json. Nothing is simulated.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(
  fs.readFileSync(path.join(here, "..", "contracts", ".env"), "utf8").split(/\r?\n/)
    .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]),
);
const dep = JSON.parse(fs.readFileSync(path.join(here, "..", "web", "config", "deployment.sepolia.json"), "utf8"));
const ABI = JSON.parse(fs.readFileSync(path.join(here, "abi.json"), "utf8")).PotionPanicRealms;
const RPC = env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const pc = createPublicClient({ chain: sepolia, transport: http(RPC) });
const realmId = process.argv[2];
if (!/^0x[0-9a-fA-F]{64}$/.test(realmId || "")) throw new Error("usage: node refund-realm.mjs <realmId>");

const STATUS = ["None", "Funding", "Active", "Finalizing", "Settled", "Refunding", "Cancelled"];
let lastBlock = 0n;
const read = async (p) => {
  for (let i = 0; ; i++) {
    try { return await pc.readContract(lastBlock ? { ...p, blockNumber: lastBlock } : p); }
    catch (e) { if (i >= 30) throw e; await new Promise((r) => setTimeout(r, 2000)); }
  }
};
const evidence = { realmId, startedAt: new Date().toISOString(), steps: [] };
async function send(pk, label, functionName, args) {
  const account = privateKeyToAccount(pk);
  const wc = createWalletClient({ account, chain: sepolia, transport: http(RPC) });
  const t0 = Date.now();
  // the load-balanced public RPC may estimate gas on a node that has not seen our previous tx yet
  let hash;
  for (let i = 0; ; i++) {
    try { hash = await wc.writeContract({ chain: sepolia, account, address: dep.realms, abi: ABI, functionName, args }); break; }
    catch (e) { if (i >= 8 || !/reverted|BadState|NotParticipant/.test(String(e && e.message))) throw e; await new Promise((r) => setTimeout(r, 4000)); }
  }
  const r = await pc.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  if (r.blockNumber > lastBlock) lastBlock = r.blockNumber;
  const step = { label, hash, url: `https://sepolia.etherscan.io/tx/${hash}`, gasUsed: Number(r.gasUsed), confirmMs: Date.now() - t0 };
  evidence.steps.push(step);
  console.log(`  ✓ ${label.padEnd(30)} gas=${String(step.gasUsed).padStart(8)}  ${hash}`);
}

const ledger = async () => {
  try { return (await read({ address: dep.realms, abi: ABI, functionName: "ledger" })).map(String); } catch { return null; }
};
const st0 = await read({ address: dep.realms, abi: ABI, functionName: "getRealm", args: [realmId] });
console.log("realm status", STATUS[Number(st0[0])] || st0[0], "joinedMask", Number(st0[2]));
evidence.ledgerBefore = await ledger();
if (Number(st0[0]) === 1) await send(env.E2E_PLAYER_A_KEY, "cancelFunding (permissionless)", "cancelFunding", [realmId]);
else if (Number(st0[0]) === 2 || Number(st0[0]) === 3) await send(env.E2E_PLAYER_A_KEY, "cancelStale (permissionless)", "cancelStale", [realmId]);
const keys = { [privateKeyToAccount(env.E2E_PLAYER_A_KEY).address.toLowerCase()]: env.E2E_PLAYER_A_KEY, [privateKeyToAccount(env.E2E_PLAYER_B_KEY).address.toLowerCase()]: env.E2E_PLAYER_B_KEY };
const [players] = await read({ address: dep.realms, abi: ABI, functionName: "getPlayers", args: [realmId] });
for (let slot = 0; slot < 4; slot++) {
  if (!(Number(st0[2]) & (1 << slot))) continue;
  const pk = keys[String(players[slot]).toLowerCase()];
  if (!pk) { console.log(`  slot ${slot}: not a test wallet, skipped`); continue; }
  await send(pk, `claimRefund slot ${slot}`, "claimRefund", [realmId, slot]);
}
const st1 = await read({ address: dep.realms, abi: ABI, functionName: "getRealm", args: [realmId] });
evidence.statusAfter = STATUS[Number(st1[0])] || String(st1[0]);
evidence.ledgerAfter = await ledger();
evidence.finishedAt = new Date().toISOString();
const out = path.join(here, "..", "docs", "sepolia-refund.json");
const all = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : [];
all.push(evidence);
fs.writeFileSync(out, JSON.stringify(all, null, 2));
console.log("status after:", evidence.statusAfter, "· evidence →", path.relative(process.cwd(), out));
