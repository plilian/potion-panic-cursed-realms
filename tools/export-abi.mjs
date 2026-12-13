// Exports the compiled contract ABIs for the browser adapter and the game server.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const art = (n) => JSON.parse(fs.readFileSync(path.join(root, "contracts/artifacts/contracts", `${n}.sol`, `${n}.json`), "utf8")).abi;
const out = { PotionPanicRealms: art("PotionPanicRealms"), PotionPanicSeasons: art("PotionPanicSeasons") };
fs.writeFileSync(path.join(root, "chain/abi.json"), JSON.stringify(out));
fs.mkdirSync(path.join(root, "server"), { recursive: true });
fs.writeFileSync(path.join(root, "server/abi.json"), JSON.stringify(out));
console.log("ABIs exported:", Object.keys(out).join(", "));
