// Verified-layer HTTP + WebSocket auth (SIWE-style) on the real server, without any blockchain access.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws");

async function boot(env) {
  for (const k of ["ATTESTOR_PRIVATE_KEY", "REALMS_ADDRESS", "DEPLOYMENT_FILE", "PUBLIC_HOST", "AUTH_RATE_PER_MIN"]) delete process.env[k];
  Object.assign(process.env, env);
  delete require.cache[require.resolve("../server/chain-hooks.cjs")];
  const { createServer } = require("../server/server.cjs");
  const app = createServer({ port: 0, log: false });
  require("../server/chain-hooks.cjs").install(app);
  const port = await app.listen(0, "127.0.0.1");
  return { app, base: `http://127.0.0.1:${port}`, port };
}
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
// a POST with chosen Host / Origin headers (fetch does not let a caller set Host)
function rawPost(port, path, body, headers) {
  const http = require("node:http");
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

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

test("PUBLIC_HOST: the sign-in message names that host, and other hosts or origins get no nonce", async () => {
  const { app, port } = await boot({ ATTESTOR_PRIVATE_KEY: generatePrivateKey(), REALMS_ADDRESS: "0x000000000000000000000000000000000000dEaD", DEPLOYMENT_FILE: "__none__", PUBLIC_HOST: "Game.Example.com" });
  try {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const ok = await rawPost(port, "/api/auth/nonce", { address }, { host: "game.example.com", origin: "https://game.example.com" });
    assert.equal(ok.status, 200);
    assert.match(ok.json.message, /^game\.example\.com wants you to sign in/);
    assert.match(ok.json.message, /\nURI: game\.example\.com\n/);
    assert.equal((await rawPost(port, "/api/auth/nonce", { address }, { host: "game.example.com:443" })).status, 200, "no Origin, default port");
    assert.equal((await rawPost(port, "/api/auth/nonce", { address }, { host: "evil.example" })).status, 403, "wrong Host");
    assert.equal((await rawPost(port, "/api/auth/nonce", { address }, { host: "game.example.com", origin: "https://evil.example" })).status, 403, "wrong Origin");
    assert.equal((await rawPost(port, "/api/auth/nonce", { address }, { host: "game.example.com", origin: "null" })).status, 403, "opaque Origin");
  } finally { await app.close(); }
});

test("/api/auth/* is rate limited per address", async () => {
  const { app, base } = await boot({ ATTESTOR_PRIVATE_KEY: generatePrivateKey(), REALMS_ADDRESS: "0x000000000000000000000000000000000000dEaD", DEPLOYMENT_FILE: "__none__", AUTH_RATE_PER_MIN: "4" });
  try {
    const address = privateKeyToAccount(generatePrivateKey()).address;
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await post(base + "/api/auth/nonce", { address })).status);
    assert.deepEqual(codes, [200, 200, 200, 200]);
    const limited = await post(base + "/api/auth/verify", { address, signature: "0x", nonceId: "x" });
    assert.equal(limited.status, 429);
    assert.equal((await fetch(base + "/api/chain/config")).status, 200, "other API routes are not limited");
  } finally { await app.close(); }
});

test("waiting nonces are capped at 10,000: the oldest is dropped first", async () => {
  const { createChainBridge, loadChainConfig } = await import("../server/chain-bridge.mjs");
  const bridge = createChainBridge(loadChainConfig({ ATTESTOR_PRIVATE_KEY: generatePrivateKey(), REALMS_ADDRESS: "0x000000000000000000000000000000000000dEaD", DEPLOYMENT_FILE: "__none__" }));
  const acct = privateKeyToAccount(generatePrivateKey());
  const first = bridge.issueNonce(acct.address, "h");
  const second = bridge.issueNonce(acct.address, "h");
  for (let i = 0; i < 9_999; i++) bridge.issueNonce(acct.address, "h");
  await assert.rejects(bridge.verifySignIn({ address: acct.address, signature: await acct.signMessage({ message: first.message }), nonceId: first.nonceId }), /expired/);
  const ok = await bridge.verifySignIn({ address: acct.address, signature: await acct.signMessage({ message: second.message }), nonceId: second.nonceId });
  assert.equal(ok.address, acct.address);
});
