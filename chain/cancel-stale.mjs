/**
 * Closes a realm that started but was never finalized (for example, the player closed the tab mid-match).
 *
 *   node cancel-stale.mjs <realmId>     (reads ../contracts/.env and ../web/config/deployment.sepolia.json)
 *
 * cancelStale() is permissionless once the match time plus FINALIZE_GRACE has passed. Deposits, if any,
 * become claimable refunds. Signs with the deployer key from contracts/.env (Sepolia only, never printed).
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
    .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
);
const dep = JSON.parse(fs.readFileSync(path.join(here, "..", "web", "config", "deployment.sepolia.json"), "utf8"));
const abi = JSON.parse(fs.readFileSync(path.join(here, "abi.json"), "utf8")).PotionPanicRealms;
const RPC = env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const realmId = process.argv[2];
if (!/^0x[0-9a-fA-F]{64}$/.test(realmId || "")) throw new Error("usage: node cancel-stale.mjs <realmId>");
const STATUS = ["None", "Funding", "Active", "Finalizing", "Settled", "Refunding", "Cancelled"];

const pc = createPublicClient({ chain: sepolia, transport: http(RPC) });
const R = { address: dep.realms, abi };
const before = await pc.readContract({ ...R, functionName: "getRealm", args: [realmId] });
console.log("status before:", STATUS[before[0]]);
const pk = env.DEPLOYER_PRIVATE_KEY.startsWith("0x") ? env.DEPLOYER_PRIVATE_KEY : "0x" + env.DEPLOYER_PRIVATE_KEY;
const account = privateKeyToAccount(pk);
await pc.simulateContract({ ...R, functionName: "cancelStale", args: [realmId], account }); // reverts here if not allowed
const wc = createWalletClient({ account, chain: sepolia, transport: http(RPC) });
const hash = await wc.writeContract({ ...R, functionName: "cancelStale", args: [realmId] });
console.log("tx:", hash);
const rc = await pc.waitForTransactionReceipt({ hash, timeout: 180000 });
console.log("receipt:", rc.status, "block", rc.blockNumber.toString(), "gas", rc.gasUsed.toString());
const after = await pc.readContract({ ...R, functionName: "getRealm", args: [realmId], blockNumber: rc.blockNumber });
console.log("status after:", STATUS[after[0]]);
