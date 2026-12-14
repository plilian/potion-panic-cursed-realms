# Build, test and deploy

Requirements: Node.js 22 or newer (tested with 24.14; `npm test` passes glob patterns to `node --test`,
which older versions do not support), npm ≥ 10. Windows, macOS and Linux.

## 1. Contracts (Hardhat + FHEVM mock)
Run `npm ci` in the repository root first: `contracts/test/ServerBridge.ts` loads
`server/chain-bridge.mjs`, which needs the root `viem`.
```bash
npm ci                      # in the repository root
cd contracts
npm ci
npx hardhat compile
npx hardhat test            # 34 tests on the FHEVM mock coprocessor, prints gas + HCU
```

## 2. Deploy to Sepolia
```bash
cd contracts
cp .env.example .env        # fill DEPLOYER_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY, ATTESTOR_ADDRESS (testnet keys only)
npx hardhat deploy --network sepolia --tags PotionPanic
```
The script:
- uses the official cUSDTMock ERC-7984 wrapper `0x4E7B06D78965594eB5EF5414c357ca21E1554491` and
  checks it with the official Wrappers Registry `0x2f0750Bbb0A246059d80e94c454586a7F27a128e`;
- deploys `PotionPanicRealms` and `PotionPanicSeasons`, wires them (`setSeasons`, one-time);
- writes `web/config/deployment.sepolia.json` (addresses and tx hashes), which the server and client read.

The live deployment from 2026-12-12 is Realms `0x37387976413BB555a709e650403F2d2D9cbEb259` and Seasons
`0xb101f3FbE1A1925834f0dc84F13102c9F76e3aF5`, with the default season lengths.

Short demo seasons (to show a whole season in a live demo) are a deploy-time option:
`SEASON_WEEKLY_SECONDS=3600 SEASON_MONTHLY_SECONDS=14400`. The defaults are 7 days and 30 days, and the live
deployment uses the defaults.

Verify on Etherscan (optional):
```bash
npx hardhat verify --network sepolia <REALMS> <TOKEN> <ATTESTOR> 8000 1500 5000000
npx hardhat verify --network sepolia <SEASONS> <TOKEN> <REALMS> 604800 2592000 3600 3 15 40 2
```

## 3. Browser chain adapter
```bash
node tools/export-abi.mjs   # after any contract change
cd chain && npm ci && npm run build      # outputs web/chain/*
```

## 4. Game server
```bash
npm ci
ATTESTOR_PRIVATE_KEY=0x... npm start     # PowerShell: $env:ATTESTOR_PRIVATE_KEY="0x..."; npm start
```
Environment:
| var | default | meaning |
|---|---|---|
| `PORT` | 8080 | HTTP + WebSocket port |
| `HOST` | 0.0.0.0 | listen address |
| `ATTESTOR_PRIVATE_KEY` | none | enables verified mode; never logged, never sent to clients |
| `SEPOLIA_RPC_URL` | publicnode | server-side RPC |
| `PUBLIC_SEPOLIA_RPC_URL` | publicnode | RPC given to browsers (no secret keys!) |
| `PRIZE_ENTRY_UNITS` | 1000000 | entry per human (1.0 cUSDTMock) |
| `MATCH_SECONDS` | 240 | realm duration written into the signed rosters, the on-chain match window (a Verified Match roster gets 180 s more for the camp); not the game clock, which comes from the engine config (`Arena.DEFAULT_CONFIG`, overridable with `MATCH_CONFIG`) |
| `MAX_ROOMS` | 200 | capacity |
| `TRUST_PROXY` | off | `1` behind a reverse proxy on the same machine, so per-player limits use the forwarded address; `any` on hosts where the app is only reachable through the platform's proxy (Render); or a comma list of proxy address prefixes such as `172.17.` |
| `PUBLIC_HOST` | not set | the public host name, for example `potionpanic.example.com`. Wallet sign-in messages name it, and sign-in requests from any other host are refused. `deploy/install.sh` sets it for you |
| `AUTH_RATE_PER_MIN` | 30 | sign-in requests per minute from one address |
| `PRIVATE_IDLE_MS` | 180000 | an invite room nobody is connected to closes after this long |
| `MAX_PRIVATE_PER_IP` | 3 | open invite rooms one address can create |
| `VERIFIED_WARMUP_MS` | 40000 | length of the camp before a Verified Match, while the player confirms the join |
| `JOINED_CAMP_MS` | 10000 | when the join or the deposits land after the camp timer, the camp runs this long more before the match opens |
| `PROFILES_FILE`, `REPORTS_FILE` | `data/` | where wallet profiles and signed match reports are kept; point them at a persistent disk on hosts that wipe the app folder |

Wallets need a secure context, so serve over HTTPS in production (any reverse proxy, e.g. Caddy
`reverse_proxy localhost:8080`, which proxies WebSockets too). `localhost` works for development.

### Your own server (Ubuntu or Debian)
One script sets everything up: Node.js 22, the packages, a system service on `127.0.0.1`, and HTTPS on your
domain (through nginx if the server already runs it, otherwise Caddy). It asks once for the attestor key
and keeps it in `/etc/potion-panic.env`, readable by root only.
```bash
sudo git clone https://github.com/plilian/potion-panic-cursed-realms.git /opt/potion-panic
cd /opt/potion-panic
sudo bash deploy/install.sh game.example.com
```
Then point the domain's DNS (an A record) at the server. The script prints the server's IP. Caddy gets the
certificate by itself once the DNS works; with nginx, run the `certbot` command the script prints.
Updates: `sudo bash deploy/update.sh`. Logs: `journalctl -u potion-panic -f`.

## 5. End-to-end verified round on Sepolia (scripted)
```bash
cd chain
node e2e-sepolia.mjs        # needs contracts/.env with DEPLOYER_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY, E2E_PLAYER_A_KEY, E2E_PLAYER_B_KEY
```
It writes every transaction hash, the gas used and the measured latencies to `docs/sepolia-e2e.json`.
The file in the repo is the run from 2026-12-12 against the live deployment (19 transactions).

## 6. Tests
```bash
npm test                    # engine + server tests (node --test)
cd contracts && npx hardhat test
node tools/economy-sim.mjs  # economy scenarios
```
