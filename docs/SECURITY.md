# Threat model and security

## Assets
1. Player deposits (ERC-7984 cUSDTMock) in realm escrow and season pools.
2. Confidential game state (monster traits, hex elements, loot, scores, season points).
3. Fairness of outcomes (randomness, winner selection, ranking).
4. Session-key gas budgets (small, user-funded Sepolia ETH).

## Actors
- Players (untrusted clients).
- NPC fillers (server-side AI, no keys, no wallets).
- The game server / attestor (trusted for simulation, not for secrets or funds).
- The contract owner (can only change the config for future realms).
- Anyone (can relay proofs, since those calls are permissionless).

## Attacks and mitigations

| # | Attack | Mitigation | Evidence |
|---|---|---|---|
| 1 | Read a monster's weakness from storage, API or logs | traits only exist as FHE ciphertexts; ACL = contract only; server never holds them in verified mode (`g.secrets === null`); snapshots redact practice secrets | test `never grants anyone ... decryption rights on raw profiles`; engine redaction tests |
| 2 | Enumerate traits by probing | only monsters can be hexed (Warden and the two elites; any other target reverts); 1 flask per player per elite, 3 per player against the Warden; each needs a fresh server attestation (range and time) and 2 herbs in game | tests `limits probing: monsters only ...`, `boss: ward shatters exactly once ...` |
| 3 | Randomness grinding / rerolling | randomness generated inside the consuming tx and stays encrypted; revert reveals nothing; realm ids come from a server-signed roster, cannot be recreated by players | design; roster tests |
| 4 | Replay an attestation / action | `actionUsed[realm][actionId]`, deadline, signature binds chain id, contract, realm, kind, slot, target | test `limits probing ...` (replay, expired, cross-slot) |
| 5 | Use another player's encrypted input | input proof is bound to (contract, sender); foreign proof reverts | test `limits probing ...` |
| 6 | Cross-realm interaction | every action/attestation includes `realmId`; session keys are bound to one realm | session tests |
| 7 | Forged winner / deposit decryption | `FHE.checkSignatures` verifies KMS signatures over the exact handle list and clear values | tests `rejects forged ... decryptions`, season forged order |
| 8 | Double settlement / claim / refund | state machine (`Active→Finalizing→Settled/Refunding/Cancelled`), per-slot `claimedMask`, nonReentrant | tests `double finalization`, `AlreadyUsed` on claims |
| 9 | Fake deposit (insufficient balance) | ERC-7984 silently transfers 0, so the encrypted `eq(transferred, entry)` must decrypt true before activation | test `failed deposit ... refunds everyone` |
| 10 | Admin rug / fee skimming | no withdraw/fee function; config snapshotted per realm; owner can't touch funds; ledger invariant | test `rule changes never affect existing realms; owner has no path to escrowed funds` |
| 11 | Server disappears / refuses report | `cancelStale` after `duration + 30 min` (or 2 h after finalize without decryption) → refunds | test `server disappears ...` |
| 12 | Lose-then-refund abuse | refunds only on funding failure, server failure, or when *no* funded human extracted; abandoning while another human extracts never refunds | test `abandoning / losing never refunds ...` |
| 13 | Session-key abuse | key bound to (owner, realm), expiry ≤ 2 h, 64 actions, budget ≤ 0.05 ETH, revocable, cannot call token functions (not an operator), stored only in `sessionStorage` | session tests |
| 14 | NPC cheating | NPC AI runs on the server, which has no trait access in verified mode; in practice mode NPC code never reads `g.secrets` | engine tests |
| 15 | Client cheating (speed, teleport, cooldowns, damage claims) | server-authoritative simulation; inputs are clamped direction/aim/buttons only; rate limited | server tests |
| 16 | Multi-account / self-matching season farming | funded matches only (real deposits); per-match point cap (150 + 25 + 50); first 15/40 matches count; min matches to rank; extraction required for points | economy sim (grinder case) |
| 17 | Front-running a publish/confirm | permissionless and idempotent: whoever submits the valid proof, the outcome is identical | design |
| 18 | Signature reuse across chains/contracts | domain = (chainId, contract address) in every digest | tests use local chain id; Sepolia digest differs |
| 19 | Editing someone else's profile, or your own online record | `/api/profile` needs the session token from a wallet signature; it only reads or adds to the signed-in address. Online and verified results are written by the server from its match log; the only thing a browser can add is a practice result, clamped to one match's limits and labelled self-reported. Prizes are read from the contract. | `tests/profile.test.cjs` |
| 20 | Abusive or impersonating usernames | `web/names.js` filter (profanity, slurs, hate, sexual, staff-like names, look-alike tricks) runs in the browser and again on the server; wallet names are unique and the server uses the stored name for that wallet | `tests/profile.test.cjs` "usernames" |

## Residual risks (documented, not solved)
- **Server trust for physics**: a malicious attestor could sign a false kill/extraction log for a realm.
  Mitigation path: publish signed per-tick input logs for replay audits; multi-party attestors. Funds can
  still never be taken by the server, and active realms keep their attestor fixed.
- **Collusion between two humans** in a funded match (e.g. one feeds the other) is possible; the expected
  value of colluding is ≤ 0 for the pair because the pool is only their own deposits and 20 % goes to seasons.
- **Lost session key** (tab closed): the unused budget (≤ 0.05 Sepolia ETH, testnet) is lost. Game actions
  can still be submitted directly from the main wallet (fallback path, more pop-ups).
- **Relayer outage**: outcomes are delayed, never made up. A verified flask fizzles after 90 s, and
  funded realms become refundable after the publish grace period.

## Operational security
- `ATTESTOR_PRIVATE_KEY`, `DEPLOYER_PRIVATE_KEY`, RPC keys: environment only; `.env` files are git-ignored;
  no secret is ever sent to the browser (`/api/chain/config` exposes addresses + public RPC only).
- Server logs never print attestations' secrets, session keys or encrypted values beyond handles.
- HTTP security headers (CSP, X-Content-Type-Options, frame-ancestors) and per-IP connection limits on the server.
