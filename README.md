# Potion Panic: Cursed Realms

> **Disclaimer:** This project is not audited, endorsed or operated by Zama. Use at your own risk.

Brew, battle, discover, escape. Potion Panic is a 4-minute multiplayer extraction brawl for four wizards
(humans plus NPC rivals). The secrets that decide a match live on Ethereum Sepolia as Zama FHE ciphertexts.

We built it for the Zama Developer Program Mainnet Season 5: Confidential Gaming. It is testnet only:
every transaction, deposit and reward uses Sepolia and test tokens. No mainnet assets, no real money.

**Play it:** https://potionpanic.parhamlilian.com (or run it yourself, see [Play](#play)).

**On a normal blockchain anyone could read the boss's weakness, every chest and every score. Here nobody
can: not players, not us, not our server.** The results of players' Hex Flasks, the chest loot and the
winner are still computed and checked on chain. Movement, combat, kills and escapes are attested by our
server in a signed report.

**No wallet pop-ups during a fight.** You confirm once to join; a session key signs the rest. It is bound to
that one realm, expires, has an action cap and has no right to move your tokens.

**Run for real on Sepolia:** a scripted funded round with two test wallets, 19 transactions and a prize
claim, and a Verified Match played in Chrome with MetaMask (the one in the demo video), all linked in
[Status](#status).

![Exploring the grove in a Play match](docs/screenshots/explore.jpg)

## Judging? Start here
1. **See why it needs encryption (1 minute, no wallet).** Press **Play**, skip the training, and press
   `T` once the match starts. The *transparent chain* view prints what a public chain would leak: every
   monster's weakness, the loot in every chest, what each rival carries. With that the game is solved.
   In a Verified Match those values never reach the browser, and pressing `T` says so.
2. **Play a Verified Match on Sepolia (about 5 minutes).** Connect a wallet on Sepolia with about 0.01
   test ETH. Joining puts a little of it on a one-match session key (sized to the current gas price,
   usually 0.003 ETH); what it does not use comes back to your wallet automatically once the match is
   settled. Press **Verified Match** and confirm the single pop-up while you warm up in the camp: the
   wallet guide stays beside the camp, and the match opens once your join is confirmed on Sepolia.
3. **Throw a Hex Flask** (`1` to `4`) at an elite or the Warden. The element is encrypted in your
   browser and the result comes back in **about 20 to 60 seconds** while Zama's KMS decrypts it. A panel on
   the left shows each step with its Sepolia transaction.
4. **Open a chest.** The loot is drawn on chain and only you can read it.
5. **Finish the match.** The results screen lists every transaction and says where each random number came
   from. When two or more wizards escaped, the winner was picked by an encrypted comparison of their
   scores, and the screen shows that step (the *Verification evidence* button jumps there). Later, the
   shield button in the top bar opens **On-chain proof**, read straight from the contract's events on Sepolia with each step linked to Etherscan. One tab lists every match anyone played (public facts
   only: who joined, the transactions, the winner); the other lists the matches your wallet played.

Before each wallet request the game shows what it is and why: connect, a free sign-in signature, and one
join transaction. That is all a Verified Match asks for.

## Play
```bash
npm ci
npm start                     # http://localhost:8080
```
The landing page lists the on-chain modes first:
- **Verified Match**: free, you against 3 NPC wizards on a Sepolia realm. Enemy weaknesses, chest loot
  and the final scores are computed under FHE. The on-chain score counts sealed chest loot, satchels
  taken by kills and the Warden relic; essence orbs dropped by monsters show in the HUD but are not part
  of it. You pay only Sepolia gas.
- **Prize Match** (needs two people with wallets): each deposits test cUSDTMock. 80 % goes to the
  winner picked by the contract, 15 % to the weekly season, 5 % to the monthly season. No fee, refunds on failure.

Then the no-blockchain mode:
- **Play**: instant, in your browser, against 3 NPC wizards. Secrets are simulated locally and labelled
  as simulated.

Under "More ways to play" there are **Quick Play** (online, up to 4 humans, NPCs fill the rest) and
**Play with Friends** (private realm with an invite link and rematch).

Every match starts in the Alchemist's Camp: a private queue (30 seconds, 40 before a Verified Match) with a guided training of ten steps and a card with the match rules.
When the time is up the match starts, finished training or not, with a 3-2-1 countdown. A Verified Match also waits in the camp until your join is confirmed on Sepolia, and if that comes after the timer, the camp runs 10 seconds more so you see it went through. In a Verified Match the realm is signed and joined during that warm-up, so the
fight starts with everything already on chain. Controls, heroes, map, phases and NPCs are in [docs/GAMEPLAY.md](docs/GAMEPLAY.md).

## Screenshots
Captured from the running game (a Play match, 1920×1080).

| | |
|---|---|
| ![Menu](docs/screenshots/menu.jpg) | ![Elites awaken](docs/screenshots/elites-awaken.jpg) |
| The menu: pick a wizard, then a mode | The elite phase: each elite hides a weakness |
| ![Exploring](docs/screenshots/explore.jpg) | ![Transparent chain view](docs/screenshots/transparent-chain.jpg) |
| Exploring the grove | Pressing `T`: what a public chain would leak (weaknesses, carried loot) |

## What is confidential, and why it needs FHE
| Secret | Lives as | Who can read it |
|---|---|---|
| Weakness, resistance and ward of the two elites and the Hollow Warden | `euint8` from FHE randomness | nobody; only the hex result tier is revealed |
| The element of your Hex Flask | encrypted input from the browser | nobody, not even our server |
| Chest loot, carried essence | `euint32` | only you (and your session key) |
| Scores and the winner selection | `euint32` + encrypted argmax | only the winning slot is publicly decrypted |
| Deposits (ERC-7984 cUSDTMock) | encrypted balances | the owner; the deposit success bit is KMS-verified |
| Season points and ranking | `euint32`, encrypted top-3 | only you; winners published with a KMS proof |

On a transparent chain anyone could read every weakness and chest straight from storage. Commit-reveal
does not help here, because each hex has to be computed again and again on two hidden inputs (your
element and the monster's trait). Details, leakage and trust assumptions are in
[docs/CONFIDENTIALITY.md](docs/CONFIDENTIALITY.md).

## Documentation
| | |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | components, trust boundary, verified hex flow, match lifecycle |
| [CONFIDENTIALITY.md](docs/CONFIDENTIALITY.md) | every encrypted value, ACL, leakage, why FHE |
| [SECURITY.md](docs/SECURITY.md) | threat model, mitigations, residual risks |
| [ECONOMY.md](docs/ECONOMY.md) | entry amount, 80/15/5 split, seasons, simulation results |
| [COSTS.md](docs/COSTS.md) | gas, HCU and latency (measured only) |
| [DEPLOY.md](docs/DEPLOY.md) | build, test, deploy, run, end-to-end script |
| [GAMEPLAY.md](docs/GAMEPLAY.md), [ASSETS.md](docs/ASSETS.md) | game design, asset licences |

Sound credits: foley by Kenney (CC0). Announcer voice (First Blood, Double Kill, Unstoppable) by
[VoiceBosch](https://voicebosch.itch.io/warlord-announcer-audio-pack), CC BY-SA 4.0. Details in [ASSETS.md](docs/ASSETS.md).

## Contracts (`contracts/`)
- `PotionPanicRealms.sol`: encrypted monster traits, encrypted hex flasks, sealed loot, encrypted scoring and
  winner selection, escrow with pull claims and refunds, session keys. There is no fee or withdraw function.
- `PotionPanicSeasons.sol`: weekly and monthly pools, encrypted season points, encrypted top-3, rollovers.
- Stack: `@fhevm/solidity` 0.11.1, `ZamaEthereumConfig`, OpenZeppelin Confidential Contracts 0.5.3
  (ERC-7984), and the official Sepolia cUSDTMock `0x4E7B06D78965594eB5EF5414c357ca21E1554491`.

```bash
cd contracts && npm ci && npx hardhat test     # 34 passing (FHEVM mock)
```

## Status
Done:
- Contracts implemented and tested on the FHEVM mock. 34 tests cover monster traits, hex flasks, loot,
  scoring, escrow, refunds, cancellation, session keys, seasons, anti-grinding, conservation and a
  cross-check of the server's signatures.
- Deployed on Ethereum Sepolia on 2026-12-12, recorded in `web/config/deployment.sepolia.json`:
  - `PotionPanicRealms` [`0x37387976413BB555a709e650403F2d2D9cbEb259`](https://sepolia.etherscan.io/address/0x37387976413BB555a709e650403F2d2D9cbEb259)
    (deploy tx [`0x120c…c4c7`](https://sepolia.etherscan.io/tx/0x120cb0a7559b2e4bbf125a6a2a0b95860bd856c58f8625952e34f57467edc4c7))
  - `PotionPanicSeasons` [`0xb101f3FbE1A1925834f0dc84F13102c9F76e3aF5`](https://sepolia.etherscan.io/address/0xb101f3FbE1A1925834f0dc84F13102c9F76e3aF5)
    (deploy tx [`0xd7bf…4b82`](https://sepolia.etherscan.io/tx/0xd7bf71abc583eac1fbda5bfec3207331b12b0643d15574a2a665ad5e0e054b82))
  - token: official cUSDTMock `0x4E7B06D78965594eB5EF5414c357ca21E1554491`; attestor `0x7CB85fF59D205B07509553bd866F95e9e7bDAb1F`
  - Seasons use the deploy script defaults (`contracts/deploy/001_potion_panic.ts`): weekly 7 days,
    monthly 30 days, ranking delay 1 hour.
- One full funded round run by script and verified on this deployment (2026-12-12): 2 wallets plus 2 NPC seats,
  encrypted deposits confirmed with KMS proofs, 3 sealed chests, 3 encrypted hex flasks against the
  elites and the Warden, private decryption of a player's own loot, encrypted winner selection,
  KMS-verified results and a prize claim by confidential transfer. All 19 transactions with gas and
  latency are in [docs/COSTS.md §3](docs/COSTS.md) and [docs/sepolia-e2e.json](docs/sepolia-e2e.json).
  This was a scripted run (`chain/e2e-sepolia.mjs`), not a browser session. The browser uses the same
  contract calls through `chain/adapter.js`.
- A free Verified Match played by a person in Chrome with MetaMask, the one in the demo video
  (2026-12-14, realm `0xc385517b80d33441a6d440dcb1d50808a5a195975984881b3f2abd5daeac5b65`). The browser sent
  every transaction; the server sent none:
  - [`0x63dd…94f9`](https://sepolia.etherscan.io/tx/0x63dd6f18a3f56754ec70953e3011cac749e216be39ebe938fd9144e963f994f9) join: the one wallet confirmation. It creates the realm from the signed roster and gives
    this match's session key 0.003 ETH of gas.
  - [`0x57fe…83bd`](https://sepolia.etherscan.io/tx/0x57fe88c23e9c8118a0140bd65d8c44302e7f110f35d87fcd14b420a6a0c983bd) a sealed chest opened, signed by the session key (no wallet pop-up).
  - [`0x9c19…bea3`](https://sepolia.etherscan.io/tx/0x9c192f78f5b4a55568cbc71048ef494b2504371ac76e87d00da141134385bea3) an encrypted Hex Flask at an elite: the element was encrypted in the browser.
  - [`0x043f…d081`](https://sepolia.etherscan.io/tx/0x043f2a0d867e2a4e3fe0ec72c5d0f226741bbb1e22b5a25cd1a61e7ece14d081) the match finalized from the server's signed report, with the encrypted scoring.
  - [`0x2e48…45cc`](https://sepolia.etherscan.io/tx/0x2e48823510e598440b52fb95b0ae7d87e6da8d295650c1ce4bdbc12399a645cc) the winner published with a KMS proof: two NPC wizards escaped and the contract
    picked one by comparing their encrypted scores (the player did not escape).
  - [`0x94c3…cd9f`](https://sepolia.etherscan.io/tx/0x94c34d33314da95916580b4da282514df7d54c71d6f01c02de0dab633f15cd9f) the session key's unused gas, 0.002988 ETH, sent back to the player's wallet.
- The refund path works on Sepolia: deposits stranded by two failed attempts were recovered with the
  permissionless `cancelFunding` / `cancelStale` + `claimRefund`. Note that this was on the earlier
  deployment of the contract, which the current one replaced on 2026-12-12
  ([docs/COSTS.md §4](docs/COSTS.md)).

Not done yet:
- A round played on Sepolia by two people in browsers with MetaMask.
- A full season close (ranking and payout) on Sepolia. With 7-day seasons none will close before the
  deadline; the season lifecycle is covered by the Hardhat tests only.

Movement, combat, kills and escapes run on our game server and are attested by it in a signed report, not
proven on chain. That report also decides who can win a funded pool, so the server is trusted for it (see
[ARCHITECTURE.md](docs/ARCHITECTURE.md) and [SECURITY.md](docs/SECURITY.md)).
