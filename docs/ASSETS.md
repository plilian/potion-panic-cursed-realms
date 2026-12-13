# Assets and third-party material

## Art

### Painted sprites (made by us for this game)
The key art, logo, props, interactables, monsters, elites, the boss and all UI icons were made by us for
this game. The source sheets are kept outside the repository (`assets/incoming/`, git-ignored). `python tools/slice-art.py` cuts them into individual sprites in
`web/assets/art/` (55 files, about 1.8 MB, WebP), writes `manifest.json` and `manifest.js`, and makes the
ward-broken boss variant by erasing the painted sigil ring.

### Wizard animation frames (made by us for this game)
Each of the five wizards has an action sheet (12 poses), a turnaround sheet and a walking sheet in
`assets/incoming/` (`heroact-*.webp`, `heroturn-*.webp`, `herowalk-*.webp`). `python tools/slice-heroes.py` cuts them into one atlas per wizard
(`web/assets/art/heroAnim-*.webp`, 26 frames each), at the same body height and with the feet on one line, and
adds them to the manifest. The game only uses frames that show the same action for all five wizards: idle,
two walk steps, front, back and both side views, dash, cast, power swirl, hurt, channel, victory and down.
The sheets' item cell (a potion for some wizards, a chest for others) and shield cell (only fits Sol's
ability) are left out. Spells and flasks use the cast frame, abilities the swirl, and the Ultimate gathers
power (channel) before the swirl. The walk cycle advances with the distance covered, so feet do not slide.
Walking picks one of 8 directions from the body angle: the walking sheet has a pose for each direction and
three strides toward the camera (a real step cycle); the two front diagonals use the action sheet's steps. `web/art.js` picks the
frame from what the wizard is doing, bakes it with the same light, bevel, rim and ground shadow as the
other sprites, and draws it through the mesh rig so the cloak and head keep moving between frames. Pose
changes blend over a few hundredths of a second. Each wizard keeps a body angle that turns at a fixed
speed toward where it walks or aims, and the view follows that angle (side, three quarter, front, back), so
an about face passes through the views facing the camera instead of flipping. A spell cast on the move
keeps the walk going and thrusts the staff, instead of freezing in the standing cast pose. The engine only
records which action happened, and that has no effect on the rules. Two pixel-art sheets we were given were left out because their style does not match and only
some wizards had full walk cycles. If an atlas is missing, the wizard falls back to the single painted image.

### Monster turnarounds (made by us for this game)
The slime, imp, golem, Thornback Colossus, Hexwing Matriarch and Hollow Warden each have a turnaround sheet
(`assets/incoming/monturn-*.png`: front, back and both sides). `python tools/slice-monsters.py` cuts them
into `web/assets/art/mon-<kind>-<view>.webp` at the same body size as the old single sprites. Monsters turn
like the wizards: a body angle eases toward where they face and the view follows it. The Warden sheet has
two right-facing side views, so its left view is a mirror. The old single sprites stay as the fallback,
and the Warden's sigils are still cut from its old art.

At runtime `web/art.js` bakes each sprite once into a pre-scaled canvas and builds white and red silhouettes
for hit flashes and attack windups. Monsters are animated by a mesh rig (`drawRig`). Each sprite becomes a
small grid whose vertices are moved by a per-character rig function, and each cell is drawn with the affine
transform of its displaced quad:
- wizards, only when their animation atlas is missing: alternating stride, staff raise and thrust on cast, head nod, cloak trail, breathing;
- imps: wingbeats;
- golems and the Hollow Warden: arm swing, stomp and windup lift.

The Warden's four ward sigils are cut out of the boss art and orbit it, then burst when the ward breaks.
Killed monsters dissolve. Small on-screen sprites use a coarser mesh. Elements without a painted sprite keep
their procedural drawing.

### Painted UI, map textures and effects (art rounds 2 to 4)
All of these sheets were also made by us for this game. The
originals are in `assets/incoming/` (git-ignored). `python tools/slice-ui.py` cuts them up, then `python tools/ui-parts.py`
splits the wide pieces.
- **UI kit** (`ui-kit`, `menu-kit`, `hud-kit`): `web/style.css` uses these frames, buttons, toggles, slots
  and rings for every screen.
  - Panels are 9-sliced with `border-image`.
  - Buttons, bars, tags and feed ribbons are built from a left cap, a centre ornament, a right cap and a
    1-pixel stretch strip, so gems and leaves never stretch at any width. The gold buttons (which have a
    gem-and-leaf crest and a bottom point) use a rebuilt middle instead: clean top and bottom mouldings
    around the plain body texture (`-mid`), with the crest (`-ct`) and point (`-cb`) as soft-edged overlays.
  - Characters get depth at load time (`volume()` in `web/art.js`): one key light from the upper left,
    applied after each facing is flipped so it stays consistent; a soft bevel lights the edges facing the
    light and shades the far edges; a cool rim keeps silhouettes readable; feet fall into shade. Every
    actor also casts a soft silhouette shadow onto the ground, sheared away from the light, which shrinks
    when it jumps or hovers.
- **Mockups** (`mock-menu`, `mock-hud`): style references only. The real screens are built from the kit
  pieces with live text.
- **Title, hero cards and result banners**: the menu logo, the hero card in the wizard picker, the results
  banners (Victory / Escaped / Defeated), and the in-match pops for Escaped, Defeated and Warden Slain.
- **Ground** (`ground-grass/dirt/stone/moss`): seamless tiles that fill the baked ground canvas, including
  paths, ruins, cauldron sanctums, the bog and hidden glades.
- **Landmarks**:
  - the rune circle is the floor of the Warden's arena;
  - the rope bridge spans the three river crossings;
  - the corner wall replaces the drawn ruin walls.
- **Spell effects** (`fx-*`, on black, drawn additively): the projectiles (fireball, ice shard, venom seed,
  arcane orb, light lance, imp orb) and the impact flashes for each element.


### Procedural (code in this repository)
| What | Where |
|---|---|
| Realm ground, paths, river, bridges, waterfall, bog (pre-rendered once into an offscreen canvas) | `web/art.js` (`buildGround`, `drawWater`) |
| Wizards (fallback until painted heroes are added), flowers, grass, pebbles, walls, bridges, thorns | `web/art.js` |
| Portal vortex, chest lid-pop and beam, curse ring, lighting, vignette, letterbox | `web/art.js` |
| Particles (pooled, 7 kinds), element bursts, damage numbers | `web/art.js` |
| UI layout and animation | `web/style.css` (CSS only) |
| Realm layout (collision, spawns, chests, portals) | `web/world.js` |

## Audio

The music, the forest ambience and all spell sounds are synthesised live with the Web Audio API in
`web/audio.js` (FM, filtered noise, pitch-dropping impacts and one shared reverb). Sounds around you
fade with distance and pan left or right.

Physical foley comes from recordings: 64 short clips in `web/assets/sfx/` (footsteps on grass, punches,
glass, wood, cloth, coins, a creaky lid, a latch, UI clicks). They are by Kenney (kenney.nl) from the
packs RPG Audio, Impact Sounds and Interface Sounds, released under CC0 (public domain). The original
license files sit next to the clips. Credit is not required, but we give it anyway: thank you, Kenney.
If a clip fails to load, the synthesised layer of that sound still plays.

The announcer voice (**First Blood**, **Double Kill**, **Unstoppable**) is from the
[WARLORD Announcer Audio Pack](https://voicebosch.itch.io/warlord-announcer-audio-pack) by **VoiceBosch**,
released under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). We trimmed the silence,
levelled the loudness and converted the clips to mono Ogg; the edited clips in `web/assets/sfx/voice/` are
shared under the same licence (see the license file next to them). Thank you, VoiceBosch.

## Third-party code

| Package | Version | Used for | License |
|---|---|---|---|
| `ws` | 8.23.2 | WebSocket server (`server/server.cjs`) | MIT |
| `viem` | 2.38.0 | Sepolia/EVM access in the chain layer (not part of the game client) | MIT |
| `@zama-fhe/sdk` | 3.9.2 | FHE encryption and decryption in the chain layer (not part of the game client) | BSD-3-Clause-Clear |

The game client (`web/`) has no runtime dependencies. The chain integration files
(`web/verified.js`, `server/chain-hooks.cjs`, `server/chain-bridge.mjs`, `contracts/`, `chain/`) are
maintained separately; see their own documentation.

## Generated files

- `play.html`: a single-file offline build of Practice mode, generated by `npm run build:offline`
  (`tools/build-offline.cjs`) from the files above. It contains no chain code.
- `docs/screenshots/*.jpg`: captures of the running game (a Play match at 1920×1080).

## Fonts

| Font | Use | Licence | File |
|---|---|---|---|
| Lilita One (Juan Montoreano) | titles, buttons, numbers | SIL Open Font License 1.1 | `web/assets/fonts/LilitaOne-latin.woff2` + `OFL-LilitaOne.txt` |
| Nunito (The Nunito Project Authors) | body text | SIL Open Font License 1.1 | `web/assets/fonts/Nunito-latin-var.woff2` + `OFL-Nunito.txt` |

Both are the Latin subsets served by Google Fonts, bundled locally (the CSP allows only same-origin fonts) and
inlined as data URIs in the offline `play.html`.
