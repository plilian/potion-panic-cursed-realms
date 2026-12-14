/**
 * Server-side chain bridge for verified (Sepolia + Zama) realms.
 *
 * What the server does:
 *   - authenticates wallets (Sign-In-With-Ethereum style message + nonce)
 *   - signs ATTESTATIONS of gameplay facts it is trusted to observe: the roster, "slot X may hex target Y /
 *     reached chest Z now", and the final kill/extraction log
 *   - reads Sepolia + the public-decryption relayer to learn verified outcomes (never trusts the client)
 *
 * What the server can NOT do (by construction):
 *   - decrypt enemy profiles, affinities, chest loot, scores (it has no ACL permission on them)
 *   - choose randomness or outcomes (computed by FHE on-chain)
 *   - move or redirect deposits (no such contract function exists)
 *   - send transactions: it holds no gas budget; players pay for everything they do
 *
 * Secrets: ATTESTOR_PRIVATE_KEY is read from the environment only and never logged or sent to clients.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  encodeAbiParameters,
  keccak256,
  toBytes,
  verifyMessage,
  getAddress,
  decodeEventLog,
  isAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

const here = path.dirname(fileURLToPath(import.meta.url));
const ABI = JSON.parse(fs.readFileSync(path.join(here, "abi.json"), "utf8"));
const REALMS_ABI = ABI.PotionPanicRealms;

const ROSTER_TYPEHASH = keccak256(
  toBytes(
    "PotionPanicRoster(uint256 chainId,address realms,bytes32 realmId,address[4] players,uint8 humanMask,uint64 entry,uint32 duration,uint40 joinDeadline)",
  ),
);
const ACTION_TYPEHASH = keccak256(
  toBytes("PotionPanicAction(uint256 chainId,address realms,bytes32 realmId,uint8 kind,uint8 slot,uint8 target,uint32 actionId,uint40 deadline)"),
);
const REPORT_TYPEHASH = keccak256(
  toBytes("PotionPanicReport(uint256 chainId,address realms,bytes32 realmId,uint8 extractedMask,bytes events)"),
);
export const KIND_HEX = 1;
export const KIND_CHEST = 2;
const ZERO = "0x0000000000000000000000000000000000000000";

export function loadChainConfig(env = process.env) {
  const deploymentFile = env.DEPLOYMENT_FILE || path.join(here, "..", "web", "config", "deployment.sepolia.json");
  let deployment = null;
  if (fs.existsSync(deploymentFile)) deployment = JSON.parse(fs.readFileSync(deploymentFile, "utf8"));
  const realms = env.REALMS_ADDRESS || deployment?.realms;
  const key = env.ATTESTOR_PRIVATE_KEY;
  const enabled = Boolean(realms && key && /^0x[0-9a-fA-F]{64}$/.test(key));
  return {
    enabled,
    reason: !realms ? "no PotionPanicRealms deployment configured" : !key ? "ATTESTOR_PRIVATE_KEY not set" : enabled ? null : "invalid attestor key",
    chainId: 11155111,
    realms: realms ? getAddress(realms) : null,
    seasons: env.SEASONS_ADDRESS || deployment?.seasons || null,
    token: env.TOKEN_ADDRESS || deployment?.token || null,
    realmsTx: env.REALMS_ADDRESS ? env.REALMS_DEPLOY_TX || null : deployment?.realmsTx || null, // where the proof page starts reading events
    realmsBlock: env.REALMS_ADDRESS ? Number(env.REALMS_DEPLOY_BLOCK) || null : Number(deployment?.realmsBlock) || null,
    rpcUrl: env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
    publicRpcUrl: env.PUBLIC_SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com",
    entry: BigInt(env.PRIZE_ENTRY_UNITS || 1_000_000), // 1.0 cUSDTMock (6 decimals): see docs/ECONOMY.md
    duration: Number(env.MATCH_SECONDS || 240),
    joinWindow: Number(env.JOIN_WINDOW_SECONDS || 240),
    attestorKey: key,
  };
}

export function createChainBridge(cfg = loadChainConfig()) {
  if (!cfg.enabled) {
    return { enabled: false, reason: cfg.reason, publicConfig: () => null };
  }
  const account = privateKeyToAccount(cfg.attestorKey);
  const client = createPublicClient({ chain: sepolia, transport: http(cfg.rpcUrl) });
  const nonces = new Map(); // nonceId -> { address, message, expires } (insertion order = oldest first)
  const sessions = new Map(); // token -> { address, expires }
  const MAX_NONCES = 10_000;
  const MAX_SESSIONS = 50_000;
  let lastSweep = 0;
  // expired nonces and sessions are dropped at most once a minute, when a new nonce is issued
  function sweep(now = Date.now()) {
    if (now - lastSweep < 60_000) return;
    lastSweep = now;
    for (const [k, v] of nonces) if (v.expires < now) nonces.delete(k);
    for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k);
  }
  const dropOldest = (map, max) => { while (map.size >= max) map.delete(map.keys().next().value); };
  let zamaSdk = null;

  async function sdk() {
    if (zamaSdk) return zamaSdk;
    const [{ ZamaSDK }, { node }, { createConfig }, chains] = await Promise.all([
      import("@zama-fhe/sdk"),
      import("@zama-fhe/sdk/node"),
      import("@zama-fhe/sdk/viem"),
      import("@zama-fhe/sdk/chains"),
    ]);
    const chain = { ...chains.sepolia, network: cfg.rpcUrl };
    // the SDK's viem config requires a wallet client; the attestor account is used only as a signer
    // placeholder (public decryption needs no signature and the server never sends transactions)
    const walletClient = createWalletClient({ account, chain: sepolia, transport: http(cfg.rpcUrl) });
    zamaSdk = new ZamaSDK(createConfig({ chains: [chain], publicClient: client, walletClient, relayers: { [chain.id]: node() } }));
    return zamaSdk;
  }

  // injectable clock (tests run on a chain whose time may differ from the wall clock)
  const nowSec = () => (cfg.now ? cfg.now() : Math.floor(Date.now() / 1000));
  const sign = (digest) => account.signMessage({ message: { raw: toBytes(digest) } });

  // ------------------------------------------------------------ auth (SIWE-style)
  function issueNonce(address, host = "potion-panic") {
    if (!isAddress(address)) throw new Error("invalid address");
    const nonceId = crypto.randomBytes(16).toString("hex");
    const issued = new Date().toISOString();
    sweep();
    dropOldest(nonces, MAX_NONCES);
    const message =
      `${host} wants you to sign in with your Ethereum account:\n${getAddress(address)}\n\n` +
      `Sign in to Potion Panic: Cursed Realms. This signature proves wallet ownership only; it costs nothing and cannot move funds.\n\n` +
      `URI: ${host}\nVersion: 1\nChain ID: ${cfg.chainId}\nNonce: ${nonceId}\nIssued At: ${issued}`;
    nonces.set(nonceId, { address: getAddress(address), message, expires: Date.now() + 5 * 60_000 });
    return { nonceId, message };
  }

  async function verifySignIn({ address, signature, nonceId }) {
    const n = nonces.get(nonceId);
    nonces.delete(nonceId); // single use
    if (!n || n.expires < Date.now()) throw new Error("sign-in expired, try again");
    if (getAddress(address) !== n.address) throw new Error("address mismatch");
    const ok = await verifyMessage({ address: n.address, message: n.message, signature });
    if (!ok) throw new Error("bad signature");
    const token = crypto.randomBytes(24).toString("hex");
    const expires = Date.now() + 12 * 3600_000;
    dropOldest(sessions, MAX_SESSIONS);
    sessions.set(token, { address: n.address, expires });
    return { token, address: n.address, expiresAt: expires };
  }

  function authAddress(token) {
    const s = token && sessions.get(token);
    if (!s) return null;
    if (s.expires < Date.now()) {
      sessions.delete(token);
      return null;
    }
    return s.address;
  }

  // ------------------------------------------------------------ attestations
  async function signRoster({ wallets, humanMask, entry = 0n, duration = cfg.duration }) {
    const realmId = `0x${crypto.randomBytes(32).toString("hex")}`;
    const players = [0, 1, 2, 3].map((i) => (wallets[i] ? getAddress(wallets[i]) : ZERO));
    const joinDeadline = nowSec() + cfg.joinWindow;
    const digest = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "uint256" },
          { type: "address" },
          { type: "bytes32" },
          { type: "address[4]" },
          { type: "uint8" },
          { type: "uint64" },
          { type: "uint32" },
          { type: "uint40" },
        ],
        [ROSTER_TYPEHASH, BigInt(cfg.chainId), cfg.realms, realmId, players, humanMask, BigInt(entry), duration, joinDeadline],
      ),
    );
    return { realmId, players, humanMask, entry: String(entry), duration, joinDeadline, sig: await sign(digest) };
  }

  async function signAction(realmId, kind, slot, target, actionId, ttl = 150) {
    const deadline = nowSec() + ttl;
    const digest = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "uint256" },
          { type: "address" },
          { type: "bytes32" },
          { type: "uint8" },
          { type: "uint8" },
          { type: "uint8" },
          { type: "uint32" },
          { type: "uint40" },
        ],
        [ACTION_TYPEHASH, BigInt(cfg.chainId), cfg.realms, realmId, kind, slot, target, actionId, deadline],
      ),
    );
    return { realmId, kind, slot, target, actionId, deadline, sig: await sign(digest) };
  }

  /** events: [[type, a, b], ...] (see PotionPanicRealms.finalize) */
  async function signReport(realmId, extractedMask, events) {
    const bytes = `0x${Buffer.from(events.flat().map((x) => x & 0xff)).toString("hex")}`;
    const digest = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }, { type: "uint8" }, { type: "bytes32" }],
        [REPORT_TYPEHASH, BigInt(cfg.chainId), cfg.realms, realmId, extractedMask, keccak256(bytes)],
      ),
    );
    return { realmId, extractedMask, events: bytes, sig: await sign(digest) };
  }

  // ------------------------------------------------------------ chain reads
  async function realmInfo(realmId) {
    const r = await client.readContract({ address: cfg.realms, abi: REALMS_ABI, functionName: "getRealm", args: [realmId] });
    return {
      status: Number(r[0]),
      humanMask: Number(r[1]),
      joinedMask: Number(r[2]),
      confirmedMask: Number(r[3]),
      extractedMask: Number(r[4]),
      prizeWinner: Number(r[5]),
      arenaWinner: Number(r[6]),
      entry: r[8],
      startedAt: Number(r[10]),
    };
  }

  /**
   * Verify a hex transaction the client reports: the receipt must come from our contract and contain a
   * HexCast event for exactly this realm/action/slot/target. The tier is then obtained by PUBLIC
   * decryption through the Zama relayer (KMS-signed). Client claims about outcomes are never used.
   */
  async function resolveHex({ realmId, actionId, slot, target, txHash }) {
    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error("hex tx reverted");
    let handle = null;
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== cfg.realms) continue;
      try {
        const ev = decodeEventLog({ abi: REALMS_ABI, data: log.data, topics: log.topics });
        if (
          ev.eventName === "HexCast" &&
          ev.args.realmId.toLowerCase() === realmId.toLowerCase() &&
          Number(ev.args.actionId) === actionId &&
          Number(ev.args.slot) === slot &&
          Number(ev.args.target) === target
        )
          handle = ev.args.resultHandle;
      } catch {}
    }
    if (!handle) throw new Error("no matching HexCast event in tx");
    const t0 = Date.now();
    let lastErr;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const out = await (await sdk()).decryption.decryptPublicValues([handle]);
        const value = Number(out.clearValues[handle]);
        console.log(new Date().toISOString(), "[chain] hex result decrypted in", Date.now() - t0, "ms after", attempt + 1, "tries");
        return { result: value, tier: value & 3, handle, decryptMs: Date.now() - t0, blockNumber: Number(receipt.blockNumber) };
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 1500 + attempt * 500));
      }
    }
    throw new Error(`public decryption unavailable: ${lastErr?.message || lastErr}`);
  }

  async function verifyChestTx({ realmId, slot, chestId, txHash }) {
    const receipt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
    if (receipt.status !== "success") return false;
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== cfg.realms) continue;
      try {
        const ev = decodeEventLog({ abi: REALMS_ABI, data: log.data, topics: log.topics });
        if (ev.eventName === "ChestOpened" && ev.args.realmId.toLowerCase() === realmId.toLowerCase() && Number(ev.args.slot) === slot && Number(ev.args.chestId) === chestId)
          return true;
      } catch {}
    }
    return false;
  }

  return {
    enabled: true,
    attestor: account.address,
    cfg,
    publicConfig: () => ({
      chainId: cfg.chainId,
      realms: cfg.realms,
      seasons: cfg.seasons,
      token: cfg.token,
      rpcUrl: cfg.publicRpcUrl,
      attestor: account.address,
      entry: String(cfg.entry),
      duration: cfg.duration,
      realmsTx: cfg.realmsTx,
      realmsBlock: cfg.realmsBlock,
    }),
    issueNonce,
    verifySignIn,
    authAddress,
    signRoster,
    signAction,
    signReport,
    realmInfo,
    resolveHex,
    verifyChestTx,
  };
}

/** Converts the engine's chain-ready report into the packed finalize() events (max 64). */
export function reportToEvents(report) {
  const evs = (report.chainEvents || []).map((e) => [e[0], e[1] < 0 ? 255 : e[1], e[2] < 0 ? 255 : e[2]]);
  return evs.slice(0, 64);
}
