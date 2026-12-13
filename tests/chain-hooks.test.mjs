// Verified-layer HTTP + WebSocket auth (SIWE-style) on the real server, without any blockchain access.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws");

async function boot(env) {
  for (const k of ["ATTESTOR_PRIVATE_KEY", "REALMS_ADDRESS", "DEPLOYMENT_FILE"]) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve("../server/chain-hooks.cjs")];
  const { createServer } = require("../server/server.cjs");
  const app = createServer({ port: 0, log: false });
  require("../server/chain-hooks.cjs").install(app);
  const port = await app.listen(0, "127.0.0.1");
  return { app, base: `http://127.0.0.1:${port}`, port };
}
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("verified layer disabled without configuration: config says so and sign-in is refused", async () => {
  const { app, base } = await boot({ DEPLOYMENT_FILE: "__none__" });
  try {
    assert.deepEqual(await (await fetch(base + "/api/chain/config")).json(), { enabled: false });
    assert.equal((await post(base + "/api/auth/nonce", { address: privateKeyToAccount(generatePrivateKey()).address })).status, 503);
  } finally { await app.close(); }
});

test("SIWE sign-in: nonce, signature, single-use, no secrets in config, WS auth accepts only issued tokens", async () => {
  const attestorKey = generatePrivateKey();
  const { app, base, port } = await boot({ ATTESTOR_PRIVATE_KEY: attestorKey, REALMS_ADDRESS: "0x000000000000000000000000000000000000dEaD", DEPLOYMENT_FILE: "__none__" });
  try {
    const cfgText = await (await fetch(base + "/api/chain/config")).text();
    const cfg = JSON.parse(cfgText);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.attestor, privateKeyToAccount(attestorKey).address);
    assert.ok(!cfgText.toLowerCase().includes(attestorKey.slice(2).toLowerCase()), "attestor key must never be served");

    const acct = privateKeyToAccount(generatePrivateKey());
    const n = await (await post(base + "/api/auth/nonce", { address: acct.address })).json();
    assert.match(n.message, /wants you to sign in with your Ethereum account/);
    assert.match(n.message, /Chain ID: 11155111/);
    const signature = await acct.signMessage({ message: n.message });

    // wrong signer is rejected
    const other = privateKeyToAccount(generatePrivateKey());
    const n2 = await (await post(base + "/api/auth/nonce", { address: acct.address })).json();
    assert.equal((await post(base + "/api/auth/verify", { address: acct.address, signature: await other.signMessage({ message: n2.message }), nonceId: n2.nonceId })).status, 401);

    const v = await post(base + "/api/auth/verify", { address: acct.address, signature, nonceId: n.nonceId });
    assert.equal(v.status, 200);
    const { token, address } = await v.json();
    assert.equal(address, acct.address);
    assert.equal((await post(base + "/api/auth/verify", { address: acct.address, signature, nonceId: n.nonceId })).status, 401, "nonce is single use");
    assert.equal((await post(base + "/api/auth/nonce", { address: "nope" })).status, 400);
    assert.equal((await fetch(base + "/api/unknown")).status, 404);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((r, j) => { ws.on("open", r); ws.on("error", j); });
    const welcome = new Promise((r) => { const h = (d) => { const m = JSON.parse(d); if (m.t === "welcome") { ws.off("message", h); r(m); } }; ws.on("message", h); });
    ws.send(JSON.stringify({ t: "hello", name: "Tester" }));
    await welcome;
    const nextAuth = () => new Promise((r) => { const h = (d) => { const m = JSON.parse(d); if (m.t === "auth") { ws.off("message", h); r(m); } }; ws.on("message", h); });
    let p = nextAuth();
    ws.send(JSON.stringify({ t: "auth", token: "forged" }));
    assert.equal((await p).ok, false);
    p = nextAuth();
    ws.send(JSON.stringify({ t: "auth", token }));
    const ok = await p;
    assert.equal(ok.ok, true);
    assert.equal(ok.wallet, acct.address);
    ws.close();
  } finally { await app.close(); }
});
