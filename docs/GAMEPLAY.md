# Potion Panic: Cursed Realms, gameplay

A 4-minute extraction brawler for 4 wizards. Loot sealed chests, find the secret weakness of the elites and
the Hollow Warden with Hex Flasks, then reach a portal before the curse ring closes. Only what you carry
out counts.

The loop: explore, collect, fight, discover, extract.

The art is painted sprites we generated (see [ASSETS.md](ASSETS.md)) plus procedural effects in
`web/art.js`. All audio is synthesised live in `web/audio.js`. The same simulation (`web/engine.js` +
`web/world.js`) runs in the browser for Play and on the authoritative server for online modes.

## What we cut after playtests (December 2026)

New players were overwhelmed, so we cut the things they had to learn and manage and kept the things that
were fun to react to (the ultimate, the final panic ring, telegraphed rockfalls, visible thorn traps).

- **One consumable.** Herbs are the only resource. Separate potions, a potion inventory and brewing at a
  cauldron are gone. Healing is automatic: below 35% health with 3 herbs you heal at once (H heals sooner if
  you want), and standing by a cauldron heals slowly.
- **One key for Hex Flasks.** E throws the selected element and locks on to the nearest elite or the
  Warden, so there is nothing to aim. C or the mouse wheel changes the element; 1 to 4 throw that element at
  once (touch: tap a flask colour). A flask costs 2 herbs, and its damage depends only on the result.
- **Hexes are for monsters.** Flasks hit the two elites and the Warden. PvP is decided by spells. The
  contract enforces this too: it rejects any other target.
- **One secret per throw.** Flasks no longer have a strength setting paid with essence, and players no
  longer get a hidden bonus element. The contract only takes the encrypted element.
- **No interact key.** Walk into a chest to open it. Stand still in an open portal for 3 s to escape
  (moving or being hit cancels it).

Kept as they were: essence as your score, kills taking the victim's essence, the richest escapee winning,
and the Warden's ward shatter.

The default keys follow the layout most PC action games use: left click casts, right click is the ability,
Space dashes, Q is the Ultimate and E throws a Hex Flask. That is six inputs, with healing automatic.
Settings has a Controls section where every action can be moved to any key or mouse button; keys are stored
by physical position, so they also work on non-English keyboard layouts. Every hint, the skill bar and the
help page show the player's own keys. The one resource decision left is a real one: heal early, or keep herbs
to crack the Warden?

A second round of playtest notes (later the same day) changed the realm itself:

- **Four wizards, not five.** Fights were hard to read with five, and four fills faster when real
  people queue. The four starts mirror each other left and right. The contract has 4 slots too.
- **A lighter forest.** The interior went from about 70 trees to 48 and the ground scatter was cut by about a
  quarter, in rounds of 10 to 15% (picked by fixed seeds, so the layout is the same every match and on
  every device). Chests, bushes, herbs and landmarks kept their places. People were snagging on trunks.
- **Wider bridges.** The three river crossings are about 23% wider (62 to 76 px), so two wizards can pass.
- **One monster camp fewer** (16 to 15), so the grove is about 6% less busy.

## The Alchemist's Camp (every match starts here)

Every match opens in the camp, which is also the queue. The camp is private: each player trains alone
(it runs locally in their own browser) with a training dummy and a passive Practice Golem. The card in the
top right says that you are in a queue, shows a countdown and how many players have joined, and explains
that NPC wizards fill the empty seats.

A coach card first shows "Know your enemies" (slime, imp, golem, the two elites at 1:00, the Hollow Warden
at 1:50, rival wizards). Then it walks you through every action in order. Each step waits until you have
done it, and a ring and an arrow in the world show where to go:

1. Move to the glowing circle.
2. Break the training dummy. It falls apart after a few hits and rebuilds itself a few seconds later.
3. Use your signature ability (right click).
4. Dash.
5. Ultimate (Q). The step names your wizard's Ultimate, such as Meteor or Blizzard.
6. Walk into the chest.
7. Pick up a herb.
8. Heal (automatic below 35% health, or H to heal sooner).
9. Go to the Practice Golem and throw a Hex Flask (E throws and locks on; C or the wheel changes the element). The step also says what a flask costs (2 herbs),
   how many you get in a match (1 per elite, 3 for the Warden) and the four results.
10. Stand still in the portal.

A last card, "How a match goes", sums up the rules before you enter: only essence carried out through a
portal counts; rivals can hit you from the first second and take everything you carry if they beat you;
elites at 1:00 and the Warden at 1:50; portals at 2:30; the curse ring at 3:15; rockfalls and thorn traps.

With Simple controls the wizard only auto-fires at the training dummy in the camp. Outside the "break the
dummy" step it stops firing a couple of seconds after you go idle, so it does not keep shooting while you read.

"Skip training" is always there. The queue lasts 30 seconds (Play: a local timer; Quick Play
`QUICK_TIMEOUT_MS`, 30 s on the server), and 40 seconds before a Verified Match (`VERIFIED_WARMUP_MS`): the
player confirms the join in the wallet meanwhile, and the wallet guide sits beside the camp instead of over
it. A Verified or Prize Match opens only once the join (or every deposit) is confirmed on Sepolia; when that
lands after the timer, the camp runs `JOINED_CAMP_MS` (10 s) more and says so. NPCs fill the empty
seats. In every mode the match starts when the timer ends, whether the training is finished or not
(players found waiting for it confusing). Unfinished steps are simply left; you can train again from
Help. If you finish early you can keep practising until the realm opens.

A Verified Match uses the camp for its one on-chain step. When you queue, the server signs the realm's
roster and the browser asks you to confirm `joinRealm` in your wallet while you train. The card says
"Warming up", then "Waiting for your join on Sepolia" if the timer ends first. The realm opens only after
the join is on chain (the server waits up to 150 s, then cancels; a free realm has no entry fee, so a
late join costs only its gas, and the browser sends the session key's unused budget back). After that the session key signs every flask and chest, so the fight has no pop-ups. Because the
realm's on-chain clock starts at this join, a roster signed in the queue gets 180 s on top of the match
length.

Every match then opens with a 3-2-1-GO countdown (`cfg.countdown`, 3 s). The engine freezes the realm and
the match clock until GO, on the server and in the browser alike. Nothing in the camp touches the network
or the chain, and the golem's weakness there is simulated (and labelled as such). The only exception is the Verified
Match join described above.

## Modes

The landing page lists the on-chain modes first, then Play, then "More ways to play".

| Mode | Where | Secrets | Notes |
|---|---|---|---|
| Verified Match | Server + Sepolia | Zama FHE (via `web/verified.js`) | Free: you against 3 NPCs with real on-chain secrets. Needs a signed-in wallet and a configured deployment. |
| Prize Match | Server + Sepolia | Zama FHE | 2 or more players, test-token entry, testnet only, no platform fee. Only shown as available when the server reports a deployment. |
| Play | Browser only | Simulated (browser crypto) | You against 3 NPC wizards, no wallet. Also works offline (`play.html`). |
| Quick Play | Server | Simulated (server crypto) | Under "More ways to play". Up to 4 humans; NPCs fill empty seats after the queue. |
| Play with Friends | Server | Simulated | Under "More ways to play". Private realm with an invite code; the host starts the match. |

NPC wizards never have wallets, never deposit and never receive payouts.

## Controls

Simple controls are on by default (Settings, Simple controls). The wizard casts its primary spell at the
nearest enemy in range and line of sight, and heals (3 herbs) below 35 % health. The ability, Ultimate and
Hex Flask keys lock on to the nearest target, so no pointer is needed and the cursor is hidden. Holding a mouse button
still aims manually (and brings the pointer back). The assist only produces inputs a player could press, so
the server applies the same rules and cooldowns.

| Action | Keyboard / mouse | Touch |
|---|---|---|
| Move | WASD / arrow keys | Left stick |
| Aim | Mouse | Auto-aims at the nearest target |
| Primary spell | Left click | CAST |
| Ability | Right click | SKILL |
| Dash | Space | DASH |
| Ultimate (charges as you fight) | Q | ULT |
| Throw a Hex Flask (2 herbs, locks on) | E (or 1 / 2 / 3 / 4 for that element) | tap a flask colour |
| Change the Hex Flask element | C or mouse wheel | tap a flask colour |
| Heal (3 herbs) | automatic below 35%, or H | automatic, or H |
| Open a chest, escape | walk into it, stand still in a portal | same |
| Transparent chain demo (Play only) | T, or the button under the wizards list | the button |

All keyboard and mouse keys can be changed in Settings, Controls (click an action, press the new key; a key
already in use swaps over). "Reset to default keys" brings back the table above.

## Transparent chain (a demo of what FHE prevents)

In a Play match, `T` prints what a normal public blockchain would leak: each elite's and the Warden's
weakness, resistance and ward, the loot in every unopened chest, and how much each rival carries. It works
because Play keeps its simulated secrets in the browser. A chest looked at this way keeps the value it
showed when it is opened. In a Verified Match those values exist only as ciphertexts on Sepolia, so the
button just says there is nothing to reveal. It is off in the camp and in server-simulated modes.

## The five wizards you can pick

| Wizard | Element | HP | Speed | Role | Primary / Ability / Ultimate |
|---|---|---|---|---|---|
| Ember, the Firestarter | Ember | 94 | 209 | Burst damage | Fireball / Flame Burst / Meteor |
| Frost, the Snowmancer | Frost | 110 | 202 | Control | Ice Shard / Frost Nova / Blizzard |
| Bramble, the Wild Alchemist | Venom | 112 | 198 | Traps and sustain | Venom Seed / Thorn Trap / Overgrowth |
| Vesper, the Voidwalker | Arcane | 90 | 227 | Mobility | Arcane Bolt / Blink / Void Rift |
| Sol, the Sun Keeper | Ember | 120 | 198 | Defence and healing | Light Lance / Radiant Shield / Sunburst |

A few current numbers from `HEROES` and the ability code in `web/engine.js`: Ember's Fireball does 10
damage with a 1.2 s burn, Flame Burst 17 damage with a 1 s burn, and Meteor 44 damage with a 3 s burn.
Sol's Light Lance does 15 damage. Vesper's Arcane Bolt does 10 damage every 0.29 s.

## Match flow (240 s)

| Time | Phase | Objective shown in the tracker |
|---|---|---|
| 0:00 to 1:00 | Explore | Loot chests and gather herbs. Rival wizards can hit you from the first second, but leave chests alone until 0:20. |
| 1:00 to 1:50 | Elites | The Thornback Colossus and the Hexwing Matriarch appear, each with a hidden weakness. |
| 1:50 to 2:30 | Warden | The Hollow Warden rises (camera zoom and title card). Its ward hides one element. |
| 2:30 to 3:15 | Escape | Portals open. Stand still in one for 3 s to escape with your loot. |
| 3:15 to 4:00 | Final panic | The curse ring closes from 1500 to 300 units. Anyone left outside a portal is lost. |

Rockfalls (telegraphed circles) hit the ruins now and then, and thorn traps in the grass sting and slow.

Phase timings live in `Arena.DEFAULT_CONFIG` and can be overridden per room (`MATCH_CONFIG`).

## Hexes: the confidential mechanic

The two elites and the Warden have secret traits: a weakness and a resistance among the four elements
(the Warden also hides a ward element). You can't see them. A Hex Flask (E) costs 2 herbs and
lands as one of four results:

| Code | Result | Damage |
|---|---|---|
| 0 | RESISTED | 6 |
| 1 | HIT | 20 |
| 2 | CRITICAL | 45 |
| 3 | WARD SHATTERED (Warden only) | 30, and the Warden takes full damage afterwards |

Flask limits per player: 3 against the Warden, 1 per elite (unlimited against the Practice Golem in the
camp).

**Flasks on rival wizards.** Players naturally throw flasks at each other, so a flask on a wizard does
something too: it splashes with its element's effect, and the effect word pops up over the target.

| Element | On a rival wizard |
|---|---|
| Ember | 10 damage and burning for 3 s |
| Frost | 8 damage and slowed for 2.5 s |
| Venom | 6 damage and poisoned for 4 s |
| Arcane | 12 damage and blinded for 2 s (shots go wild) |

A wizard has no secret weakness, so there is nothing to hide: a splash is ordinary combat, resolved by
the game server like a spell. It is never sent on chain (the contract's `castHex` only accepts the elites
and the Warden), it has no per-target limit (only the 2 herbs and the cooldown), and everyone sees the
bottle's colour. In a Verified Match the browser tells the server which kind of target it means: for a
wizard it sends the element and the flag `fw`; for a monster it sends no element at all, so the server
still never learns the element of a hex. NPCs splash rivals now and then too, keeping 3 herbs for healing.

In Play and Quick Play the secrets come from crypto randomness and are
hidden from clients by redaction. In verified matches they are FHE ciphertexts on Sepolia: the contract
receives only your encrypted element and publishes only the result code, so nobody learns which element
you threw. The client shows a sealed flask (vapour column and countdown) until the on-chain result
arrives, with a 90 s timeout.

## Loot and winning

- Chests (12 per realm) hold essence; rare relics are worth more. Essence near you is magnetised in.
  NPC rivals leave chests alone for the first 20 s when a person is playing (in tests, bots otherwise
  emptied 8 or 9 of the 12 in the first 10 s), so people get the first pick.
- Essence is your score: only what you carry out through a portal counts, and the richest wizard who
  escapes wins (on-chain matches count a little differently, see below). The essence counter pops when it grows, and in your first three matches the first chest
  says so in one line ("LOOT = YOUR SCORE").
- A guide arrow around your wizard always points at the next goal: the nearest chest, then the nearest
  elite once they wake, then the Warden, then a portal. It fades out when you get close.
- Defeating a wizard transfers everything they carried to the killer.
- Escaping through a portal banks your essence. The **realm champion** is whoever escaped with the most.
- In a Verified or Prize Match the score that decides the winner is the one kept on chain, and it counts
  three things only: sealed chest loot, satchels taken by kills, and the Warden relic (an encrypted 60 to
  123 for the wizard who kills the Warden). Essence orbs that monsters drop still show in your HUD, but
  they are not part of the on-chain score. When two or more wizards escape, the contract compares their
  encrypted scores; nobody's score is revealed.

## Game feel

- Hit-stop on crits, kills, ward shatters and big hits; screen shake scaled by impact and distance.
- Damage numbers that pop and fade, plus per-element muzzle flashes and impact particles.
- Chunky death bursts, squash and stretch on wizards, and dash afterimages.
- Chests glow, sparkle and pop their lids. Herbs breathe a green light with rising motes, so you spot them
  from afar. Telegraphs flash white just before they land.
- Boss intro with a camera zoom, letterbox and title card. Phase banners with a sting.
- An announcer with exactly three calls, in big letters with a sting and a recorded announcer voice
  (VoiceBosch, CC BY-SA 4.0, credited in [ASSETS.md](ASSETS.md)): **FIRST BLOOD** (the match's first wizard kill, shown to
  everyone), **DOUBLE KILL** (two of your kills within 12 s) and **UNSTOPPABLE** (your third kill without
  dying, once a match). Other kills show a plain "ESSENCE STOLEN". If your own death is the first blood,
  the call plays first and the defeated banner follows, so neither covers the other.
- When a wizard kills a wizard, the victim's essence streams across the screen into the killer as a river
  of gold orbs, so "a kill takes their essence" is visible without reading anything. The HUD counter is a
  gold chip labelled SCORE.
- Low-HP vignette with a heartbeat.
- Kill feed and centre callouts: FIRST BLOOD, DOUBLE/TRIPLE KILL, RAMPAGE, CRITICAL!, DOUBLE HEX!,
  HEX STORM!, SHATTERED!, ELITE SLAIN!, WARDENFALL!, RARE RELIC!, ESCAPED!.
- Extraction: portal swirl with converging motes, a progress ring, slow-mo and an ESCAPED! stinger.
- Off-screen arrow to the nearest portal once portals open.
- **Reduce motion** (Settings, defaults to the OS `prefers-reduced-motion`) disables shake, flashes,
  freeze-frames, slow-mo, the boss camera move and CSS motion, and trims particle counts.
- Particles come from one pool capped at 720 and are culled off-screen. Glows and lights are drawn
  from cached sprites, with lighting at half resolution.

## Your wallet is your account

Connect a wallet and sign one message (Sepolia, no transaction) and you are logged in. The landing page
then shows a small record strip (matches, wins, escapes) and the profile page shows:

- totals: matches, wins, losses, escapes, wizards defeated, critical hexes, best loot;
- mastery level per wizard, which also shows on the wizard picker;
- the last 40 matches with mode, wizard, result, loot and XP;
- prizes won, read straight from the realm contract (amount and whether it was claimed);
- the weekly and monthly seasons, read from the season contract: the pool, how many wizards play, your own
  counted Prize Matches and how many more you need to be ranked, and your season points, which only you can
  reveal. The top 3 stay sealed while a season runs (the points are encrypted, so nobody can rank them, not
  even the server); once a season is ranked and published, its top 3 show with their rewards, with a Claim
  button and its deadline for a winner. Profiles and match history are never reset between seasons.

Where each number comes from matters, so the page says it: online and verified matches are recorded by
the game server from its own match log, and the browser cannot change them. Practice matches run in the
browser, so the browser reports them, the server clamps them to what one match can produce, and they are
marked "self-reported". Who won a verified or prize match is decided by the contract, so those rows read
the winner and the prize from Sepolia instead of from the server. Profiles live in `data/profiles.json` on
the server (addresses, names and public match facts only, never a key or an encrypted value).

Without a wallet you play as a guest and progress stays in this browser.

### Usernames

You pick a username on the landing page or in your profile ("Change name"). Until you do, you play under
your wizard's name. A username is 3 to 16 letters, numbers, spaces, `_`, `-` or `.`, and it has to pass a
word filter (`web/names.js`) that blocks profanity, slurs, hate and extremist terms, sexual terms and names
that look like staff. The filter also catches the usual tricks: spacing, symbols, look-alike digits
("sh1t"), stretched letters and accents. The browser checks as you type and the server checks again, so a
modified client cannot get around it.

With a wallet the name belongs to the wallet: it is stored on your profile, it is unique across wallets
(ignoring case and spacing), and the game server always uses it for that wallet in online matches, whatever
the browser sends. If you chose a name as a guest first, it moves to your wallet the first time you sign
in. As a guest the name is kept in this browser. Your username is what other players see above your wizard,
in the wizard list, on the results screen and on your profile.

## Progression

- **Hero mastery XP** per wizard: 40 per match, +35 escape, +60 champion, +18 per wizard defeated,
  +8 per chest, +12 per critical, +25 per ward shatter, +20 per elite, +45 Wardenfall.
  Level L→L+1 needs 50·L·(L+1) total XP. The results screen fills the XP bar and plays a level-up sting.
- **Daily challenge**: one of seven, picked deterministically from the date.
- **Achievements** (10), announced with toasts.
- **Results screen**: animated stat counters, an MVP badge for the most impactful wizard, standings.

Mastery and achievements are cosmetic and never touch the chain or match balance.

## Balance

Measured with `npm run sim` (NPC-only matches, `tests/sim-util.cjs`) and enforced by
`tests/balance.test.cjs`, which runs 120 matches from seed 9000 and asserts:

- under 15% of matches with no winner;
- average duration between 120 s and 240 s;
- extraction rate between 0.25 and 0.8;
- every wizard's win index between 0.5 and 1.6;
- the boss dies sometimes;
- elites die in most matches;
- all four hex results occur.

Monster spawns keep at least 230 units from wizard spawns, and monsters ignore wizards for the first 5 s.

**Duels (2026-12-12).** Playtesting showed wizards rarely fought each other, so rivals now pick fights
more often. NPCs notice a wizard from further away (520 to 760 units instead of 380 to 560), hunters
track one across the map once the elites are out, and NPCs are more aggressive in every phase. A human
got a 35 s grace period before NPCs came after them (removed later the same day, see below).
Simple controls now also shoot a rival who walks within 340 units, not only one who attacked you first.
Over 40 NPC-only matches, wizard kills went from 0.65 to 1.0 per match. Vesper became too strong in
the longer duels and Sol too weak, so Vesper has 90 HP (was 94) and fires every 0.29 s (was 0.27), and
Sol has 120 HP (was 108). Win index after the change, 120 matches each: seed 9000
[1.11, 1.08, 0.89, 1.02, 0.88], seed 4000 [1.21, 0.65, 0.99, 1.45, 0.70] (Ember, Frost, Bramble,
Vesper, Sol).

**Simpler and fiercer (2026-12-12, later).** There is no opening truce and no grace period any more:
wizards, NPCs included, can hit each other from the first second (`cfg.truce` and `cfg.humanGrace` are 0;
the truce still works if a server sets it). To make the game about 8 % easier, a human takes 8 % less
damage from monsters, NPC wizards and the ring (`cfg.npcDamage` 0.92); human against human is unchanged.
Win index after this change, 120 matches each: seed 9000 [0.95, 0.83, 1.09, 1.35, 0.74], seed 4000
[1.04, 0.78, 0.87, 1.59, 0.71].

**Difficulty that grows with you, and NPCs that fight (2026-12-13).** Playtest feedback: dying too soon,
and NPC wizards that hardly fought each other or the player.
- Difficulty follows how many matches you have played, never chance: 0.87 for your first match (13 %
  easier), 0.91, 0.94, 0.97, then 1.0 from the fifth, rising by 0.01 a match to 1.1 (`difficultyFor`).
  Play counts your matches in the browser; online, the server uses the least experienced person in the
  room. People take 15 % less damage from monsters, NPC wizards and the ring at normal difficulty
  (`cfg.npcDamage` 0.85), times the difficulty.
- The NPC seats get skill tiers around that difficulty, shown in the wizard list: Novice (x0.85), Adept
  (x1) and Veteran (x1.15). Skill sharpens aim and reactions, raises aggression a little and scales the
  damage the NPC deals to people. Bot-only matches (and so the balance numbers above) are unaffected.
- NPCs notice rivals from further away (up to 900 units), are more aggressive while exploring, and when
  nobody is in sight they go looking for the nearest rival after the first 12 s. A person counts as a bit
  closer than they are, so NPCs do come for you, but still never two at once. Measured over 60 matches
  with one person on auto-guard: hits between wizards in the first minute went from 13.6 to 20.8 per
  match, and wizard kills from 0.75 to 0.92.
