# Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (untrusted client)"]
    R[Canvas renderer<br/>art.js / audio.js]
    UI[Menus, HUD, wallet panel<br/>app.js]
    E1[engine.js<br/>practice simulation + prediction]
    CA[chain adapter bundle<br/>viem + @zama-fhe/sdk web()]
    SK[(session key<br/>sessionStorage)]
  end
  subgraph Server["Authoritative game server (Node)"]
    MM[Matchmaker<br/>quick / solo / prize / private]
    SIM[30 Hz simulation<br/>engine.js, holds no secrets in verified mode]
    AT[Attestor<br/>chain-bridge.mjs]
  end
  subgraph Sepolia["Ethereum Sepolia + Zama Protocol"]
    PR[PotionPanicRealms<br/>encrypted profiles, loot, scoring, escrow]
    PS[PotionPanicSeasons<br/>weekly + monthly pools, encrypted top-3]
    TK[cUSDTMock ERC-7984<br/>official registry]
    CP[(FHE coprocessors<br/>+ KMS threshold)]
    RL[Relayer<br/>relayer.testnet.zama.org]
  end
  UI <-->|WebSocket inputs / redacted snapshots| SIM
  MM --> SIM
  SIM -->|gameplay facts| AT
  AT -->|signed roster / action / report attestations| UI
  CA -->|encrypt inputs, user & public decrypt| RL
  UI -->|1 wallet tx: join + deposit + session| PR
  SK -->|gameplay txs: chests, hex flasks, finalize, publish| PR
  PR <--> CP
  PR -->|confidentialTransferFrom / Transfer| TK
  PR -->|season share + encrypted points| PS
  PS --> TK
  AT -->|read receipts + public decrypt of outcomes| RL
  AT -->|read state| PR
```

## Responsibilities

| Layer | Owns | Trust |
|---|---|---|
| Browser | rendering, audio, input, local prediction, practice-mode simulation, encryption of the player's own inputs, private decryption of the player's own secrets | untrusted |
| Game server | matchmaking, rooms, 30 Hz authoritative simulation, input validation, NPC AI, disconnect/AFK/bot takeover, attestations of roster, proximity and the final log, applying verified hex outcomes | trusted for physics and attestations only |
| PotionPanicRealms | encrypted monster traits, encrypted randomness, encrypted hex flasks, sealed loot, encrypted scoring, encrypted winner selection, escrow, refunds, claims | enforced by the contract with Zama FHE + KMS; it accepts the roster and the final report as signed by the attestor |
| PotionPanicSeasons | season pools, encrypted season points, encrypted top-3, rollovers, claims | trustless |

## A verified Hex Flask, step by step
1. The player presses 2 (Frost) near the Thornback Colossus, one of the elites.
   The client sends only "throw a flask, aimed here". It keeps the element to itself (in a Verified
   Match the element is never part of what goes to the server).
2. The server checks range, cooldown, herbs (2) and the flask limit, spawns a sealed flask (visible to all,
   element hidden; only the thrower sees their own potion's colour) and sends only that player an action attestation
   `(realm, HEX, slot, target, actionId, deadline)`. Targets are always monsters: the Warden (entity 4) or
   an elite (5, 6).
3. The browser encrypts the element (0 Ember, 1 Frost, 2 Venom, 3 Arcane) with the Zama SDK. The input
   proof binds it to the contract and the session key, and the session key submits `castHex`. No wallet
   pop-up.
4. The flask "brews" on the elite (seal animation) while Sepolia confirms and the relayer decrypts. In the
   scripted Sepolia run this took 23 to 39 s from encryption to the published tier ([COSTS.md §3](COSTS.md)).
5. The browser reports the tx hash. The server fetches the receipt itself, checks that the `HexCast`
   event matches the attestation, publicly decrypts the result handle through the relayer and calls
   `Arena.applyHexResult`. Everyone sees the damage, critical or ward-shatter effect. The result is the
   tier only; the element is never revealed.
6. If no verified result arrives within 90 s the flask fizzles visibly. A result is never invented.

## Joining, as the player sees it
A small panel walks through the three wallet requests (connect, sign in, join) and says live what is
happening with the join: getting it ready, waiting for your wallet (after 8 s it adds that the request may
be waiting behind your wallet's toolbar icon), sent with its Etherscan link, then verified on Sepolia.
Pressing Verified Match again while a join is waiting only shows that panel again. It never sends a second
join request.

## The session key's transactions
Chests, hexes, finalize and publish can fire in the same second from one session key. They are sent one at a
time, in order, with the key's own nonce counter (sending them in parallel let two take the same nonce, and
Sepolia rejected one; seen in a real match on Dec 13). Only the sending waits in line, not the confirmation.
The key's unused test ETH goes back to your wallet automatically once the realm is settled on chain, never
before: the key pays for finalize and publish.

## How a Verified Match gets settled
Every ending (you escape, you die, time runs out, everyone else is gone) leads to the same steps. The server
signs the final report and also keeps a copy (`GET /api/chain/report?realm=`; it holds no secret, it is the
public finalize() calldata). Your browser then finalizes (retrying up to 6 times and showing the reason on
the left if a try fails), publishes the KMS-verified winners, and only then returns the session key's unused
test ETH. If you go back to the menu or start a rematch first, the same steps keep running in the background.

## A match left open
The player's browser finalizes a Verified Match when it ends. It also keeps the server-signed report in
local storage until the realm is settled. If the tab is closed first, the match stays Active on chain. If the
report was kept here or on the server, your next Verified Match finishes it properly with the new session key (finalize, then
publish the winners), right after you join. Without a kept report, the contract lets anyone close it with
`cancelStale()` 30 minutes after its scheduled
end (deposits, if any, become refunds). The player's own browser does that, never the server: right after
you join your next Verified Match it looks up your open matches (from the contract's events) and closes
each one with the new session key, so there is no extra wallet pop-up. One that is not closable yet is
closed by the same page once it is. The panel on the left shows it with its transaction.
`chain/cancel-stale.mjs` does the same from a terminal.

## Match lifecycle (funded)
```
MATCHMAKING ─ roster signed ─▶ FUNDING ─ all deposits KMS-verified ─▶ ACTIVE ─ signed report ─▶ FINALIZING ─ KMS-verified winners ─▶ SETTLED
                                  │ failed / timeout                     │ server gone (grace)        │ no decryption (grace)        └▶ prize claim, seasons credited
                                  ▼                                      ▼                            ▼
                               CANCELLED (refunds)                   CANCELLED (refunds)          CANCELLED (refunds)
                                                       ACTIVE ─ nobody funded extracted ─▶ REFUNDING (refunds)
```
Free verified realms start ACTIVE immediately and skip escrow.

## Real-time vs verified: what is actually proven
- **Computed on chain under FHE**: the monsters' hidden traits and every random draw, the result of each
  Hex Flask a player throws, chest loot, the satchel that moves to the killer on a kill, the Warden relic,
  the final scores, winner selection, deposits, payouts, season ranking.
- **Attested by the server (trusted)**: the roster, who was where (chest and hex range), and the final
  report: kills, who killed the Warden, NPC chests and who extracted. `finalize` applies that report as
  signed; the contract cannot check it against the match.
- **Not on chain**: movement, projectiles, collisions, HP, NPC decisions, ordinary damage, and the essence
  orbs monsters drop (they show in the HUD but are not part of the on-chain score). NPC Hex Flasks in a
  Verified Match are never sent to the contract: they always count as a plain hit.

So the real-time match as a whole is not trustless. The secrets, the randomness and the money rules (the
split, refunds, no fee) are enforced by the contract, but who receives a funded pool depends on the
server's signed report ([SECURITY.md](SECURITY.md)).

## Repository map
| Path | Content |
|---|---|
| `contracts/` | Hardhat + FHEVM project: `PotionPanicRealms.sol`, `PotionPanicSeasons.sol`, tests, deploy script |
| `chain/` | Browser adapter (`adapter.js` → `web/chain/`), Sepolia end-to-end script `e2e-sepolia.mjs`, `refund-realm.mjs` (refunds for a stuck funded realm), `cancel-stale.mjs` (closes a realm that was never finalized) |
| `server/` | Authoritative multiplayer server, matchmaker, `chain-bridge.mjs` (auth + attestations + verification), `profiles.cjs` (wallet profiles) |
| `web/` | Game client: `world.js`, `engine.js` (shared with server), `art.js`, `audio.js`, `app.js` |
| `tools/` | `economy-sim.mjs`, `export-abi.mjs`, `build-offline.cjs` (builds the offline `play.html`), `start-verified.cjs` (starts the server locally with verified mode, key read from `contracts/.env`) |
| `deploy/` | one-script setup for your own Linux server (`install.sh`, `update.sh`) |
| `docs/` | design, security, economy, costs, deployment, live Sepolia evidence (`sepolia-e2e.json`, `sepolia-refund.json`) |
