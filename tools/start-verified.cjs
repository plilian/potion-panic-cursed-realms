#!/usr/bin/env node
/*
 * Local convenience: starts the game server with verified mode enabled, reading ATTESTOR_PRIVATE_KEY
 * from the git-ignored contracts/.env (testnet key). The key is passed through the process environment
 * only; it is never printed. In production set ATTESTOR_PRIVATE_KEY in the host's secret store instead.
 *
 *   node tools/start-verified.cjs
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const envFile = path.join(__dirname, '..', 'contracts', '.env');
if (!process.env.ATTESTOR_PRIVATE_KEY && fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*ATTESTOR_PRIVATE_KEY\s*=\s*(\S+)\s*$/.exec(line);
    if (m) process.env.ATTESTOR_PRIVATE_KEY = m[1];
  }
}
if (!process.env.ATTESTOR_PRIVATE_KEY) console.warn('ATTESTOR_PRIVATE_KEY not found: starting in practice-only mode');
require(path.join(__dirname, '..', 'server', 'server.cjs')).main();
