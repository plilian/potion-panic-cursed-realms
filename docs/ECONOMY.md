# Economy and mechanism design

The goal is a small, fair, self-contained testnet prize mechanic that makes funded matches feel like they
matter. It is not meant to earn anything. The contracts enforce every rule below. The numbers can be set
per deployment, but each realm takes a snapshot of them, so a running match or season can never be changed.

## Hard rules (enforced on chain)
- 4 wizard slots. NPCs fill empty slots, never deposit and never receive money.
- A funded realm needs at least 2 humans, each joining with their own wallet transaction.
- Pool = `entry × confirmed humans`. Nothing else goes into the pool (no platform or NPC subsidy).
- No platform fee. Every confirmed deposit ends up as (a) the prize winner's reward, (b) the weekly pool,
  (c) the monthly pool, or (d) a refund. There is no withdraw or fee function at all.
- Conservation (public ledger, asserted in tests):
  `confirmedDeposits = prizeAllocated + seasonAllocated + refundAllocated + outstanding escrow`.
- Refunds happen when funding fails or times out, when the server never finalizes, when the decryption is
  never published, or when no funded human extracted (then nothing goes to the seasons). Losing or
  abandoning a match never refunds, as long as the result is settled in time: `finalize` within 30 minutes
  of the scheduled end, and `publishResults` within 2 hours of `finalize`. After that anyone can call
  `cancelStale`, which turns the match into refunds, while `finalize` and `publishResults` also stay
  valid, so whichever lands first wins. Players' browsers settle right after the match, so this only
  happens when nobody settles it in time. A funded match where two or more slots extracted always waits
  for the arena winner's decryption (status Finalizing), even when its prize winner is already known at
  `finalize`.
- Gas never comes out of the pool. Players pay their own gas; the server pays nothing and never sends
  transactions.

## Entry amount: 1.0 cUSDTMock (1,000,000 base units, 6 decimals)
Why this amount:
- **Token availability.** The official Sepolia registry lists `cUSDTMock`
  `0x4E7B06D78965594eB5EF5414c357ca21E1554491`, which wraps a mock USDT with a public `mint` (up to
  1,000,000 tokens per call). Test tokens are free, so the amount does not create scarcity.
- **The friction is in the steps, not the size.** One-time setup is mint, approve and wrap (3 wallet
  confirmations from the in-game wallet panel). Approving the realm contract to pull the entry
  (`setOperator`) is one more confirmation; that approval lasts 7 days and is asked again at the next
  Prize Match join after it runs out. Otherwise it is one confirmation per match. A smaller entry such
  as 0.1 removes no friction and makes amounts harder to read; a larger one gains nothing on testnet.
- **Readability.** With an entry of 1.0 the in-game text stays simple: "2 players, winner gets 1.60,
  seasons get 0.40".
- **Rounding.** With 6 decimals and basis-point splits, the smallest allocation of a 2-player match is
  0.10 (the monthly 5 % of a 2.0 pool), far above 1 base unit. Remainders always go to the monthly pool, so nothing is lost.
- **Gas is the real cost.** In our scripted Sepolia round a funded match used about 10.4 M gas per
  player, plus about 1.2 M once per wallet for the token setup (mint, approve, wrap, `setOperator`)
  ([COSTS.md §3](COSTS.md)). The match share is about 0.010 ETH at 1 gwei, and negligible at the Sepolia
  gas prices we saw. It is paid in SepoliaETH and has nothing to do with the token entry. (The simulation
  below uses the FHEVM mock gas from [COSTS.md §1](COSTS.md), which is 2 to 5 times lower than Sepolia;
  its token allocation results do not depend on gas.)
- Set by `PRIZE_ENTRY_UNITS` (server roster) and capped by `maxEntry` (contract, default 5.0).

## Allocation: 80 % winner, 15 % weekly, 5 % monthly
We simulated this with [`tools/economy-sim.mjs`](../tools/economy-sim.mjs) (28 days, the same rules as the
contract, at most 4 humans per match). Full output: [economy-sim-output.md](economy-sim-output.md). Key rows:

| scenario | allocation | avg prize (× entry) | avg weekly pool (× entry) | month pool (× entry) |
|---|---|---|---|---|
| 2 active players | 90/10/0 | 1.80 | 5.4 | 0 |
| 2 active players | **80/15/5** | **1.60** | **8.1** | **10.8** |
| 2 active players | 70/20/10 | 1.40 | 10.8 | 21.6 |
| low activity (20 players) | 80/15/5 | 1.87 | 12.4 | 16.5 |
| medium activity (60 players) | 80/15/5 | 2.59 | 91.1 | 121.5 |
| high activity (200 players) | 80/15/5 | 3.00 | 515.5 | 687.3 |

Why 80/15/5:
- Even the smallest funded match (2 players) pays the winner 1.6 times the entry, a net +0.6. At 70 % the
  winner of a 2-player match nets only +0.4, which is a weak reason to risk the deposit.
- Seasons still matter at low activity. With 20 players the weekly pool reaches about 12 times the entry
  and the monthly about 16 times, so a weekly champion earns about 6 times the entry.
- The monthly pool is a slow accumulator, not a competitor. 5 % over 4 weeks is about the size of one
  weekly pool, so the monthly title rewards consistency without starving the weekly seasons.
- Weekly and monthly run at the same time from the same match allocation. Each match contributes once to
  each track, and the two shares are separate slices of the pool, so nothing is counted twice. Running both
  in one contract avoids splitting small pools across formats.

## Season ranking and anti-farming
- Points per funded match = `min(extracted loot, 150) + 25` for extracting, `+ 50` for winning the prize;
  0 if you did not extract. Killing NPCs gives nothing directly: you have to extract with loot to score.
- Only the first 15 (weekly) or 40 (monthly) matches count per player, and you need at least `minMatches`
  (default 3) to be ranked. The top 3 are paid 50 / 30 / 20 (65 / 35 with two eligible players, 100 with
  one). With the tens of players we expect, a top 3 keeps individual rewards large (at least 2 times the
  entry at low activity) while still paying more than one player.
- Grinder test (average skill, 4 times the match volume, medium activity): 154 matches, 146 in deposits,
  109.6 in prizes and 0 season rewards. In this simulation volume alone did not win a season; the cap and
  the per-match normalization did their job. Being ranked needs only the minimum number of matches, not a
  minimum of points, so at low activity (three or fewer eligible players) a player with zero points still
  places and gets paid.
- Ties go to the player who first recorded a match in that season. The rule is in the code before the
  season starts.
- Season boundaries: a match counts for the season that contains its activation time. If that season has
  already started ranking (because the match settled very late), it counts for the next season of the track.
- Anyone can run the ranking, in bounded batches (about 1 M HCU per participant, so 10 to 15 per transaction).
  Ranking and publishing the winners are not automatic: someone has to send them (the game has buttons
  for it), and there is no fallback that does it by itself.
- An empty season (nobody with the minimum matches) rolls its whole pool over.
- Winners can claim until two season lengths after the season ends. The window counts from the season's
  end, not from when the winners were published. If nobody ranks and publishes in time, the claim window
  can run out, and the unclaimed rewards then roll into a later season of the same track
  (`sweepUnclaimed`). Until someone ranks and publishes, the pool stays in that season.

## Scenario notes
- **1 active player**: funded matches are impossible (they need 2 humans), so only free play. No money moves.
- **NPCs often win**: an NPC can win the arena, but the prize still goes to the best funded human who extracted.
- **Many failed extractions** (25 % base extraction rate): 325 of 807 matches refunded, and conservation holds.
- **Cancellations** (3 % funding failures in the model): deposits are refunded; only gas is lost.
- **Uneven skill**: over a month the low-skill third loses 59 to 79 % of its deposits and the high-skill
  third gains 50 to 92 % (scenarios with 5 or more players). It is a skill game, and the amounts are
  testnet tokens.

## Costs
Gas and HCU per transaction are in [COSTS.md](COSTS.md): §1 has the FHEVM mock figures with HCU, §3 has
the scripted Sepolia round. From that round: a funded `joinRealm` used 2.2 to 2.8 M gas, `openChest` 0.73
to 0.83 M, `castHex` 1.6 M on an elite and 2.3 M on the Warden, `finalize` 3.65 M, `publishResults` 2.52 M
and `claimPrize` 1.07 M. On the mock, every transaction stays far below the 20 M HCU per-transaction limit.
