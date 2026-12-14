/**
 * Potion Panic: browser chain adapter (Sepolia + Zama Protocol).
 *
 * Bundled by Vite into web/chain/adapter.js and exposed as `window.PotionChain`.
 * Everything here is REAL: no mock results, no fabricated hashes. Every function either returns
 * data read from Sepolia / the Zama relayer, or throws.
 *
 * Wallet model
 *  - Main wallet (MetaMask or any EIP-1193 wallet): identity, sign-in, explicit consent to join a realm
 *    (one transaction that also deposits the entry for prize matches and funds the session budget),
 *    prize/refund/season claims, token faucet/wrapping/operator approval.
 *  - Session key: generated in this tab, kept in sessionStorage only, registered on-chain by joinRealm
 *    with an expiry, a 64-action cap and binding to ONE realm. It can only call gameplay functions of
 *    PotionPanicRealms for that realm (the contract enforces it). It never holds tokens and is never
 *    an ERC-7984 operator. Leftover gas budget is swept back to the main wallet.
 */
import { createPublicClient, createWalletClient, custom, fallback, http, getAddress, formatEther, parseEther, parseAbi, decodeEventLog } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { ZamaSDK } from "@zama-fhe/sdk";
import { web } from "@zama-fhe/sdk/web";
import { createConfig } from "@zama-fhe/sdk/viem";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import ABIS from "./abi.json";

/**
 * Public RPCs are load-balanced: a read right after a receipt can reach a node that has not seen that block
 * yet and return stale state (an all-zero handle on the first live Sepolia run). Once a receipt was seen,
 * reads go to the newer of that block and the chain head (so other players' changes stay visible; viem
 * caches the head for a few seconds), and are retried while a lagging node does not have that block yet.
 */
function freshReads(pc) {
  let lastBlock = 0n;
  const read = pc.readContract.bind(pc), wait = pc.waitForTransactionReceipt.bind(pc), head = pc.getBlockNumber.bind(pc);
  return Object.assign(Object.create(pc), {
    async waitForTransactionReceipt(args) {
      const r = await wait(args);
      if (r && r.blockNumber > lastBlock) lastBlock = r.blockNumber;
      return r;
    },
    async readContract(params) {
      for (let i = 0; ; i++) {
        try {
          if (!lastBlock || params.blockNumber != null || params.blockTag != null) return await read(params);
          let at = lastBlock;
          try {
            const h = await head();
            if (h > at) at = h;
          } catch {}
          return await read({ ...params, blockNumber: at });
        } catch (e) {
          if (i >= 20) throw e;
          await new Promise((res) => setTimeout(res, 1500));
        }
      }
    },
  });
}

const REALMS_ABI = ABIS.PotionPanicRealms;
const SEASONS_ABI = ABIS.PotionPanicSeasons;
const TOKEN_ABI = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
  "function underlying() view returns (address)",
  "function wrap(address to, uint256 amount) returns (bytes32)",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function mint(address to, uint256 amount)",
]);
const SEPOLIA_HEX = "0xaa36a7";
const ZERO = "0x0000000000000000000000000000000000000000";
const isZeroHex = (h) => !h || /^0x0+$/.test(h);
const STATUS = ["None", "Funding", "Active", "Finalizing", "Settled", "Refunding", "Cancelled"];

const state = {
  cfg: null,
  publicClient: null,
  walletClient: null,
  account: null,
  sdk: null, // main-wallet SDK (permit signing pops the wallet once)
  listeners: new Set(),
  sessions: {}, // realmId -> { account, walletClient, sdk }
  log: [], // real tx evidence for the judge panel
};

function emit(type, data) {
  for (const fn of state.listeners) {
    try {
      fn(type, data);
    } catch {}
  }
}
/** The realm a PotionPanicRealms call is about (its first argument), so the page files the tx under it. */
function realmOf(params, address) {
  return state.cfg && (address || params.address) === state.cfg.realms && params.args ? params.args[0] : undefined;
}
function record(kind, hash, extra = {}) {
  const entry = { kind, hash, url: `https://sepolia.etherscan.io/tx/${hash}`, t: Date.now(), ...extra };
  state.log.unshift(entry);
  state.log = state.log.slice(0, 60);
  emit("tx", entry);
  return entry;
}

async function loadConfig() {
  if (state.cfg) return state.cfg;
  const res = await fetch("/api/chain/config", { cache: "no-store" });
  if (!res.ok) throw new Error("Verified mode is not configured on this server (no Sepolia deployment).");
  const cfg = await res.json();
  if (!cfg.realms || !cfg.token) throw new Error("Server has no contract addresses configured.");
  state.cfg = cfg;
  state.publicClient = freshReads(createPublicClient({ chain: sepolia, transport: http(cfg.rpcUrl || zamaSepolia.network) }));
  return cfg;
}

/**
 * Where the On-chain proof page reads its history. Most free Sepolia RPCs no longer serve old logs: publicnode
 * keeps about the last 10,000 blocks ("pruned history unavailable" before that), drpc and 1rpc cap one query at
 * 100 and 50 blocks. Tenderly's public gateway still returns the whole history in one call, so it comes first and
 * the configured RPC stays as the backup. A server can name its own with `historyRpcUrl` in the chain config.
 */
const HISTORY_RPC = "https://sepolia.gateway.tenderly.co";
function historyClient() {
  if (!state.historyClient) {
    const urls = [...new Set([state.cfg.historyRpcUrl || HISTORY_RPC, state.cfg.rpcUrl || zamaSepolia.network])];
    state.historyClient = createPublicClient({ chain: sepolia, transport: fallback(urls.map((u) => http(u, { retryCount: 1 }))) });
  }
  return state.historyClient;
}

function fheChain() {
  return { ...zamaSepolia, network: state.cfg.rpcUrl || zamaSepolia.network };
}

function makeSdk(walletClient) {
  return new ZamaSDK(
    createConfig({
      chains: [fheChain()],
      publicClient: state.publicClient,
      walletClient,
      relayers: { [zamaSepolia.id]: web() },
    }),
  );
}

// ------------------------------------------------------------------ wallet

async function ensureSepolia() {
  const id = await window.ethereum.request({ method: "eth_chainId" });
  if (id === SEPOLIA_HEX) return;
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA_HEX }] });
  } catch (e) {
    if (e && e.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: SEPOLIA_HEX,
            chainName: "Sepolia",
            nativeCurrency: { name: "Sepolia ETH", symbol: "SepoliaETH", decimals: 18 },
            rpcUrls: [state.cfg.rpcUrl || zamaSepolia.network],
            blockExplorerUrls: ["https://sepolia.etherscan.io"],
          },
        ],
      });
    } else throw new Error("Please switch your wallet to the Sepolia test network.");
  }
}

async function connect() {
  await loadConfig();
  if (!window.ethereum) throw new Error("No EVM wallet found. Install MetaMask (or any EIP-1193 wallet) to play verified matches.");
  const [addr] = await window.ethereum.request({ method: "eth_requestAccounts" });
  await ensureSepolia();
  state.account = getAddress(addr);
  state.walletClient = createWalletClient({ account: state.account, chain: sepolia, transport: custom(window.ethereum) });
  state.sdk = makeSdk(state.walletClient);
  if (!state._bound) {
    state._bound = true;
    window.ethereum.on?.("accountsChanged", (accs) => {
      state.account = accs && accs[0] ? getAddress(accs[0]) : null;
      state.walletClient = state.account
        ? createWalletClient({ account: state.account, chain: sepolia, transport: custom(window.ethereum) })
        : null;
      state.sdk = state.walletClient ? makeSdk(state.walletClient) : null;
      emit("account", state.account);
    });
    window.ethereum.on?.("chainChanged", (id) => emit("chain", id));
  }
  emit("account", state.account);
  return state.account;
}

/** Sign-in with Ethereum: the server issues a nonce, the wallet signs a human-readable message. */
async function signIn() {
  if (!state.account) await connect();
  const n = await (await fetch("/api/auth/nonce", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: state.account }) })).json();
  if (!n.message) throw new Error(n.error || "Could not start sign-in");
  const signature = await window.ethereum.request({ method: "personal_sign", params: [n.message, state.account] });
  const res = await fetch("/api/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: state.account, signature, nonceId: n.nonceId }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error || "Sign-in rejected");
  state.auth = j; // { token, address, expiresAt }
  emit("auth", j);
  return j;
}

async function chainOk() {
  if (!window.ethereum) return false;
  return (await window.ethereum.request({ method: "eth_chainId" })) === SEPOLIA_HEX;
}

// ------------------------------------------------------------------ balances & tokens

async function balances() {
  await loadConfig();
  if (!state.account) throw new Error("Wallet not connected");
  const pc = state.publicClient;
  const [eth, decimals, symbol, underlying, operatorOk] = await Promise.all([
    pc.getBalance({ address: state.account }),
    pc.readContract({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "decimals" }),
    pc.readContract({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "symbol" }),
    pc.readContract({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "underlying" }).catch(() => null),
    pc.readContract({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "isOperator", args: [state.account, state.cfg.realms] }),
  ]);
  let underlyingBalance = null;
  if (underlying) underlyingBalance = await pc.readContract({ address: underlying, abi: ERC20_ABI, functionName: "balanceOf", args: [state.account] });
  return { eth, ethText: formatEther(eth), decimals: Number(decimals), symbol, underlying, underlyingBalance, operatorOk };
}

/** Decrypts the caller's own confidential token balance (wallet signs an EIP-712 permit once). */
async function confidentialBalance() {
  await loadConfig();
  const handle = await state.publicClient.readContract({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "confidentialBalanceOf", args: [state.account] });
  if (/^0x0+$/.test(handle)) return 0n;
  const out = await state.sdk.decryption.decryptValues([{ encryptedValue: handle, contractAddress: state.cfg.token }]);
  return BigInt(out[handle]);
}

async function sendMain(params, kind) {
  if (!(await chainOk())) await ensureSepolia();
  // txStage lets the page say what is happening: waiting for the wallet, sent, confirmed
  emit("txStage", { kind, stage: "wallet" });
  const hash = await state.walletClient.writeContract({ account: state.account, chain: sepolia, ...params });
  const realmId = realmOf(params);
  record(kind, hash, { pending: true, realmId });
  emit("txStage", { kind, stage: "sent", hash });
  const receipt = await state.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    emit("txFailed", { kind, hash, realmId });
    throw new Error(`${kind} reverted (${hash})`);
  }
  emit("txStage", { kind, stage: "confirmed", hash });
  emit("txConfirmed", { kind, hash, gasUsed: receipt.gasUsed });
  return { hash, receipt };
}

/** Testnet only: mint the official mock underlying (public mint) and wrap it into the confidential token. */
async function getTestTokens(whole = 10n) {
  const b = await balances();
  if (!b.underlying) throw new Error("This token has no public test faucet.");
  const units = whole * 10n ** BigInt(await state.publicClient.readContract({ address: b.underlying, abi: ERC20_ABI, functionName: "decimals" }));
  await sendMain({ address: b.underlying, abi: ERC20_ABI, functionName: "mint", args: [state.account, units] }, "Mint test USDT (mock)");
  const allowance = await state.publicClient.readContract({ address: b.underlying, abi: ERC20_ABI, functionName: "allowance", args: [state.account, state.cfg.token] });
  if (allowance < units) await sendMain({ address: b.underlying, abi: ERC20_ABI, functionName: "approve", args: [state.cfg.token, units] }, "Approve wrapper");
  await sendMain({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "wrap", args: [state.account, units] }, "Wrap into confidential token");
}

/** Lets PotionPanicRealms pull exactly the entry of realms you explicitly join (ERC-7984 operator, time-limited). */
async function ensureOperator(days = 7) {
  const ok = await state.publicClient.readContract({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "isOperator", args: [state.account, state.cfg.realms] });
  if (ok) return null;
  const until = Math.floor(Date.now() / 1000) + days * 86400;
  return sendMain({ address: state.cfg.token, abi: TOKEN_ABI, functionName: "setOperator", args: [state.cfg.realms, until] }, "Approve realm escrow (operator)");
}

// ------------------------------------------------------------------ sessions

function sessionStoreKey(realmId) {
  return `pp.session.${state.cfg.realms}.${realmId}`;
}

function loadSession(realmId) {
  if (state.sessions[realmId]) return state.sessions[realmId];
  const pk = sessionStorage.getItem(sessionStoreKey(realmId));
  if (!pk) return null;
  return bindSession(realmId, pk);
}

function bindSession(realmId, pk) {
  const account = privateKeyToAccount(pk);
  const walletClient = createWalletClient({ account, chain: sepolia, transport: http(state.cfg.rpcUrl || zamaSepolia.network) });
  // the SDK (with its encryption workers) is made only when this key first encrypts or decrypts
  let sdk = null;
  const s = {
    account,
    walletClient,
    realmId,
    get sdk() {
      return sdk || (sdk = makeSdk(walletClient));
    },
    close() {
      if (sdk) {
        try {
          sdk.terminate();
        } catch {}
      }
      sdk = null;
    },
  };
  state.sessions[realmId] = s;
  return s;
}

function newSession(realmId) {
  const old = state.sessions[realmId];
  if (old) old.close();
  const pk = generatePrivateKey();
  sessionStorage.setItem(sessionStoreKey(realmId), pk); // tab-scoped; never sent anywhere
  return bindSession(realmId, pk);
}

/** Frees a session key's SDK workers once its job is done; the key itself stays in sessionStorage. */
function closeSession(realmId, s) {
  s.close();
  if (state.sessions[realmId] === s) delete state.sessions[realmId];
}

/** True when this key is already registered on chain for someone or something else (keys are first come,
 *  first served), so joinRealm would revert with BadArgument. */
async function sessionTaken(s, realmId) {
  const [owner, boundRealm] = await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "sessions", args: [s.account.address] });
  if (isZeroHex(owner)) return false;
  return !(state.account && getAddress(owner) === state.account && String(boundRealm).toLowerCase() === String(realmId).toLowerCase());
}

/** Whether this realm's session key holds enough test ETH for about `gas` at the current fee. */
/**
 * Gas money for one match's session key: a long match (about 30 M gas: flasks, chests, finalize and publish)
 * at three times today's fee, at least 0.003 and at most 0.02 Sepolia ETH, rounded up to 0.001. Whatever the
 * key does not use goes back to the player's wallet after the match.
 */
async function sessionBudget() {
  await loadConfig();
  let wei = parseEther("0.003");
  try {
    const f = await state.publicClient.estimateFeesPerGas();
    const want = 30_000_000n * f.maxFeePerGas * 3n;
    if (want > wei) wei = want;
  } catch {
    wei = parseEther("0.02"); // no fee reading: take the old, safe amount
  }
  const max = parseEther("0.02");
  if (wei > max) wei = max;
  const step = parseEther("0.001");
  wei = ((wei + step - 1n) / step) * step;
  return formatEther(wei);
}

async function sessionCanPay(realmId, gas = 3_000_000n) {
  await loadConfig();
  const s = loadSession(realmId);
  if (!s) return { ok: false, reason: "no-session" };
  const [balance, fees] = await Promise.all([state.publicClient.getBalance({ address: s.account.address }), state.publicClient.estimateFeesPerGas()]);
  const need = BigInt(gas) * fees.maxFeePerGas;
  return { ok: balance >= need, balance, need, reason: balance >= need ? null : "low" };
}

async function sendSession(realmId, params, kind) {
  const s = loadSession(realmId);
  if (!s) throw new Error("No session key for this realm in this tab");
  // The gas estimate can reach a load-balanced RPC node that is behind our last receipt (seen live on Sepolia:
  // "BadState" right after the realm turned Active). A failed estimate costs nothing: wait and retry, bounded.
  // One session key, many actions (chests, hexes, finalize) that can fire in the same second. Sending them in
  // parallel let two of them take the same nonce, and the node rejected one (seen live on Sepolia). So the key
  // sends one at a time, in order, with its own nonce counter. Only the sending is queued, not the confirmation.
  const prev = s.queue || Promise.resolve();
  let release;
  s.queue = new Promise((r) => (release = r));
  await prev;
  let hash;
  try {
    for (let i = 0; ; i++) {
      let nonce;
      try {
        // a load-balanced RPC node can still report the old count right after our last send: never go below ours
        const chainNonce = await state.publicClient.getTransactionCount({ address: s.account.address, blockTag: "pending" });
        nonce = Math.max(chainNonce, s.nextNonce || 0);
        hash = await s.walletClient.writeContract({ chain: sepolia, account: s.account, address: state.cfg.realms, abi: REALMS_ABI, nonce, ...params });
        s.nextNonce = nonce + 1;
        break;
      } catch (e) {
        const msg = String(e && (e.shortMessage || e.details || e.message));
        if (/nonce too low|already known|replacement/i.test(msg)) s.nextNonce = (nonce ?? 0) + 1; // that number is taken: use the next
        else if (!/reverted|BadState/.test(msg)) throw e;
        if (i >= 6) throw e;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  } finally {
    release();
  }
  const realmId_ = realmOf(params, state.cfg.realms);
  record(kind, hash, { pending: true, session: true, realmId: realmId_ });
  const receipt = await state.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    emit("txFailed", { kind, hash, realmId: realmId_ });
    throw new Error(`${kind} reverted (${hash})`);
  }
  emit("txConfirmed", { kind, hash, gasUsed: receipt.gasUsed });
  return { hash, receipt };
}

/** Sends what is left on this realm's session key back to the wallet that funded it: the key's owner as
 *  registered on chain, never whichever account the wallet has selected right now.
 *  Returns { hash, amount, to } or { skipped: 'no-session' | 'empty' }. */
async function sweepSession(realmId) {
  await loadConfig();
  const s = loadSession(realmId);
  if (!s) return { skipped: "no-session" };
  const pc = state.publicClient;
  await (s.queue || Promise.resolve()); // never jump ahead of a finalize or hex the key is still sending
  // wait for the key's own transactions (finalize, publish) to settle, so the balance and nonce are final
  for (let i = 0; i < 10; i++) {
    const [latest, pending] = await Promise.all([pc.getTransactionCount({ address: s.account.address, blockTag: "latest" }), pc.getTransactionCount({ address: s.account.address, blockTag: "pending" })]);
    if (latest === pending) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const bal = await pc.getBalance({ address: s.account.address });
  if (bal === 0n) {
    closeSession(realmId, s);
    return { skipped: "empty", balance: bal };
  }
  const [owner] = await pc.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "sessions", args: [s.account.address] });
  if (isZeroHex(owner)) throw new Error("This session key is not registered on Sepolia, so there is no wallet to return its gas to");
  const to = getAddress(owner);
  // a smart-account wallet (EIP-7702 / contract) needs more than 21000 gas to receive ETH: estimate it
  let gas = 21000n;
  try { gas = await pc.estimateGas({ account: s.account.address, to, value: 1n }); } catch {}
  gas = (gas * 13n) / 10n;
  const fees = await pc.estimateFeesPerGas();
  const maxFeePerGas = fees.maxFeePerGas * 2n, maxPriorityFeePerGas = fees.maxPriorityFeePerGas;
  const fee = gas * maxFeePerGas;
  if (bal <= fee) {
    closeSession(realmId, s);
    return { skipped: "empty", balance: bal };
  }
  const amount = bal - fee;
  const hash = await s.walletClient.sendTransaction({ account: s.account, chain: sepolia, to, value: amount, gas, maxFeePerGas, maxPriorityFeePerGas });
  record("Return unused session budget", hash, { realmId, session: true });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    emit("txFailed", { kind: "Return unused session budget", hash, realmId });
    throw new Error(`Return reverted (${hash})`);
  }
  closeSession(realmId, s); // its job is done: stop the SDK workers
  return { hash, amount, to };
}

// ------------------------------------------------------------------ realm lifecycle

async function realmInfo(realmId) {
  await loadConfig();
  const r = await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "getRealm", args: [realmId] });
  const [status, humanMask, joinedMask, confirmedMask, extractedMask, prizeWinner, arenaWinner, claimedMask, entry, prizeAmount, startedAt, duration, joinDeadline, chestMask] = r;
  return { status: STATUS[Number(status)], statusCode: Number(status), humanMask, joinedMask, confirmedMask, extractedMask, prizeWinner, arenaWinner, claimedMask, entry, prizeAmount, startedAt: Number(startedAt), duration: Number(duration), joinDeadline: Number(joinDeadline), chestMask };
}

/**
 * Join the realm from the server-signed roster: ONE wallet confirmation that (a) proves consent,
 * (b) deposits the entry for prize matches, (c) registers the session key and funds its gas budget.
 */
async function joinRealm(roster, slot, budgetEth = "0.02") {
  await loadConfig();
  let s = loadSession(roster.realmId) || newSession(roster.realmId);
  // session keys are registered first come, first served (a duplicated tab copies sessionStorage, key and all):
  // a key that is already taken would make the join revert, so make a fresh one before asking the wallet
  if (await sessionTaken(s, roster.realmId).catch(() => false)) s = newSession(roster.realmId);
  const value = parseEther(String(budgetEth));
  const kind = roster.entry && BigInt(roster.entry) > 0n ? "Join prize realm + deposit + session" : "Join verified realm + session";
  const send = (key) =>
    sendMain(
      {
        address: state.cfg.realms,
        abi: REALMS_ABI,
        functionName: "joinRealm",
        args: [roster.realmId, roster.players, roster.humanMask, BigInt(roster.entry), roster.duration, roster.joinDeadline, roster.sig, slot, key.account.address, Math.floor(Date.now() / 1000) + 90 * 60],
        value,
      },
      kind,
    );
  let res;
  try {
    res = await send(s);
  } catch (e) {
    // BadArgument because the key got taken in the meantime: one retry with a fresh key (the wallet asks again)
    const msg = String(e && (e.shortMessage || e.details || e.message));
    if (!/BadArgument|revert/i.test(msg)) throw e;
    const taken = await sessionTaken(s, roster.realmId).catch(() => /BadArgument/.test(msg));
    if (!taken) throw e;
    s = newSession(roster.realmId);
    emit("joinRetry", { realmId: roster.realmId });
    res = await send(s);
  }
  return { ...res, sessionKey: s.account.address };
}

async function publicDecrypt(handles, sdk) {
  // public decryption needs no signature, but the SDK config requires a wallet client: use an ephemeral local key
  if (!sdk && !state.sdk && !state.readonlySdk) {
    const tmp = privateKeyToAccount(generatePrivateKey());
    state.readonlySdk = makeSdk(createWalletClient({ account: tmp, chain: sepolia, transport: http(state.cfg.rpcUrl || zamaSepolia.network) }));
  }
  const out = await (sdk || state.sdk || state.readonlySdk).decryption.decryptPublicValues(handles);
  return out;
}

/** Public decryption of one handle in this browser (never with a session SDK, so it does not queue behind
 *  an encryption). Used to check a result the server reported. */
async function publicValue(handle) {
  await loadConfig();
  const out = await publicDecrypt([handle]);
  const v = out.clearValues[handle];
  if (v == null) throw new Error("The Zama relayer returned no value for that handle");
  return Number(v);
}

/** Relay the KMS-signed decryption of every joined-but-unconfirmed deposit (anyone may do this). */
async function confirmDeposits(realmId) {
  const info = await realmInfo(realmId);
  const s = loadSession(realmId);
  const done = [];
  for (let slot = 0; slot < 4; slot++) {
    const bit = 1 << slot;
    if (!(info.joinedMask & bit) || info.confirmedMask & bit) continue;
    const h = await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "depositOkHandle", args: [realmId, slot] });
    const out = await publicDecrypt([h], s?.sdk);
    const ok = Boolean(out.clearValues[h]);
    const params = { functionName: "confirmDeposit", args: [realmId, slot, ok, out.decryptionProof] };
    const tx = s ? await sendSession(realmId, params, `Verify deposit #${slot}`) : await sendMain({ address: state.cfg.realms, abi: REALMS_ABI, ...params }, `Verify deposit #${slot}`);
    done.push({ slot, ok, hash: tx.hash });
  }
  return done;
}

/**
 * Encrypt the flask element in the browser and submit it with the session key.
 * Returns the tx hash and the result handle; the outcome tier is obtained by public decryption.
 */
async function castHex(realmId, att, element) {
  const s = loadSession(realmId);
  if (!s) throw new Error("Session key missing for this realm");
  const t0 = performance.now();
  if (s.warm) await s.warm;
  const enc = await s.sdk.encrypt({
    values: [{ value: BigInt(element & 3), type: "euint8" }],
    contractAddress: state.cfg.realms,
    userAddress: s.account.address,
  });
  const tEnc = performance.now();
  const tx = await sendSession(
    realmId,
    { functionName: "castHex", args: [realmId, att.slot, att.target, att.actionId, att.deadline, att.sig, enc.encryptedValues[0], enc.inputProof] },
    "Hex Flask (encrypted)",
  );
  let handle = null;
  for (const log of tx.receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: REALMS_ABI, data: log.data, topics: log.topics });
      if (ev.eventName === "HexCast") handle = ev.args.resultHandle;
    } catch {}
  }
  return { hash: tx.hash, handle, encryptMs: Math.round(tEnc - t0), txMs: Math.round(performance.now() - tEnc) };
}

/** Starts the encryption machinery (the FHE public key download and the proving threads) right after joining,
 *  so the first Hex Flask does not wait for it. One throwaway encryption, never sent to the chain. */
const warmed = new Set();
function warmEncryption(realmId) {
  const s = loadSession(realmId);
  if (!s || warmed.has(realmId)) return;
  warmed.add(realmId);
  s.warm = s.sdk
    .encrypt({ values: [{ value: 0n, type: "euint8" }], contractAddress: state.cfg.realms, userAddress: s.account.address })
    .catch(() => {})
    .then(() => (s.warm = null));
}

async function openChest(realmId, att) {
  return sendSession(realmId, { functionName: "openChest", args: [realmId, att.slot, att.target, att.actionId, att.deadline, att.sig] }, "Open sealed chest");
}

/** Decrypt my own secrets with the session key (EIP-712 permit signed locally: no wallet pop-up). */
async function decryptMine(realmId, slot) {
  const s = loadSession(realmId);
  if (!s) throw new Error("Session key missing");
  const carried = await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "carriedHandle", args: [realmId, slot] });
  if (/^0x0+$/.test(carried)) return { carried: 0 };
  const out = await s.sdk.decryption.decryptValues([{ encryptedValue: carried, contractAddress: state.cfg.realms }]);
  return { carried: Number(out[carried]) };
}

/** finalize() may be sent by anyone holding the signed report. `via` lets a later match's session key send it
 *  for an earlier realm whose tab was closed, so it needs no wallet pop-up. */
async function finalize(realmId, report, via) {
  const key = via || realmId;
  const s = loadSession(key);
  if (via && !s) throw new Error("The session key of your current match is not in this tab"); // never a surprise wallet pop-up
  const params = { functionName: "finalize", args: [realmId, report.extractedMask, report.events, report.sig] };
  if (s) return sendSession(key, params, "Finalize realm (encrypted scoring)");
  return sendMain({ address: state.cfg.realms, abi: REALMS_ABI, ...params }, "Finalize realm (encrypted scoring)");
}

/** The encrypted winner indices that need a public decryption (null where the winner was public already). */
async function winnerHandles(realmId) {
  await loadConfig();
  const [prize, arena] = await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "winnerHandles", args: [realmId] });
  return { prize: isZeroHex(prize) ? null : prize, arena: isZeroHex(arena) ? null : arena };
}

/** Publishes the KMS-decrypted winners. `prize` / `arena` are the decrypted seats, or null where nothing
 *  had to be decrypted (0 or 1 candidates: the contract set that winner itself). */
async function publishResults(realmId, via) {
  const key = via || realmId;
  const s = loadSession(key);
  if (via && !s) throw new Error("The session key of your current match is not in this tab");
  const w = await winnerHandles(realmId);
  const handles = [w.prize, w.arena].filter(Boolean);
  const out = await publicDecrypt(handles, s?.sdk);
  const prize = w.prize ? Number(out.clearValues[w.prize]) : null;
  const arena = w.arena ? Number(out.clearValues[w.arena]) : null;
  const params = { functionName: "publishResults", args: [realmId, prize ?? 0, arena ?? 0, out.decryptionProof] };
  const tx = s ? await sendSession(key, params, "Publish verified winners") : await sendMain({ address: state.cfg.realms, abi: REALMS_ABI, ...params }, "Publish verified winners");
  return { ...tx, prize, arena };
}

async function claimPrize(realmId) {
  return sendMain({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "claimPrize", args: [realmId] }, "Claim prize");
}
async function claimRefund(realmId, slot) {
  return sendMain({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "claimRefund", args: [realmId, slot] }, "Claim refund");
}
async function cancelFunding(realmId) {
  return sendMain({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "cancelFunding", args: [realmId] }, "Cancel unfunded realm");
}

/**
 * This wallet's matches that were left open: started but never finalized (the tab closed mid-match), or
 * finalized but with winners never published. Each comes with the time it may be closed with cancelStale():
 * FINALIZE_GRACE (30 min) after the match's end, or PUBLISH_GRACE (2 h) after the finalize.
 */
async function myOpenRealms(address) {
  const list = await proofHistory(address, 40, false);
  const open = list.filter((x) => x.slot != null && (x.status === "Active" || x.status === "Finalizing"));
  const out = [];
  for (const x of open) {
    const info = await realmInfo(x.realmId);
    if (info.statusCode === 2) {
      out.push({ realmId: x.realmId, statusCode: 2, startedAt: info.startedAt, closableAt: info.startedAt + info.duration + 30 * 60 });
    } else if (info.statusCode === 3) {
      let finalizedAt = 0;
      try {
        finalizedAt = Number((await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "getRules", args: [x.realmId] }))[3]);
      } catch {}
      out.push({ realmId: x.realmId, statusCode: 3, startedAt: info.startedAt, closableAt: finalizedAt ? finalizedAt + 2 * 3600 : Infinity });
    }
  }
  return out;
}

/** Close one of those with cancelStale(). It is permissionless; the player's own browser sends it, signed by
 *  the session key of the match being played (`viaRealmId`, no wallet pop-up) or else by the main wallet. */
async function closeStaleRealm(realmId, viaRealmId) {
  const params = { functionName: "cancelStale", args: [realmId] };
  if (viaRealmId && loadSession(viaRealmId)) return sendSession(viaRealmId, params, "Close your unfinished earlier match");
  if (viaRealmId) throw new Error("The session key of your current match is not in this tab");
  return sendMain({ address: state.cfg.realms, abi: REALMS_ABI, ...params }, "Close your unfinished earlier match");
}

/** The handle of this seat's final score, or null when there is none (the wizard did not extract). */
async function finalScoreHandle(realmId, slot) {
  await loadConfig();
  const h = await state.publicClient.readContract({ address: state.cfg.realms, abi: REALMS_ABI, functionName: "finalScoreHandle", args: [realmId, slot] });
  return isZeroHex(h) ? null : h;
}

/** The contract grants the final score to the player's main wallet only (not the session key), so this
 *  decrypts with the main wallet: it asks for one signature. */
async function myFinalScore(realmId, slot) {
  const h = await finalScoreHandle(realmId, slot);
  if (!h) return null;
  if (!state.sdk) throw new Error("Connect your wallet first");
  const out = await state.sdk.decryption.decryptValues([{ encryptedValue: h, contractAddress: state.cfg.realms }]);
  return Number(out[h]);
}

// ------------------------------------------------------------------ seasons

/** Every realm this address played, read from the contract's own events on Sepolia (newest first).
 *  Public data only: transaction hashes, slots, targets and ciphertext handles. No secret is decrypted here. */
/**
 * Matches read from the contract's events. With `all`, every realm on the contract (everything shown is public on
 * chain anyway: addresses, transactions, the decrypted winner; secrets stay as encrypted handles), else only the
 * realms `address` joined.
 */
/**
 * The block the realms contract was deployed in: event reads start there. The server's config carries it; without
 * it the deploy receipt is looked up (a load-balanced public RPC sometimes answers "not found" for an old
 * receipt, so a few tries), and as a last resort the reads start about 140 days back.
 */
async function deployBlock(pc, head) {
  if (state.cfg.realmsBlock) return BigInt(state.cfg.realmsBlock);
  for (let i = 0; state.cfg.realmsTx && i < 4; i++) {
    try { return (await pc.getTransactionReceipt({ hash: state.cfg.realmsTx })).blockNumber; } catch { await new Promise((r) => setTimeout(r, 1200)); }
  }
  return head > 1_000_000n ? head - 1_000_000n : 0n;
}

async function proofHistory(address, limit = 25, all = false) {
  await loadConfig();
  const pc = historyClient();
  const acct = address || state.account;
  const who = acct ? getAddress(acct) : null;
  const head = await pc.getBlockNumber();
  if (state.deployBlock == null) state.deployBlock = await deployBlock(pc, head);
  const STEP = 40000n; // public RPCs cap the block range of one log query
  const logs = [];
  // a load-balanced public RPC sometimes refuses a range it accepted a moment ago: retry, then split it in halves
  const range = async (from, to, depth = 0) => {
    for (let i = 0; i < 2; i++) {
      try { return await pc.getContractEvents({ address: state.cfg.realms, abi: REALMS_ABI, fromBlock: from, toBlock: to }); }
      catch (e) { if (i === 0) await new Promise((r) => setTimeout(r, 800)); else if (depth >= 4 || to - from < 2000n) throw e; }
    }
    const mid = from + (to - from) / 2n;
    return [...(await range(from, mid, depth + 1)), ...(await range(mid + 1n, to, depth + 1))];
  };
  for (let from = state.deployBlock; from <= head; from += STEP) {
    const to = from + STEP - 1n > head ? head : from + STEP - 1n;
    logs.push(...(await range(from, to)));
  }
  const mine = new Map();
  for (const l of logs) if (who && l.eventName === "PlayerJoined" && getAddress(l.args.player) === who) mine.set(l.args.realmId, Number(l.args.slot));
  const realms = new Map();
  for (const l of logs) {
    const id = l.args && l.args.realmId;
    if (!id || (!all && !mine.has(id))) continue;
    if (!realms.has(id)) realms.set(id, { realmId: id, slot: mine.has(id) ? mine.get(id) : null, entry: null, status: "Active", block: l.blockNumber, items: [], players: [] });
    const r = realms.get(id);
    const a = l.args;
    const item = { event: l.eventName, hash: l.transactionHash, block: Number(l.blockNumber) };
    if (l.eventName === "RealmCreated") { r.entry = a.entry.toString(); item.entry = a.entry.toString(); }
    if (l.eventName === "PlayerJoined") { item.slot = Number(a.slot); item.me = !!who && getAddress(a.player) === who; r.players[Number(a.slot)] = getAddress(a.player); }
    if (l.eventName === "HexCast") { item.slot = Number(a.slot); item.target = Number(a.target); item.handle = a.resultHandle; }
    if (l.eventName === "ChestOpened") { item.slot = Number(a.slot); item.chestId = Number(a.chestId); }
    if (l.eventName === "DepositVerified") { item.slot = Number(a.slot); item.ok = a.ok; }
    if (l.eventName === "RealmFinalized") { r.status = "Finalizing"; }
    if (l.eventName === "RealmSettled") { r.status = "Settled"; item.prizeWinner = Number(a.prizeWinner); item.arenaWinner = Number(a.arenaWinner); r.arenaWinner = item.arenaWinner; r.prizeWinner = item.prizeWinner; }
    if (l.eventName === "RealmCancelled") { r.status = "Cancelled"; }
    if (l.eventName === "RealmRefunding") { r.status = "Refunding"; }
    r.items.push(item);
  }
  const list = [...realms.values()].sort((x, y) => Number(y.block - x.block)).slice(0, limit);
  // the exact time of every transaction: one block read per distinct block (cached), a few at a time
  state.blockTimes = state.blockTimes || new Map();
  const want = [...new Set(list.flatMap((r) => [Number(r.block), ...r.items.map((i) => i.block)]))].filter((b) => !state.blockTimes.has(b));
  for (let i = 0; i < want.length; i += 8) {
    await Promise.all(want.slice(i, i + 8).map(async (b) => {
      try { state.blockTimes.set(b, Number((await pc.getBlock({ blockNumber: BigInt(b) })).timestamp) * 1000); } catch {}
    }));
  }
  return list.map((r) => ({
    ...r,
    block: Number(r.block),
    time: state.blockTimes.get(Number(r.block)) || null,
    items: r.items.map((i) => ({ ...i, time: state.blockTimes.get(i.block) || null })),
  }));
}

/** The season contract's fixed rules (immutable, so read once). */
let seasonRulesCache = null;
async function seasonRules() {
  if (seasonRulesCache) return seasonRulesCache;
  const rd = (fn) => state.publicClient.readContract({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: fn, args: [] });
  const [minMatches, claimWindow, rankingDelay, weekly, monthly, maxW, maxM] = await Promise.all([
    rd("minMatches"), rd("claimWindowSeasons"), rd("rankingDelay"), rd("weeklyLength"), rd("monthlyLength"), rd("maxCountedWeekly"), rd("maxCountedMonthly"),
  ]);
  seasonRulesCache = {
    minMatches: Number(minMatches),
    claimWindow: Number(claimWindow),
    rankingDelay: Number(rankingDelay),
    length: [Number(weekly), Number(monthly)],
    maxCounted: [Number(maxW), Number(maxM)],
  };
  return seasonRulesCache;
}

/**
 * Both season tracks as the contract sees them: the running season (points stay encrypted, so no standings),
 * the season before it (its top 3 once published) and, for a connected wallet, its own counted matches and
 * whether a reward from the last season is still waiting to be claimed.
 */
async function seasonOverview() {
  await loadConfig();
  const pc = state.publicClient;
  const a = state.cfg.seasons;
  const rd = (fn, args) => pc.readContract({ address: a, abi: SEASONS_ABI, functionName: fn, args });
  const rules = await seasonRules();
  const me = state.account;
  const out = { rules };
  for (const [kind, name] of [
    [0, "weekly"],
    [1, "monthly"],
  ]) {
    const id = await rd("currentSeason", [kind]);
    const [[start, end], s] = await Promise.all([rd("seasonBounds", [kind, id]), rd("getSeason", [kind, id])]);
    let prev = null;
    if (id > 0) {
      const pid = id - 1;
      const [[, pend], p] = await Promise.all([rd("seasonBounds", [kind, pid]), rd("getSeason", [kind, pid])]);
      const ended = Number(pend);
      prev = {
        id: Number(pid),
        end: ended,
        pool: p[0],
        participants: Number(p[3]),
        cursor: Number(p[4]),
        eligible: Number(p[5]),
        rankingDone: p[6],
        published: p[7],
        winners: p[8],
        rewards: p[9],
        rankFrom: ended + rules.rankingDelay,
        claimBy: ended + rules.claimWindow * rules.length[kind],
        myPlace: 0,
        myReward: 0n,
        myClaim: null, // 'ready' | 'claimed' | 'expired' for a wallet in the published top 3
      };
      const k = me && prev.published ? prev.winners.findIndex((w) => w.toLowerCase() === me.toLowerCase()) : -1;
      if (k >= 0 && prev.rewards[k] > 0n) {
        prev.myPlace = k + 1;
        prev.myReward = prev.rewards[k];
        if (Date.now() / 1000 > prev.claimBy) prev.myClaim = "expired";
        else {
          try {
            await pc.simulateContract({ address: a, abi: SEASONS_ABI, functionName: "claim", args: [kind, pid], account: me });
            prev.myClaim = "ready";
          } catch (e) {
            const why = String((e && (e.shortMessage || e.message)) || "");
            prev.myClaim = /NotWinner/.test(why) ? "claimed" : /BadState/.test(why) ? "expired" : "ready";
          }
        }
      }
    }
    let mine = null;
    if (me) {
      const [, matches] = await rd("playerSeason", [kind, id, me]);
      mine = { matches: Number(matches) };
    }
    out[name] = {
      kind,
      id: Number(id),
      start: Number(start),
      end: Number(end),
      pool: s[0],
      participants: Number(s[3]),
      rankingDone: s[6],
      published: s[7],
      winners: s[8],
      rewards: s[9],
      prev,
      mine,
    };
  }
  return out;
}

async function mySeasonPoints(kind, id) {
  const [h] = await state.publicClient.readContract({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: "playerSeason", args: [kind, id, state.account] });
  if (/^0x0+$/.test(h)) return 0;
  const out = await state.sdk.decryption.decryptValues([{ encryptedValue: h, contractAddress: state.cfg.seasons }]);
  return Number(out[h]);
}

async function rankSeason(kind, id, batch = 10) {
  return sendMain({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: "rankBatch", args: [kind, id, batch] }, "Rank season (encrypted top-3)");
}

async function publishSeason(kind, id) {
  const handles = await state.publicClient.readContract({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: "topHandles", args: [kind, id] });
  const s = await state.publicClient.readContract({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: "getSeason", args: [kind, id] });
  const n = Math.min(3, Number(s[5]));
  const hs = handles.slice(0, n);
  const out = await publicDecrypt(hs);
  const positions = hs.map((h) => Number(out.clearValues[h]));
  return sendMain({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: "publishWinners", args: [kind, id, positions, out.decryptionProof] }, "Publish season winners");
}

async function claimSeason(kind, id) {
  return sendMain({ address: state.cfg.seasons, abi: SEASONS_ABI, functionName: "claim", args: [kind, id] }, "Claim season reward");
}

window.PotionChain = {
  STATUS,
  ZERO,
  get account() {
    return state.account;
  },
  get config() {
    return state.cfg;
  },
  get auth() {
    return state.auth;
  },
  get txLog() {
    return state.log.slice();
  },
  on(fn) {
    state.listeners.add(fn);
    return () => state.listeners.delete(fn);
  },
  loadConfig,
  connect,
  signIn,
  balances,
  confidentialBalance,
  getTestTokens,
  ensureOperator,
  realmInfo,
  joinRealm,
  confirmDeposits,
  castHex,
  openChest,
  decryptMine,
  finalize,
  publishResults,
  claimPrize,
  claimRefund,
  cancelFunding,
  myFinalScore,
  finalScoreHandle,
  winnerHandles,
  publicValue,
  myOpenRealms,
  closeStaleRealm,
  sweepSession,
  sessionCanPay,
  sessionBudget,
  proofHistory,
  warmEncryption,
  hasSession: (realmId) => Boolean(state.cfg && loadSession(realmId)),
  sessionAddress: (realmId) => loadSession(realmId)?.account.address || null,
  seasonOverview,
  mySeasonPoints,
  rankSeason,
  publishSeason,
  claimSeason,
};
window.dispatchEvent(new Event("potionchain:ready"));
