import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { PotionPanicRealms, PotionPanicSeasons, TestConfidentialToken } from "../types";

export const ZERO = ethers.ZeroAddress;
export const NONE = 255;
export const BOSS = 4;
export const ELEMENTS = ["Ember", "Frost", "Venom", "Arcane"];

export const ROSTER_TYPEHASH = ethers.id(
  "PotionPanicRoster(uint256 chainId,address realms,bytes32 realmId,address[4] players,uint8 humanMask,uint64 entry,uint32 duration,uint40 joinDeadline)",
);
export const ACTION_TYPEHASH = ethers.id(
  "PotionPanicAction(uint256 chainId,address realms,bytes32 realmId,uint8 kind,uint8 slot,uint8 target,uint32 actionId,uint40 deadline)",
);
export const REPORT_TYPEHASH = ethers.id(
  "PotionPanicReport(uint256 chainId,address realms,bytes32 realmId,uint8 extractedMask,bytes events)",
);

const coder = ethers.AbiCoder.defaultAbiCoder();

export type World = {
  token: TestConfidentialToken;
  realms: PotionPanicRealms;
  seasons: PotionPanicSeasons;
  tokenAddr: string;
  realmsAddr: string;
  seasonsAddr: string;
  deployer: HardhatEthersSigner;
  attestor: HardhatEthersSigner;
  players: HardhatEthersSigner[];
  chainId: bigint;
};

export const WEEK = 7 * 24 * 3600;
export const MONTH = 30 * 24 * 3600;

export async function deployWorld(opts: { weekly?: number; monthly?: number; minMatches?: number } = {}): Promise<World> {
  const signers = await ethers.getSigners();
  const [deployer, attestor, ...players] = signers;
  const token = (await (await ethers.getContractFactory("TestConfidentialToken")).deploy()) as TestConfidentialToken;
  const tokenAddr = await token.getAddress();
  const realms = (await (
    await ethers.getContractFactory("PotionPanicRealms")
  ).deploy(tokenAddr, attestor.address, 8000, 1500, 100_000_000n)) as PotionPanicRealms;
  const realmsAddr = await realms.getAddress();
  const seasons = (await (
    await ethers.getContractFactory("PotionPanicSeasons")
  ).deploy(
    tokenAddr,
    realmsAddr,
    opts.weekly ?? WEEK,
    opts.monthly ?? MONTH,
    3600,
    opts.minMatches ?? 2,
    15,
    40,
    2,
  )) as PotionPanicSeasons;
  const seasonsAddr = await seasons.getAddress();
  await (await realms.setSeasons(seasonsAddr)).wait();
  const { chainId } = await ethers.provider.getNetwork();
  return { token, realms, seasons, tokenAddr, realmsAddr, seasonsAddr, deployer, attestor, players, chainId };
}

export async function now(): Promise<number> {
  const b = await ethers.provider.getBlock("latest");
  return b!.timestamp;
}

export async function increase(seconds: number) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

export type Roster = {
  realmId: string;
  players: string[];
  humanMask: number;
  entry: bigint;
  duration: number;
  joinDeadline: number;
  sig: string;
};

export async function signRoster(
  w: World,
  players: string[],
  entry: bigint = 0n,
  opts: { realmId?: string; duration?: number; joinDeadline?: number; signer?: HardhatEthersSigner; humanMask?: number } = {},
): Promise<Roster> {
  const realmId = opts.realmId ?? ethers.hexlify(ethers.randomBytes(32));
  const humanMask = opts.humanMask ?? players.reduce((m, p, i) => (p !== ZERO ? m | (1 << i) : m), 0);
  const duration = opts.duration ?? 240;
  const joinDeadline = opts.joinDeadline ?? (await now()) + 600;
  const digest = ethers.keccak256(
    coder.encode(
      ["bytes32", "uint256", "address", "bytes32", "address[4]", "uint8", "uint64", "uint32", "uint40"],
      [ROSTER_TYPEHASH, w.chainId, w.realmsAddr, realmId, players, humanMask, entry, duration, joinDeadline],
    ),
  );
  const sig = await (opts.signer ?? w.attestor).signMessage(ethers.getBytes(digest));
  return { realmId, players, humanMask, entry, duration, joinDeadline, sig };
}

export async function signAction(
  w: World,
  realmId: string,
  kind: number,
  slot: number,
  target: number,
  actionId: number,
  deadline?: number,
  signer?: HardhatEthersSigner,
) {
  const dl = deadline ?? (await now()) + 120;
  const digest = ethers.keccak256(
    coder.encode(
      ["bytes32", "uint256", "address", "bytes32", "uint8", "uint8", "uint8", "uint32", "uint40"],
      [ACTION_TYPEHASH, w.chainId, w.realmsAddr, realmId, kind, slot, target, actionId, dl],
    ),
  );
  return { deadline: dl, sig: await (signer ?? w.attestor).signMessage(ethers.getBytes(digest)) };
}

export function packEvents(events: [number, number, number][]): string {
  return ethers.hexlify(Uint8Array.from(events.flat()));
}

export async function signReport(w: World, realmId: string, extractedMask: number, events: string, signer?: HardhatEthersSigner) {
  const digest = ethers.keccak256(
    coder.encode(
      ["bytes32", "uint256", "address", "bytes32", "uint8", "bytes32"],
      [REPORT_TYPEHASH, w.chainId, w.realmsAddr, realmId, extractedMask, ethers.keccak256(events)],
    ),
  );
  return (signer ?? w.attestor).signMessage(ethers.getBytes(digest));
}

export async function join(
  w: World,
  roster: Roster,
  slot: number,
  signer: HardhatEthersSigner,
  session?: { key: string; expiry?: number; value?: bigint },
) {
  const expiry = session ? (session.expiry ?? (await now()) + 3600) : 0;
  return w.realms
    .connect(signer)
    .joinRealm(
      roster.realmId,
      roster.players as any,
      roster.humanMask,
      roster.entry,
      roster.duration,
      roster.joinDeadline,
      roster.sig,
      slot,
      session ? session.key : ZERO,
      expiry,
      { value: session?.value ?? 0n },
    );
}

/** The Hex Flask element (0 Ember, 1 Frost, 2 Venom, 3 Arcane), encrypted in the client. */
export async function encryptSpell(w: World, sender: string, element: number) {
  return fhevm.createEncryptedInput(w.realmsAddr, sender).add8(element).encrypt();
}

let nextAction = 1;
export function actionId() {
  return nextAction++;
}

export async function castHex(
  w: World,
  realmId: string,
  caller: any,
  slot: number,
  target: number,
  element: number,
) {
  const id = actionId();
  const att = await signAction(w, realmId, 1, slot, target, id);
  const enc = await encryptSpell(w, await caller.getAddress(), element);
  const tx = await w.realms
    .connect(caller)
    .castHex(realmId, slot, target, id, att.deadline, att.sig, enc.handles[0], enc.inputProof);
  const receipt = await tx.wait();
  const handle = await w.realms.hexResultHandle(realmId, id);
  const result = Number(await fhevm.publicDecryptEuint(FhevmType.euint8, handle));
  return { id, result, tier: result, receipt }; // the published value is the tier and nothing else
}

export async function openChest(w: World, realmId: string, caller: any, slot: number, chestId: number) {
  const id = actionId();
  const att = await signAction(w, realmId, 2, slot, chestId, id);
  const tx = await w.realms.connect(caller).openChest(realmId, slot, chestId, id, att.deadline, att.sig);
  return tx.wait();
}

export async function debugDecrypt8(handle: string) {
  return Number(await fhevm.debugger.decryptEuint(FhevmType.euint8, handle));
}
export async function debugDecrypt32(handle: string) {
  return Number(await fhevm.debugger.decryptEuint(FhevmType.euint32, handle));
}

export async function carried(w: World, realmId: string, slot: number, user: any) {
  const h = await w.realms.carriedHandle(realmId, slot);
  if (h === ethers.ZeroHash) return 0;
  return Number(await fhevm.userDecryptEuint(FhevmType.euint32, h, w.realmsAddr, user));
}

export async function balanceOf(w: World, user: HardhatEthersSigner) {
  const h = await w.token.confidentialBalanceOf(user.address);
  if (h === ethers.ZeroHash) return 0n;
  return fhevm.userDecryptEuint(FhevmType.euint64, h, w.tokenAddr, user);
}

/** Expected hex tier given decrypted traits (mirrors the contract). */
export function expectedTier(element: number, weakness: number, resistance: number) {
  return element === weakness ? 2 : element === resistance ? 0 : 1;
}

export async function publishFinal(w: World, realmId: string, caller: HardhatEthersSigner) {
  const [prizeH, arenaH] = await w.realms.winnerHandles(realmId);
  const handles: string[] = [];
  if (prizeH !== ethers.ZeroHash) handles.push(prizeH);
  if (arenaH !== ethers.ZeroHash) handles.push(arenaH);
  const res = await fhevm.publicDecrypt(handles);
  const prize = prizeH !== ethers.ZeroHash ? Number(res.clearValues[prizeH as `0x${string}`]) : 0;
  const arena = arenaH !== ethers.ZeroHash ? Number(res.clearValues[arenaH as `0x${string}`]) : 0;
  const tx = await w.realms.connect(caller).publishResults(realmId, prize, arena, res.decryptionProof);
  return { tx: await tx.wait(), prize, arena };
}

export async function fundAndOperator(w: World, p: HardhatEthersSigner, amount: bigint) {
  await (await w.token.mint(p.address, amount)).wait();
  const until = (await now()) + 365 * 24 * 3600;
  await (await w.token.connect(p).setOperator(w.realmsAddr, until)).wait();
}

export async function confirmDeposit(w: World, realmId: string, slot: number, caller: HardhatEthersSigner) {
  const h = await w.realms.depositOkHandle(realmId, slot);
  const res = await fhevm.publicDecrypt([h]);
  const ok = res.clearValues[h as `0x${string}`] as boolean;
  const tx = await w.realms.connect(caller).confirmDeposit(realmId, slot, ok, res.decryptionProof);
  await tx.wait();
  return ok;
}

export function hcu(receipt: any) {
  const info = fhevm.computeTransactionHCU(receipt);
  return { hcu: info.globalHCU, depth: info.maxHCUDepth, gas: Number(receipt.gasUsed) };
}
