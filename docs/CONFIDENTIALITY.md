# Confidentiality design: why Potion Panic needs encrypted state

Potion Panic is an action extraction game. Real-time movement and combat run on our game server. The
secrets that decide who wins live on Sepolia as FHE ciphertexts in
[`PotionPanicRealms`](../contracts/contracts/PotionPanicRealms.sol) and
[`PotionPanicSeasons`](../contracts/contracts/PotionPanicSeasons.sol). This document lists every secret,
who can read it, how it is created and used, what is revealed, and what can still be inferred.

> FHE is not the only confidentiality tool. A trusted server, TEEs, or ZK proofs with commitments could
> cover parts of this. What FHE gives us is persistent encrypted state that anyone can compute on, with
> outcomes verified by the Zama KMS, and no single party (including us and our game server) ever holds
> the plaintext.

## 0. The three confidential mechanics (December 2026)

After playtests with new players we cut the hex rules down. A Hex Flask now carries an encrypted element
and nothing else, it can only target monsters (the two elites and the Hollow Warden), and players no longer
get a hidden per-player bonus element. The deployed contract enforces all three: `castHex` takes only the
element and reverts with `BadArgument` for any target that is not entity 4 (the Warden), 5 or 6 (the elites).

Evidence: [`sepolia-e2e.json`](sepolia-e2e.json) (a scripted funded round with two wallets on the current
deployment), [`sepolia-refund.json`](sepolia-refund.json) (cancel and refunds, recorded on the earlier
deployment that the current one replaced), `contracts/test` (Hardhat, FHEVM mock) and `tests/` (engine,
server, balance).

| Mechanism | FHE operations | Private | Public | Why it matters in play | Evidence | Limits |
|---|---|---|---|---|---|---|
| Confidential combat: hex weakness of the elites and the Warden (`castHex`) | `randEuint8(4)` for weakness (and ward on the Warden), `randEuint16` mod 3 for the resistance offset, `eq`, `select`, `and`, `not`, `or`, `makePubliclyDecryptable` on one tier value | each monster's weakness, resistance and ward; the thrower's element | the tier: 0 resisted, 1 normal, 2 critical, 3 ward shattered | finding the weakness is the core of every elite and Warden fight, and nobody learns your element | 3 real hexes on Sepolia in the scripted round (2 NORMAL, 1 CRITICAL), 23 to 39 s end to end ([COSTS.md §3](COSTS.md)); Hardhat tests | the tier is public, so players who share notes can narrow traits down |
| Confidential loot: sealed chests, satchels, Warden relic (`openChest`, `finalize`) | `randEuint8(16)` ×2, `add`, `eq`, `select`, `allow` to the owner and session key | chest value, carried essence | that a chest was opened, and by whom | players gamble on unknown chests and on unknown rival satchels | e2e: 3 sealed chests, owner decrypted their own loot in 4.8 s | a kill tells the killer the victim's satchel size (through their own new total) |
| Confidential competition: encrypted scores and an FHE winner (`finalize`, `publishResults`) | `min`, `shl`, `add`, `randEuint8()` tie-break, `gt` + `select` argmax twice (prize winner, arena winner), `makePubliclyDecryptable` on 2 slot indexes, `FHE.checkSignatures` | every score, including the winner's | the winning slot indexes only | you never know if you are ahead: escape early or risk more | e2e: winners decrypted in 3.2 s, prize of 1.60 cUSDTMock paid | the server-signed kill and extraction log is trusted (see §4) |
| Settlement (ERC-7984 escrow, `claimPrize`, refunds) | `confidentialTransferFrom`, `eq(transferred, entry)` deposit check, encrypted payouts | balances, deposited amounts | entry size, pool size, who joined, whether each deposit check passed, who won, the prize amount and the season share | no fee, 80/15/5 split, refunds on failure | e2e prize claim; 2 refunds via `cancelFunding` / `cancelStale` on the earlier deployment | see the privacy limits below |
| Seasons (`rankBatch`) | encrypted sums, encrypted top-3 | per-player points | the top-3 positions | weekly and monthly pools | Hardhat tests | not run on Sepolia yet (no season has closed) |

**Probing.** Each hex needs a fresh server attestation (in range, right now) and costs 2 herbs in the game.
The contract allows one flask per player per elite and three per player against the Warden, and the
Warden's ward can be shattered once per realm. There is no way to query a trait without paying for an
attested, rate-limited throw.

**Latency never freezes play.** A verified flask is shown as a sealed flask (visible to everyone, element
hidden) while Sepolia confirms. The game keeps running, and the result lands later or the flask fizzles
visibly after 90 s. A result is never invented.

**Privacy limits.**
- Wallet addresses, who joined a realm and who won are public. The entry is fixed and public, and so are
  the prize amount and the season share: `RealmSettled` and `PrizeClaimed` emit them and `getRealm`
  returns `prizeAmount`. The token movements themselves are confidential ERC-7984 transfers. What stays
  private is balances and every score.
- The result of each deposit check is public. A failed check shows that the wallet held less than the
  entry, and a passed one that it held at least the entry.
- Hex outcomes are public on purpose: the damage has to be applied for everyone.
- Transaction timing shows when a player threw a flask or opened a chest (the game shows that anyway).

**Checked against the official docs (December 2026).** Bounded `randEuint8` calls use powers of two (4, 16,
64), as the docs require. The resistance offset uses `randEuint16() % 3`; 65,536 is not a multiple of 3,
but the bias is below 0.002 %. Public decryption uses `makePubliclyDecryptable` plus
`FHE.checkSignatures(handles, abiEncodedCleartexts, proof)`, with the handle order matching the cleartext
order and a state-based replay guard (`publishResults` only runs in `Finalizing`). Inputs go through
`FHE.fromExternal` with the input proof, every stored handle gets `allowThis`, and both contracts inherit
`ZamaEthereumConfig`. The 4-way argmax costs well under 0.9 M HCU (sequential), well under the documented
20 M per transaction and 5 M depth limits.

## 1. Encrypted vs public state

| Data | Where | Encrypted? | Who can decrypt | Revealed result |
|---|---|---|---|---|
| Elite and Warden weakness | `Profile.weakness` (`euint8`) | yes | nobody (contract-only ACL) | only through the hex tier |
| Resistance | `Profile.resistance` | yes | nobody | only through the hex tier |
| Warden ward element and "ward broken" flag | `Profile.ward`, `Profile.wardBroken` (`ebool`) | yes | nobody | tier 3 "ward shattered", once |
| Hex Flask element thrown at an elite or the Warden | encrypted input (`externalEuint8` + proof) | yes | nobody, not even the server | the tier |
| Hex Flask thrown at a rival wizard (a plain splash) | not encrypted, never on chain | no | everyone (its colour and effect show) | everything: there is no secret in it |
| Carried essence (loot satchel) | `_carried` (`euint32`) | yes | owner and their session key | never publicly |
| Chest contents | generated at opening (`randEuint8`) | yes | the opener | never publicly |
| Final score | `_finalScore` | yes | that player | never publicly |
| Prize and arena winner | `_prizeWinnerEnc`, `_arenaWinnerEnc` (`euint8`) | yes until settlement | public after KMS decryption | slot index only |
| Deposit success | `_depositOk` (`ebool`) | yes until verified | public | ok or failed |
| Deposited amount | `_deposits` (`euint64`, result of the ERC-7984 transfer) | yes | the depositor | |
| Confidential token balances | cUSDTMock (ERC-7984) | yes | the holder | |
| Season points | `PlayerSeason.points` | yes | that player | never publicly |
| Season top-3 | `_topIdx` | yes until ranking is done | public after KMS decryption | 3 positions only |
| Position, HP, animations, kills, extraction, chest *opened* flag, entry amount, pool size | server / chain | no, public by design | everyone | |

Raw profiles are never granted to any address except the contract itself (`FHE.allowThis`). The test
suite checks that players, the attestor and the deployer cannot user-decrypt them and that they are not
publicly decryptable (`never grants anyone ... decryption rights on raw profiles`). Joining a realm creates
no per-player secret at all (`joining creates no extra per-player secret`).

## 2. Each secret in detail

### A. Encrypted monsters
- **Generation.** Lazily, the first time anyone throws a flask at a monster in a realm (`_profile`):
  `weakness = randEuint8(4)`, `resistance = (weakness + 1 + (randEuint16() mod 3)) mod 4`, and for the
  Warden an independent `ward = randEuint8(4)`. The offset is independent randomness, so learning the
  weakness narrows the resistance to 3 options but never pins it down. The ward may even equal the weakness.
- **Why lazy.** The player whose transaction first touches a monster pays for its randomness. NPCs and
  the platform pay nothing, and untouched monsters cost nothing. The randomness is created inside the same
  transaction that uses it and stays encrypted, so it cannot be previewed, picked or rerolled. Reverting the
  transaction reveals nothing, and players cannot recreate a realm without a new server-signed roster.
- **Computation** (`castHex`). `element = spell & 3`;
  `tier = eq(element, weakness) ? 2 : eq(element, resistance) ? 0 : 1`. On the Warden:
  `shatter = eq(element, ward) AND NOT wardBroken`, and a shatter sets the tier to 3.
- **Revealed.** The tier alone, through `makePubliclyDecryptable`. The game server reads it from the
  relayer and applies the damage. Nothing else is revealed, not even the element.
- **Targets and limits.** Only entity 4 (the Hollow Warden) and entities 5 and 6 (the elites). Wizards
  cannot be hexed; the contract reverts. One flask per player per elite, three per player against the
  Warden. Each throw needs a fresh server attestation ("you are in range, now") and 2 herbs in the game.
  The ward can be shattered only once per realm.
- **What a transparent chain would do.** The weakness would be readable from storage (`eth_getStorageAt`)
  and everyone would always throw the critical element, so the discovery mechanic would be gone.
  Commit-reveal is not enough either: the outcome depends on two hidden inputs (the player's element and
  the monster's trait), it has to be computed without revealing either one, again and again, by different
  players, over persistent state. Commit-reveal eventually reveals the committed value, and the committer
  has to stay online to reveal it.

### B. Hex Flasks
- The flask's element is an encrypted input made in the browser with the Zama SDK and bound to the
  contract and the player's session key by the input proof. Our server never sees it.
- A flask costs 2 herbs in the game and nothing on chain beyond gas. Damage depends on the published tier
  only.
- Rivals see a sealed flask and a tier, never the element. A CRITICAL tells them that you found the
  weakness, but not which element it is, so they cannot simply copy your discovery.

### C. The Warden's ward
- The ward element and the broken flag are encrypted. Outcome tiers are resisted, normal, critical and
  ward shattered. Shattering removes the Warden's damage reduction and staggers it for everyone, so the
  whole realm competes for it.
- Three flasks per player limit how much each player can learn.

### D. Encrypted loot
- A chest's value is generated when it is opened: `8 + randEuint8(16)`, plus 48 for a rare relic with
  probability 1/16. The chest bitmap prevents opening twice, and the server attests "slot X reached chest Y
  first". Killing the Warden grants an encrypted relic of `60 + randEuint8(64)`.
- A kill moves the victim's sealed satchel to the killer with an encrypted add. Only the killer can work
  out the amount, by decrypting their own new total.
- On a transparent chain, public chest values would remove exploration and let everyone route to the best
  chests, and public satchels would make picking a target trivial.

### E. Confidential scoring and winner selection
- `finalize` (permissionless, takes the server-signed report) applies kills, NPC chests and the Warden
  relic in order. Then for every extracted slot it computes `key = (min(score, 2^24-1) << 8) + randEuint8()`
  (the random low byte is a fair tie-break) and runs an encrypted argmax (`gt` + `select`) twice: the prize
  winner among funded, extracted humans, and the arena winner among all extracted slots, NPCs included.
- Only the winning slot indexes are made publicly decryptable. `publishResults` checks the KMS signatures
  with `FHE.checkSignatures` before anything is paid. Nobody else's score is ever revealed.
- With at most one candidate the answer is already public, so no decryption is requested.
- With public scores, players could see exactly how much rivals carry and leave the moment they are
  ahead. The extraction decision would stop being a decision under uncertainty.

### F. Confidential settlement (ERC-7984)
- Deposits use the official cUSDTMock ERC-7984 wrapper from the Zama Sepolia registry. The contract pulls
  `entry` with `confidentialTransferFrom`. ERC-7984 silently transfers 0 when the balance is too low, so
  success is checked homomorphically (`eq(transferred, entry)`) and only that boolean is decrypted and
  verified (`confirmDeposit`). A realm starts only after every human's deposit is verified.
- The entry amount and pool size are public by design, since players need to know what they are playing
  for. Balances and scores stay confidential. The deposit check is public, though: it shows whether each
  wallet held at least the entry when it joined, and nothing more about its balance.

### G. Seasons
- Per-player season points are encrypted sums. The season contract keeps an encrypted top-3 using bounded
  batches (`rankBatch`) and decrypts only the three positions. Players can decrypt their own points.

## 3. What can still be inferred
- **Hex outcomes are public.** Everyone sees "CRITICAL on the Thornback Colossus". A critical shows that
  the thrower's element matches the weakness, but not which element it was. Players who pool what they saw
  off-chain can narrow traits down. That is intended social discovery, and the flask limits bound it.
- **Kills** tell the killer the victim's satchel size (through their own new total).
- **Who extracted and who won** is public. The winner's score is not.
- **Seasons**: the number of matches each player recorded is public (it gates eligibility). Points are not.
- **Timing**: transaction timing shows when a player opened a chest or threw a flask (also visible in game).

## 4. Trust assumptions
| Party | Trusted for | Cannot |
|---|---|---|
| Game server (attestor key) | correct movement, collision and combat simulation; truthful attestations of the roster, proximity (chest, hex) and the final report, which decides who extracted, the kills, who opened which chest and who gets the Warden relic | decrypt anything, read or pick any random draw or hex result, move funds outside a realm's own pool split, block refunds (timeouts make funded realms refundable) |
| Zama protocol (coprocessors + KMS threshold) | correct FHE evaluation and threshold decryption | |
| Players / clients | nothing (inputs validated by the server, outcomes verified on chain) | |
| Contract owner | rotating the attestor and allocation for future realms only | change active realms, touch escrow or season funds (no such function exists) |

The real-time game is not trustless. The server signs the roster and the final report, and the contract
applies that report as signed. So a dishonest or compromised operator could fake kills, extractions,
chest ownership or Warden kills (the contract does not limit Warden relics to one per realm), and that way
it could redirect a funded pool, for example by seating its own wallet in a funded realm and reporting
only that wallet as extracted. What it cannot do is read the players' confidential values, choose any random
draw, or move tokens outside the realm's own split (80 % prize, 15 % and 5 % seasons, or refunds). Each realm
keeps the attestor it was created with, so rotating the attestor does not affect realms created under the
old key. See [SECURITY.md](SECURITY.md).
