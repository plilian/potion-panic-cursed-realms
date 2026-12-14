# Costs, HCU and latency

Everything here was measured. Where a number comes from an older build or an older deployment, it says so.

## 1. FHEVM mock (Hardhat, `npx hardhat test`)
The test suite prints EVM gas and HCU (homomorphic complexity units, from `computeTransactionHCU` in
`@fhevm/hardhat-plugin`) for the main transactions. The limits are 20,000,000 HCU per transaction and
5,000,000 sequential depth.

Recorded on 2026-12-12 from the current contract (4 wizard slots, element-only hex flasks).

| Transaction | Sender | Gas | HCU (total) | HCU depth |
|---|---|---|---|---|
| joinRealm, free realm | main wallet | 119,935 | 0 | 0 |
| joinRealm, funded (encrypted transfer + check) | main wallet | 549,501 | 669,096 | 369,032 |
| confirmDeposit (KMS proof) | anyone / session | not measured on the mock | 0 | |
| openChest (sealed loot) | session key | 263,875 | 501,128 | 383,000 |
| castHex, elite | session key | 550,944 | 1,489,128 | 1,380,032 |
| castHex, Warden | session key | 446,430 | 410,130 | 251,000 |
| finalize, 3 humans, 5 events (free) | anyone | 1,133,252 | 2,717,480 | 955,000 |
| finalize, funded, 2 humans | anyone | 1,509,727 | 4,246,704 | 1,330,000 |
| finalize, funded, 4 humans | anyone | 1,480,103 | 3,529,416 | 793,000 |
| publishResults, free | anyone | 101,063 | 0 | 0 |
| publishResults, funded + season recording | anyone | 1,185,965 | 1,181,224 | 369,032 |
| claimPrize | winner | 359,777 | 586,064 | 369,032 |
| rankBatch (2 participants) | anyone | 941,408 | 1,998,480 | 551,000 |

The elite row is the first flask of a realm on that elite, which also pays for drawing its hidden profile.
The Warden row is a later flask, after its profile already exists.

Every transaction stays below 25 % of the HCU limit. Ranking costs about 1 M HCU per participant, so
ranking runs in batches of 10 to 15 participants per transaction (`rankBatch(kind, id, maxCount)`).

## 2. First contact with the live Zama Sepolia infrastructure (2026-12-11)
This was a reachability check from our machine, before any deployment.

| Step | Result |
|---|---|
| Sepolia RPC `ethereum-sepolia-rpc.publicnode.com` | reachable |
| `sdk.encrypt` (euint8, Node relayer, cold start including the public key fetch) | 19.8 s, 230-byte input proof |

## 3. Live Sepolia round (2026-12-12, from [`sepolia-e2e.json`](sepolia-e2e.json))
`chain/e2e-sepolia.mjs` ran one funded realm with 2 test wallets and 2 NPC seats through every
on-chain step, against the deployed contracts (Realms `0x37387976413BB555a709e650403F2d2D9cbEb259`) and
the real Zama relayer and KMS. Realm `0x36fdc2537411f3002b7cff3373d0d34ac955487c1ab79c42eec53e9006a60f95`,
started 2026-12-12T17:12:05Z, finished 2026-12-12T17:23:29Z, about 11 minutes; the first faucet mint
alone waited 5 minutes for a block. Nothing is simulated: every row is a confirmed Sepolia transaction.

Entity 4 is the Hollow Warden and entities 5 and 6 are the two elites. Both wallets had already approved the
Realms contract as an ERC-7984 operator for 7 days during the attempt before this one, so there is no
`setOperator` row.

| Step | Gas | Confirmed after | Transaction |
|---|---|---|---|
| A: mint mock USDT (public faucet) | 140,980 | 319.2 s | [`0x0b187c9f…`](https://sepolia.etherscan.io/tx/0x0b187c9f2d1cf7e0395058141fb2db33992a9a9e57bc006ebf716ea360755559) |
| A: approve wrapper | 128,620 | 15.7 s | [`0x5c6e2123…`](https://sepolia.etherscan.io/tx/0x5c6e2123a6df5f71c0ec2f1175fd28c25bb09d17de782a8a0e47991f9a0d03f3) |
| A: wrap into cUSDTMock (ERC-7984) | 817,112 | 21.7 s | [`0x7b3e312d…`](https://sepolia.etherscan.io/tx/0x7b3e312daf48131e0ce96735fd7db44e4453fef9f546e8ec544d87f4bb0eaeca) |
| B: mint mock USDT (public faucet) | 140,980 | 10.9 s | [`0x4bab474b…`](https://sepolia.etherscan.io/tx/0x4bab474bc2a5bee8937441fb9268a1223bd373c4f8172b48c1a883c053fca32c) |
| B: approve wrapper | 128,620 | 15.9 s | [`0x7b0e6296…`](https://sepolia.etherscan.io/tx/0x7b0e62960093f9836844dd164b8aefccff78812a200b1cc2596c3de616c1ceda) |
| B: wrap into cUSDTMock (ERC-7984) | 817,112 | 12.5 s | [`0xb88f298a…`](https://sepolia.etherscan.io/tx/0xb88f298afa33cfe07755c0880df72be026182339ac86c98ad8380749754efd6e) |
| A: joinRealm (deposit + session key) | 2,737,889 | 20.8 s | [`0x2bf31d58…`](https://sepolia.etherscan.io/tx/0x2bf31d58c28638843a6fbe47db747e1f05aa276f8f204c87e0fea9db0b17a59a) |
| B: joinRealm (deposit + session key) | 2,190,901 | 22.7 s | [`0x4cb38c39…`](https://sepolia.etherscan.io/tx/0x4cb38c39cf16ac9f850694b855e9a5763de31d255b2d30ae07b26512a2165d22) |
| confirmDeposit #0 (KMS proof) | 388,411 | 12.0 s | [`0x8d08838a…`](https://sepolia.etherscan.io/tx/0x8d08838a39ce9c8b08b1bd4dfd99b6cefb34cbcd94b74dfe99b72a95dd75ba6d) |
| confirmDeposit #1 (KMS proof) | 390,245 | 16.8 s | [`0xba147e04…`](https://sepolia.etherscan.io/tx/0xba147e04b42fb6a4b8b3c21bf127566e7582a42f6d6821626d031b2233c050d0) |
| slot 0: openChest 0 (encrypted loot) | 831,694 | 14.8 s | [`0x5cb84a33…`](https://sepolia.etherscan.io/tx/0x5cb84a33a35305dc599e2754e5c77a9eb4950221026c8491882a4ac81da00a83) |
| slot 0: openChest 1 (encrypted loot) | 725,520 | 11.2 s | [`0xb56afeb1…`](https://sepolia.etherscan.io/tx/0xb56afeb1fc002da40642ae190f20b144e1f75cc25713991ac0e76e9edd302524) |
| slot 1: openChest 2 (encrypted loot) | 831,714 | 11.7 s | [`0x0232c34c…`](https://sepolia.etherscan.io/tx/0x0232c34cf91129843d2d5db61a1600f94af9a8467ff5022c7f15b639ef956aab) |
| slot 0: castHex at entity 5, elite (encrypted) | 1,624,131 | 17.8 s | [`0x43e2fd7c…`](https://sepolia.etherscan.io/tx/0x43e2fd7c7518f707bec09fecf4dcbc8b6b436bfd1afea3340b621bf8cf944874) |
| slot 1: castHex at entity 4, Warden (encrypted) | 2,298,233 | 7.8 s | [`0x2afbfd32…`](https://sepolia.etherscan.io/tx/0x2afbfd32e69cdf9865e763f0f56cdeece914528b2ab7030437088b56c7b0c719) |
| slot 0: castHex at entity 6, elite (encrypted) | 1,624,159 | 16.2 s | [`0x1148ece3…`](https://sepolia.etherscan.io/tx/0x1148ece3633bf53ee9b9722b3b204f3d05545771dcbe209296c5ae99428097e9) |
| finalize (encrypted argmax: prize + arena) | 3,652,546 | 12.6 s | [`0x3688d0c9…`](https://sepolia.etherscan.io/tx/0x3688d0c907042a18f6f299da5773548d8631870fe2e4060058207f4c045fdd47) |
| publishResults (KMS-verified winners) | 2,523,510 | 6.7 s | [`0x5b49b26b…`](https://sepolia.etherscan.io/tx/0x5b49b26b3fb941dfea00cc4bca51c1444e5e74b20696c3de8162efb7904e0905) |
| claimPrize (confidential transfer) | 1,065,661 | 10.7 s | [`0x6590dfa8…`](https://sepolia.etherscan.io/tx/0x6590dfa8283000d12c123ce5f226a2ef2f340f0ce1d4de11b00ee3d8e5bd27d7) |

Relayer and KMS latencies from the same run:

| Operation | Measured |
|---|---|
| Input encryption + ZK proof (euint8, Node relayer; the first call includes the key fetch) | 17.5 s, 10.2 s, 7.5 s |
| Public decryption of a deposit check (KMS signatures) | 4.2 s, 3.2 s |
| Public decryption of a hex result | 3.7 s, 5.1 s, 2.9 s |
| User decryption of player A's own carried loot with the session key (EIP-712) | 4.8 s |
| Public decryption of the two winners (encrypted argmax) | 3.2 s |

Hex Flasks end to end (encrypt, `castHex`, public decryption of the tier):

| Thrower | Target | Published tier | Total |
|---|---|---|---|
| slot 0 | entity 5 (elite) | 1, NORMAL | 39.1 s |
| slot 1 | entity 4 (Warden) | 1, NORMAL | 23.1 s |
| slot 0 | entity 6 (elite) | 2, CRITICAL | 26.7 s |

The published value is the tier and nothing else. The thrown element was never published.

Result: status `Settled`, prize winner and arena winner both slot 1, prize 1.60 cUSDTMock (80 % of the
2 × 1.00 pot; the other 15 % and 5 % went to the weekly and monthly season pools). The winner claimed the
prize with a confidential transfer. The winner decrypted their own balance before and after the claim, and
it went up by exactly 1,600,000 base units, the published prize. At the end the script sent the unused gas
of both session keys back to their owners.

**Totals.** The game transactions of this realm (2 joins, 2 deposit confirmations, 3 chests, 3 hex flasks,
finalize, publish, claim) used 20,884,614 gas, about 10.4 M gas per player if shared evenly. Player A's
session key paid 4.8 M gas (2 chests and 2 hex flasks). The one-time token setup per wallet (mint,
approve, wrap) was 1.09 M gas, plus about 0.13 M for `setOperator`. At 1 gwei a player's share of the
match would be about 0.010 ETH, at 5 gwei about 0.052 ETH. When we checked on 2026-12-11/12,
the Sepolia gas price was around 0.000004 to 0.000013 gwei, which makes all of this negligible; we did not
record the price during this run.

**Mock vs Sepolia gas.** Sepolia gas is 2 to 5 times the mock figure in §1: `publishResults` 2.1 times
(1.19 M vs 2.52 M), `finalize` 2.4 times (1.51 M vs 3.65 M), `openChest` 2.7 to 3.2 times, `castHex` on
an elite 2.9 times, `claimPrize` 3.0 times (0.36 M vs 1.07 M) and a funded `joinRealm` 4 to 5 times
(0.55 M vs 2.19 M and 2.74 M; the Sepolia joins also registered and funded a session key, the mock join
did not). The Warden flasks are not comparable: the mock row is a later flask, while the Sepolia one was
the first and also drew the Warden's hidden profile. The real FHEVM host contracts on Sepolia (ACL, input verification, coprocessor events)
charge more gas per FHE operation than the mock does. Use §1 to compare code paths and HCU, and this
section for real costs.

**Session budget.** The browser funds each session key with enough gas money for a long match (about 30 M
gas) at three times the current Sepolia fee, at least 0.003 and at most 0.02 ETH (`sessionBudget` in
chain/adapter.js). At the fees we saw in December 2026 (about 0.001 gwei) that is the 0.003 minimum, which
still covers 30 M gas up to about 0.1 gwei. After the match settles the page sends what is left back to the
main wallet on its own, and the verified panel also has a "Return unused session gas" button. (The script funds its session keys
with 0.0025 ETH, which was enough for this run.)

**What went wrong first.** The attempt right before this one, on the same deployment, played every step up
to and including `claimPrize` (claim tx `0x81c13c12…`), then stopped while reading the winner's balance: the
relayer answered "not entitled" because its access list had not caught up with the claim yet. The script
held the session keys only in memory, so their leftover gas, under 0.005 Sepolia ETH in total, could not be
swept back. The script now retries that read and always sweeps session gas, even when a step fails. On the
earlier deployment, our first two scripted attempts failed before settlement: the public RPC is
load-balanced, and a read right after a receipt sometimes hit a node that had not seen that block yet (we
got a zero handle, then a `BadState` gas estimate). Reads are now pinned to the latest receipt's block and
stale estimates are retried, in both the script and the browser adapter. The deposits stranded in those two
realms were recovered through the contract's own refund path; see §4.

## 4. Refunds of the two failed attempts (2026-12-12, from [`sepolia-refund.json`](sepolia-refund.json))
This file is from the earlier deployment of the contract, which the current one replaced on 2026-12-12.
The transactions are still on Sepolia and can be checked. Both stranded realms were recovered through the
permissionless refund path; no admin key was used.

| Realm | Stuck in | Cancel | Refunds (slot 0 / slot 1) |
|---|---|---|---|
| `0x3844…c812` | Funding (deposits never confirmed) | [`cancelFunding`](https://sepolia.etherscan.io/tx/0xd12e12e2523bc6a679ad514fe7edd266800226b3ba7fa21ca6b56e584aff14d8) | [`claimRefund`](https://sepolia.etherscan.io/tx/0x25196eef0f2793243748688b036796937145fda240571338354a337bae97cc6e) 1,042,872 gas / [`claimRefund`](https://sepolia.etherscan.io/tx/0xe30c5e08fe5d3253d92be48b37975a2ecff0cdf44ce75de56b0ff6f0a7d5e043) 1,042,888 gas |
| `0x99b9…7570` | Active (never finalized) | [`cancelStale`](https://sepolia.etherscan.io/tx/0xa0a33bf554bbef00a48593a1127f4d8e9006f48ea6ed8f1be427af44c1380ffb) | [`claimRefund`](https://sepolia.etherscan.io/tx/0x18b287723bfa7a436289b28d00add1a2a6c75f1090b1099ea5252a935dbc2d6f) 1,153,202 gas / [`claimRefund`](https://sepolia.etherscan.io/tx/0x3fefdcfe4aba17e99ea65ee9b349c4bff1735a38cf4736a15516396fae3cfc7f) 1,055,294 gas |

The public ledger of that deployment after all three of its realms (one settled round and the two refunds),
in cUSDTMock base units: confirmed deposits 4,000,000, prize allocated 1,600,000, season allocated 400,000,
refund allocated 2,000,000, prize paid 1,600,000, refund paid 2,000,000. Allocations add up to the
confirmed deposits, and everything allocated to prizes and refunds was paid out. The first realm's deposits
had never been confirmed, so they were refunded with their actual encrypted amounts and never entered the
public ledger, as designed.

The first refund attempt sent both cancels, but its `claimRefund` calls failed: their gas had been
estimated on an RPC node that had not seen the cancel yet. A re-run a minute later succeeded. The refund
script now retries stale estimates like the e2e script does.
