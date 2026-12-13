/*
 * Verified mode controller (browser).
 *
 * Bridges the game client and the Sepolia contracts through window.PotionChain (chain/adapter.js, loaded
 * lazily because it carries the TFHE wasm). Everything shown as "verified" here comes from a real
 * transaction receipt or a KMS-signed decryption; failures are shown as failures, never replaced by mocks.
 *
 * Integration (app.js):
 *   PotionVerified.init({ send: (obj) => ws.send(JSON.stringify(obj)), toast: (text, kind) => ... })
 *   on every server message with t === 'chain'  -> PotionVerified.handle(msg)
 *   after (re)connecting the WebSocket          -> PotionVerified.resendAuth()
 *   when entering a match                       -> PotionVerified.matchStarted(slot)
 */
(function () {
  'use strict';
  const ELEMENTS = ['Ember', 'Frost', 'Venom', 'Arcane'];
  const TIERS = ['RESISTED', 'HIT', 'CRITICAL', 'WARD SHATTERED'];
  const STATUS = ['None', 'Funding', 'Active', 'Finalizing', 'Settled', 'Refunding', 'Cancelled'];
  const SESSION_BUDGET_ETH = '0.02';

  const st = {
    cfg: undefined, // undefined = not fetched, null = disabled
    chain: null, // window.PotionChain once loaded
    loading: null,
    auth: null,
    account: null,
    bal: null,
    busy: '',
    error: '',
    send: () => {},
    toast: () => {},
    left: [], // joined realms the page moved on from before they were settled; finished in the background
    realm: null, // { realmId, roster, slot, funded, joined, report, finalized, published, status, info }
    evidence: [], // judge panel entries
    priv: null, // { carried } decrypted locally
    onStep: null, // the game's wallet guide: (step, detail) for connect / sign / signed / join / joined / failed
    feed: [], // live chain feed shown during the match: { id, text, sub, hash, state }
    seasons: null,
    mySlot: -1,
  };

  // ------------------------------------------------------------- helpers --
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const short = (h) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '');
  const txLink = (h) => `<a href="https://sepolia.etherscan.io/tx/${esc(h)}" target="_blank" rel="noopener noreferrer">${esc(short(h))}</a>`;
  const addrLink = (a) => `<a href="https://sepolia.etherscan.io/address/${esc(a)}" target="_blank" rel="noopener noreferrer">${esc(short(a))}</a>`;
  const fmtUnits = (v, d = 6) => (v == null ? '·' : (Number(v) / 10 ** d).toLocaleString(undefined, { maximumFractionDigits: 2 }));
  /** One line of the live chain feed (newest first, a few lines). Same id updates the line in place. */
  function feed(id, text, sub, hash, state) {
    const old = st.feed.find((f) => f.id === id);
    const line = Object.assign(old || { id }, { text, sub, hash: hash || (old && old.hash) || null, state: state || 'wait', t: Date.now() });
    if (!old) st.feed.unshift(line);
    st.feed = st.feed.slice(0, 4);
    renderHud();
  }
  function step(name, detail) { try { if (st.onStep) st.onStep(name, detail || {}); } catch {} }
  function evidence(kind, data) {
    st.evidence.unshift({ kind, t: Date.now(), ...data });
    st.evidence = st.evidence.slice(0, 40);
    renderJudge();
  }
  function fail(where, e) {
    const msg = (e && (e.shortMessage || e.message)) || String(e);
    st.error = `${where}: ${msg.slice(0, 160)}`;
    st.toast(st.error, 'bad');
    renderWallet();
    return null;
  }
  async function busy(label, fn) {
    if (st.busy) return null;
    st.busy = label;
    st.error = '';
    renderWallet();
    try {
      return await fn();
    } catch (e) {
      return fail(label, e);
    } finally {
      st.busy = '';
      renderWallet();
    }
  }

  /** A realm's signed final report: kept in this browser, else asked from the server (which keeps them). */
  async function findReport(realmId) {
    try { const k = JSON.parse(localStorage.getItem('pp.report.' + realmId) || 'null'); if (k) return k; } catch {}
    try {
      const res = await fetch('/api/chain/report?realm=' + encodeURIComponent(realmId), { cache: 'no-store' });
      if (res.ok) { const j = await res.json(); if (j && j.report) { try { localStorage.setItem('pp.report.' + realmId, JSON.stringify(j.report)); } catch {} return j.report; } }
    } catch {}
    return null;
  }
  /** The page left a joined realm before it was settled: wait for its report, then finish it all the same. */
  async function finishInBackground(r) {
    for (let i = 0; i < 90 && !r.report; i++) { r.report = await findReport(r.realmId); if (!r.report) await new Promise((res) => setTimeout(res, 10000)); }
    if (r.report) finalizeAndPublish(false, r);
  }

  async function fetchConfig() {
    if (st.cfg !== undefined) return st.cfg;
    try {
      const r = await fetch('/api/chain/config', { cache: 'no-store' });
      const j = r.ok ? await r.json() : { enabled: false };
      st.cfg = j.enabled ? j : null;
    } catch {
      st.cfg = null;
    }
    renderWallet();
    return st.cfg;
  }

  function loadChain() {
    if (st.chain) return Promise.resolve(st.chain);
    if (!st.loading) {
      st.loading = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.type = 'module';
        s.src = 'chain/adapter.js';
        s.onerror = () => reject(new Error('Could not load the Zama SDK bundle'));
        window.addEventListener('potionchain:ready', () => resolve(window.PotionChain), { once: true });
        document.head.appendChild(s);
      }).then((c) => {
        st.chain = c;
        c.on((type, data) => {
          if (type === 'tx') evidence('tx', { label: data.kind, hash: data.hash });
          if (type === 'account') { st.account = data; st.auth = null; refreshBalances(); }
          if (type === 'txStage' && st.realm && st.realm.joining) step('stage', data);
        });
        return c;
      });
    }
    return st.loading;
  }

  async function refreshBalances() {
    if (!st.chain || !st.account) return;
    try {
      st.bal = await st.chain.balances();
    } catch (e) {
      st.bal = null;
    }
    renderWallet();
  }

  // -------------------------------------------------------- wallet panel --
  const actions = {
    async connect() {
      await busy('Connecting wallet', async () => {
        const c = await loadChain();
        step('connect');
        st.account = await c.connect();
        step('sign');
        st.auth = await c.signIn();
        step('signed');
        st.send({ t: 'auth', token: st.auth.token });
        await refreshBalances();
        loadSeasons();
        return true;
      }) || step('failed', { error: st.error || 'The wallet did not finish signing in.' });
    },
    async faucet() {
      await busy('Getting test tokens (3 wallet confirmations)', async () => {
        await st.chain.getTestTokens(10n);
        await refreshBalances();
        st.toast('10 test cUSDTMock wrapped into your confidential balance.', 'good');
      });
    },
    async operator() {
      await busy('Approving realm escrow', async () => {
        await st.chain.ensureOperator(7);
        await refreshBalances();
      });
    },
    async reveal() {
      await busy('Decrypting your balance (signature request)', async () => {
        const v = await st.chain.confidentialBalance();
        st.revealed = v;
      });
    },
    async seasonPoints(kind) {
      await busy('Decrypting your season points', async () => {
        const s = st.seasons && st.seasons[kind === 0 ? 'weekly' : 'monthly'];
        if (!s) return;
        s.myPoints = await st.chain.mySeasonPoints(kind, s.id);
      });
    },
    async rank(kind, id) { await busy('Ranking season (encrypted)', async () => { await st.chain.rankSeason(kind, id, 10); await loadSeasons(); }); },
    async publishSeason(kind, id) { await busy('Publishing season winners', async () => { await st.chain.publishSeason(kind, id); await loadSeasons(); }); },
    async claimSeason(kind, id) { await busy('Claiming season reward', async () => { await st.chain.claimSeason(kind, id); await loadSeasons(); }); },
    async join() { await joinCurrentRealm(); },
    async claimPrize() { await busy('Claiming prize', async () => { await st.chain.claimPrize(st.realm.realmId); st.realm.claimed = true; await refreshRealm(); }); },
    async claimRefund() { await busy('Claiming refund', async () => { await st.chain.claimRefund(st.realm.realmId, st.realm.slot); st.realm.claimed = true; await refreshRealm(); }); },
    async cancelFunding() { await busy('Cancelling unfunded realm', async () => { await st.chain.cancelFunding(st.realm.realmId); await refreshRealm(); }); },
    async sweep() { if (st.realm) await sweepRealm(st.realm, true); },
  };
  async function sweepRealm(r, manual) {
      await busy('Returning unused session gas', async () => {
        renderJudge();
        const res = await st.chain.sweepSession(r.realmId);
        if (res && res.hash) {
          r.swept = { hash: res.hash, eth: Number(res.amount) / 1e18 };
          evidence('sweep', { label: `Returned ${r.swept.eth.toFixed(4)} unused Sepolia ETH from the session key to your wallet`, hash: res.hash });
          st.toast(`Returned ${r.swept.eth.toFixed(4)} Sepolia ETH to your wallet.`, 'good');
        } else if (res && res.skipped === 'empty') {
          r.swept = { empty: true };
          st.toast('Nothing left to return: the session key is empty.', 'good');
        } else if (res && res.skipped === 'no-session' && manual) {
          st.toast('This tab does not hold the session key for that match (it lives only in the tab that played it).', 'bad');
        }
        await refreshBalances();
        renderJudge();
      });
  }
  Object.assign(actions, { async finalize() { await finalizeAndPublish(true); } });

  async function loadSeasons() {
    if (!st.chain || !st.cfg || !st.cfg.seasons) return;
    try {
      st.seasons = await st.chain.seasonOverview();
    } catch (e) {
      st.seasons = null;
    }
    renderWallet();
  }

  function seasonHtml(name, s) {
    if (!s) return '';
    const left = Math.max(0, s.end - Date.now() / 1000);
    const d = Math.floor(left / 86400), h = Math.floor((left % 86400) / 3600), m = Math.floor((left % 3600) / 60);
    let prev = '';
    if (s.prev && s.prev.pool > 0n) {
      const p = s.prev;
      if (!p.rankingDone) prev = `<button class="ghost" data-act="rank" data-kind="${s.kind}" data-id="${p.id}">Rank last ${name} (encrypted)</button>`;
      else if (!p.published && p.participants) prev = `<button class="ghost" data-act="publishSeason" data-kind="${s.kind}" data-id="${p.id}">Publish last ${name} winners</button>`;
      else if (p.published && st.account && p.winners.some((w) => w.toLowerCase() === st.account.toLowerCase()))
        prev = `<button class="primary" data-act="claimSeason" data-kind="${s.kind}" data-id="${p.id}">Claim ${name} reward</button>`;
    }
    return `<div class="v-season"><b>${name === 'weekly' ? 'Weekly' : 'Monthly'} season #${s.id}</b>
      <span>Pool ${fmtUnits(s.pool)} · ${s.participants} wizards · ends in ${d}d ${h}h ${m}m</span>
      ${s.mine ? `<span>You: ${s.mine.matches} counted matches · points ${s.myPoints != null ? `<b>${s.myPoints}</b> (only you can see this)` : `<button class="link" data-act="seasonPoints" data-kind="${s.kind}">reveal</button>`}</span>` : ''}
      ${prev}</div>`;
  }

  function renderWallet() {
    const el = $('chainPanel');
    if (!el) return;
    if (st.cfg === undefined) { el.innerHTML = '<div class="v-head">Verified mode</div><p class="muted">Checking Sepolia deployment…</p>'; return; }
    if (st.cfg === null) {
      el.innerHTML = `<div class="v-head">Verified mode <span class="pill off">OFF</span></div>
        <p class="muted">This server has no Sepolia deployment configured, so only Practice and Quick Play work here, with simulated secrets (no FHE).</p>`;
      return;
    }
    const c = st.cfg;
    let body = '';
    if (!window.ethereum) body = '<p class="muted">Install a browser wallet like MetaMask to play Verified Matches on the Sepolia testnet.</p>';
    else if (!st.auth) body = `<button class="primary" data-act="connect">Connect wallet &amp; sign in</button><p class="muted small">Sepolia testnet only. We never ask for your seed phrase or private key.</p>`;
    else {
      const b = st.bal;
      body = `<div class="v-row"><span>Wallet</span><b>${addrLink(st.account)}</b></div>
        <div class="v-row"><span>Sepolia ETH</span><b>${b ? Number(b.ethText).toFixed(4) : '…'}</b></div>
        <div class="v-row"><span>Test USDT (public)</span><b>${b && b.underlyingBalance != null ? fmtUnits(b.underlyingBalance, b.decimals) : '…'}</b></div>
        <div class="v-row"><span>${esc(b ? b.symbol : 'cUSDTMock')} (confidential)</span><b>${st.revealed != null ? fmtUnits(st.revealed, b ? b.decimals : 6) : '<button class="link" data-act="reveal">decrypt</button>'}</b></div>
        <div class="v-row"><span>Realm escrow approval</span><b>${b ? (b.operatorOk ? 'granted' : '<button class="link" data-act="operator">approve</button>') : '…'}</b></div>
        <div class="v-actions"><button class="ghost" data-act="faucet">Get 10 test tokens</button></div>
        <p class="muted small">Prize entry ${fmtUnits(c.entry)} · 80% winner · 15% weekly · 5% monthly · 0% fee. Each match: 1 wallet confirmation (join + deposit + ${SESSION_BUDGET_ETH} ETH session gas budget).</p>
        ${st.seasons ? seasonHtml('weekly', st.seasons.weekly) + seasonHtml('monthly', st.seasons.monthly) : ''}`;
    }
    el.innerHTML = `<div class="v-head">Verified mode <span class="pill on">SEPOLIA</span></div>${body}
      ${st.busy ? `<p class="v-busy">⏳ ${esc(st.busy)}…</p>` : ''}${st.error ? `<p class="v-err">${esc(st.error)}</p>` : ''}
      <p class="muted small">Contracts: realms ${addrLink(c.realms)} · token ${addrLink(c.token)}</p>`;
  }

  function onPanelClick(e) {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const fn = actions[b.dataset.act];
    if (fn) fn(Number(b.dataset.kind), b.dataset.id != null ? BigInt(b.dataset.id) : undefined);
  }

  // ------------------------------------------------------- realm flow --
  function funding() {
    let el = $('vFunding');
    if (!el) {
      el = document.createElement('div');
      el.id = 'vFunding';
      el.className = 'v-overlay';
      el.addEventListener('click', onPanelClick);
      document.body.appendChild(el);
    }
    return el;
  }
  function renderFunding() {
    const r = st.realm;
    const el = funding();
    if (!r || !r.funded || r.started) { el.hidden = true; return; }
    el.hidden = false;
    const info = r.info;
    const humans = [];
    for (let i = 0; i < 4; i++) if (r.roster.humanMask & (1 << i)) humans.push(i);
    const rows = humans.map((i) => {
      const joined = info && info.joinedMask & (1 << i), ok = info && info.confirmedMask & (1 << i);
      return `<li>${i === r.slot ? '<b>You</b>' : `Wizard ${i + 1}`}: ${ok ? '✅ deposit verified' : joined ? '⏳ deposited, verifying (KMS)' : '… waiting to join'}</li>`;
    });
    el.innerHTML = `<div class="card v-card"><div class="eyebrow">PRIZE REALM · SEPOLIA</div><h3>Fund your entry</h3>
      <p>Entry <b>${fmtUnits(r.roster.entry)}</b> test cUSDTMock (confidential) + <b>${SESSION_BUDGET_ETH}</b> Sepolia ETH for your one-match session key (unused gas can be returned).
      Pool = only the human deposits. NPCs never pay or win money. If funding fails, everyone is refunded.</p>
      <ul class="v-list">${rows.join('')}</ul>
      <p class="muted small">Status: ${esc(info ? STATUS[info.statusCode] : 'Funding')} · realm ${esc(short(r.realmId))}</p>
      ${!r.joined ? `<button class="primary" data-act="join" ${st.busy ? 'disabled' : ''}>Join &amp; deposit (1 confirmation)</button>` : ''}
      ${info && info.statusCode === 1 && Date.now() / 1000 > r.roster.joinDeadline ? '<button class="ghost" data-act="cancelFunding">Cancel &amp; refund</button>' : ''}
      ${st.busy ? `<p class="v-busy">⏳ ${esc(st.busy)}…</p>` : ''}${st.error ? `<p class="v-err">${esc(st.error)}</p>` : ''}</div>`;
  }

  async function joinCurrentRealm() {
    const r = st.realm;
    if (!r || r.joined) return;
    // a join already waiting in the wallet: show its status again, never send a second request
    if (r.joining) { step('show'); return r.joining; }
    r.joining = joinOnce(r).finally(() => { r.joining = null; });
    return r.joining;
  }
  async function joinOnce(r) {
    step('join', { funded: r.funded, budget: SESSION_BUDGET_ETH });
    // another wallet action still running (a balance read, say): wait for it instead of failing the join
    for (let i = 0; i < 60 && st.busy; i++) await new Promise((res) => setTimeout(res, 500));
    const ok = await busy(r.funded ? 'Joining realm with deposit' : 'Joining verified realm', async () => {
      const c = await loadChain();
      if (r.funded) await c.ensureOperator(7);
      const res = await c.joinRealm(r.roster, r.slot, SESSION_BUDGET_ETH);
      r.joined = true;
      step('joined', { hash: res.hash });
      evidence('join', { label: r.funded ? 'Joined + deposited (encrypted transfer)' : 'Joined verified realm', hash: res.hash, sessionKey: res.sessionKey });
      feed('join', 'You joined the realm', 'Your only wallet pop-up. A session key signs the rest.', res.hash, 'ok');
      try { c.warmEncryption(r.realmId); } catch {} // the first Hex Flask then needs no key download
      if (r.funded) pollFunding();
      else privateLoop();
      closeLeftovers(); // your unfinished earlier match, if any, is closed now with the new session key
      return true;
    });
    if (!ok) step('failed', { error: st.error || 'The wallet did not confirm the join.' });
    renderFunding();
  }

  // A match whose tab was closed before the end stays open on chain. The contract lets anyone close it with
  // cancelStale() 30 min after its scheduled end. The player's own browser does that, never the server:
  // right after you join your next Verified Match (signed by its session key, so no extra pop-up), and again
  // every minute while the page is open, for anything that becomes closable later.
  let leftoverTimer = null;
  async function closeLeftovers() {
    if (!st.account) return;
    try {
      const c = await loadChain();
      const cur = st.realm && st.realm.realmId;
      const open = (await c.myOpenRealms(st.account)).filter((o) => o.realmId !== cur);
      const via = st.realm && st.realm.joined ? cur : null; // only ever signed by the session key: no pop-ups
      if (!via) return;
      const now = Date.now() / 1000;
      for (const o of open) {
        const when = new Date(o.startedAt * 1000).toLocaleString();
        // this browser kept the match's signed report: finish it properly (winners published), no waiting
        const saved = await findReport(o.realmId);
        if (saved) {
          const fin = await c.finalize(o.realmId, saved, via);
          feed(`stale${o.realmId}`, 'Finished your earlier match', `Started ${when}. Its result is now on Sepolia`, fin.hash, 'ok');
          evidence('finalize', { label: `Finalized your earlier match from ${when}`, hash: fin.hash });
          for (let i = 0; i < 20; i++) {
            const inf = await c.realmInfo(o.realmId);
            if (inf.statusCode === 2 && i < 6) { await new Promise((res) => setTimeout(res, 3000)); continue; } // the RPC has not seen the finalize yet
            if (inf.statusCode !== 3) break;
            try { const pub = await c.publishResults(o.realmId, via); evidence('publish', { label: `Published the winners of your earlier match from ${when}`, hash: pub.hash }); break; }
            catch { await new Promise((res) => setTimeout(res, 5000)); }
          }
          try { localStorage.removeItem('pp.report.' + o.realmId); } catch {}
          continue;
        }
        if (now < o.closableAt) {
          feed(`stale${o.realmId}`, 'An earlier match of yours is still open', `Sepolia allows closing it from ${new Date(o.closableAt * 1000).toLocaleTimeString()}; this page will do it then`, null, 'wait');
          continue;
        }
        const res = await c.closeStaleRealm(o.realmId, via);
        feed(`stale${o.realmId}`, 'Closed your unfinished match', `Started ${when}, never finished. Closed on Sepolia`, res.hash, 'ok');
        evidence('cancelStale', { label: `Closed your unfinished match from ${when} (cancelStale)`, hash: res.hash });
      }
      clearTimeout(leftoverTimer);
      if (open.some((o) => now < o.closableAt)) leftoverTimer = setTimeout(closeLeftovers, 60000);
    } catch (e) { console.warn('closing an earlier match failed', e); }
  }

  async function refreshRealm() {
    const r = st.realm;
    if (!r || !st.chain) return null;
    try {
      r.info = await st.chain.realmInfo(r.realmId);
    } catch {}
    renderFunding();
    renderJudge();
    return r.info;
  }

  async function pollFunding() {
    const r = st.realm;
    while (st.realm === r && !r.started) {
      const info = await refreshRealm();
      if (info && info.statusCode === 1 && info.joinedMask & ~info.confirmedMask) {
        // anyone may relay the KMS proof of a deposit check; do it for everyone that is waiting
        try {
          const done = await st.chain.confirmDeposits(r.realmId);
          for (const d of done) evidence('deposit', { label: `Wizard ${d.slot + 1}'s deposit verified by KMS proof: ${d.ok ? 'OK' : 'FAILED → refunds'}`, hash: d.hash });
        } catch (e) { /* the relayer may not have the decryption yet; retry */ }
      }
      if (info && info.statusCode >= 2) break;
      await new Promise((res) => setTimeout(res, 5000));
    }
  }

  async function privateLoop() {
    const r = st.realm;
    while (st.realm === r && r.joined && !r.report) {
      try {
        const p = await st.chain.decryptMine(r.realmId, r.slot);
        st.priv = p;
        renderHud();
      } catch {}
      await new Promise((res) => setTimeout(res, 15000));
    }
  }

  function renderHud() {
    let el = $('vHud');
    if (!el) {
      el = document.createElement('div');
      el.id = 'vHud';
      el.className = 'v-hud';
      document.body.appendChild(el);
    }
    const r = st.realm;
    if (!r || !r.joined || r.ended) { el.hidden = true; return; }
    el.hidden = false;
    const p = st.priv;
    const lines = st.feed.map((f) => `<li class="${f.state}"><i></i><div><b>${esc(f.text)}</b>${f.sub ? `<small>${esc(f.sub)}</small>` : ''}${f.hash ? `<small>${txLink(f.hash)} on Etherscan</small>` : ''}</div></li>`).join('');
    el.innerHTML = `<div class="v-hud-head">On chain · Sepolia</div>
      <div class="v-sat"><span>Your sealed satchel</span><b>${p ? `${p.carried} essence` : 'decrypting…'}</b><small>Only you can read this. Rivals see <b>?</b></small></div>
      ${lines ? `<ul class="v-feed">${lines}</ul>` : '<p class="v-hint">Throw a Hex Flask at an elite or the Warden, or open a chest, to see it go on chain.</p>'}`;
  }
  async function refreshSatchel() {
    const r = st.realm;
    if (!r || !r.joined || !st.chain) return;
    try { st.priv = await st.chain.decryptMine(r.realmId, r.slot); renderHud(); } catch {}
  }

  async function onHexAttest(msg) {
    const r = st.realm;
    if (!r || !r.joined) return;
    const att = msg.att;
    const t0 = performance.now();
    const who = ['', '', '', '', 'the Warden', 'an elite', 'an elite'][att.target] || 'a target';
    feed(`h${att.actionId}`, `Hex Flask at ${who}`, 'Element encrypted in your browser · sending to Sepolia', null, 'wait');
    try {
      // the element comes from this browser (the server is never told it), then it is encrypted for Sepolia
      // the signed permission can arrive a moment before the game snapshot that records the throw: wait for it
      let mine = null;
      for (let i = 0; i < 40 && mine == null; i++) {
        mine = window.Game && Game.hexElement ? Game.hexElement(att.actionId) : null;
        if (mine == null) await new Promise((res) => setTimeout(res, 100));
      }
      if (mine == null) throw new Error('this browser has no record of that throw (reconnected?), so nothing was sent');
      const res = await st.chain.castHex(r.realmId, att, mine);
      feed(`h${att.actionId}`, `Hex Flask at ${who}`, 'On Sepolia · Zama KMS is decrypting the result (about 30 s)', res.hash, 'wait');
      st.send({ t: 'chain', op: 'hexTx', actionId: att.actionId, txHash: res.hash });
      evidence('hexSent', { label: `Encrypted Hex Flask → ${['', '', '', '', 'the Warden', 'elite 1', 'elite 2'][att.target] || 'target ' + att.target} (element hidden)`, hash: res.hash, target: att.target, handle: res.handle, encryptMs: res.encryptMs, txMs: res.txMs, actionId: att.actionId, t0 });
    } catch (e) {
      feed(`h${att.actionId}`, `Hex Flask at ${who}: not sent`, `${shortWhy(e)}. The flask fizzles; no result is invented.`, null, 'bad');
      console.warn('hex transaction failed', e);
      evidence('error', { label: `Flask transaction failed: ${(e.shortMessage || e.message || '').slice(0, 120)}. It will fizzle (no result invented)` });
    }
  }

  /** One readable line for why a transaction did not go through. */
  function shortWhy(e) {
    const m = String((e && (e.shortMessage || e.details || e.message)) || e || 'unknown error');
    if (/insufficient funds/i.test(m)) return 'The session key ran out of test ETH';
    if (/nonce/i.test(m)) return 'Two transactions collided (nonce)';
    if (/timeout|timed out|fetch|network/i.test(m)) return 'The network or Zama relayer did not answer in time';
    if (/BadState/.test(m)) return 'The realm was not open for that action anymore';
    if (/AlreadyUsed/.test(m)) return 'Already done on chain';
    if (/Expired|expired/.test(m)) return 'The permission for it expired';
    return m.split('\n')[0].slice(0, 90);
  }

  async function onChestAttest(msg) {
    const r = st.realm;
    if (!r || !r.joined) return;
    try {
      feed(`c${msg.att.target}`, 'Chest opened', 'Loot is being drawn on chain, encrypted', null, 'wait');
      const res = await st.chain.openChest(r.realmId, msg.att);
      feed(`c${msg.att.target}`, 'Chest sealed on Sepolia', 'Loot drawn on chain. Only you can read it.', res.hash, 'ok');
      setTimeout(refreshSatchel, 4000);
      st.send({ t: 'chain', op: 'chestTx', chestId: msg.att.target, txHash: res.hash });
      evidence('chest', { label: `Sealed chest #${msg.att.target} opened (encrypted loot)`, hash: res.hash });
    } catch (e) {
      feed(`c${msg.att.target}`, 'Chest not sealed on chain', `${shortWhy(e)}. No loot is invented for it.`, null, 'bad');
      console.warn('chest transaction failed', e);
      evidence('error', { label: `Chest transaction failed: ${(e.shortMessage || e.message || '').slice(0, 120)}` });
    }
  }

  /** Finishes a realm on chain: finalize with the signed report, then publish the KMS-verified winners, then
   *  return the session key's unused gas. Retries each step, and keeps going after you leave the results
   *  screen (the realm object stays referenced here even when the page moves on). */
  async function finalizeAndPublish(manual, r = st.realm) {
    if (!r || !r.report || r.finalizing) return;
    r.finalizing = true;
    const info_ = async () => { const i = await st.chain.realmInfo(r.realmId); r.info = i; if (r === st.realm) { renderFunding(); renderJudge(); } return i; };
    const pause = (ms) => new Promise((res) => setTimeout(res, ms));
    try {
      let info = await info_();
      if (info && info.statusCode === 2 && !manual) await pause(1500 + r.slot * 4000); // stagger: not every client at once
      for (let i = 0; i < 6; i++) {
        info = await info_();
        if (!info || info.statusCode !== 2) break;
        try {
          const res = await st.chain.finalize(r.realmId, r.report);
          evidence('finalize', { label: 'Finalized: encrypted scoring + encrypted argmax', hash: res.hash });
          feed(`fin${r.realmId}`, 'Match result recorded on Sepolia', 'Encrypted scoring done. Publishing the winners next.', res.hash, 'ok');
          break;
        } catch (e) {
          const why = (e.shortMessage || e.message || '').slice(0, 120);
          feed(`fin${r.realmId}`, 'Recording the result failed, retrying', why, null, 'bad');
          evidence('error', { label: `Finalize attempt ${i + 1} failed: ${why}` });
          await pause(5000 + i * 5000);
        }
      }
      for (let i = 0; i < 40; i++) {
        info = await info_();
        if (info && info.statusCode === 2 && i < 8) { await pause(3000); continue; } // a load-balanced RPC can lag behind the finalize receipt
        if (!info || info.statusCode !== 3) break;
        try {
          const res = await st.chain.publishResults(r.realmId);
          evidence('publish', { label: `Winners published with KMS proof (prize: Wizard ${res.prize + 1}, champion: Wizard ${res.arena + 1})`, hash: res.hash });
          feed(`pub${r.realmId}`, 'Winners published', 'Decrypted by Zama KMS with a proof. The match is settled.', res.hash, 'ok');
          break;
        } catch (e) {
          await pause(4000);
        }
      }
      info = await info_();
      try { r.myScore = await st.chain.myFinalScore(r.realmId, r.slot); } catch {}
      if (r === st.realm) renderJudge();
      loadSeasons();
      // settled on chain: forget the kept report and send the session key's unused test ETH back, no click needed
      if (info && info.statusCode >= 4) {
        try { localStorage.removeItem('pp.report.' + r.realmId); } catch {}
        if (!r.swept) await sweepRealm(r);
      }
    } catch (e) {
      fail('Finalization', e);
    } finally {
      r.finalizing = false;
    }
  }

  // -------------------------------------------------------- judge panel --
  function renderJudge() {
    const el = $('judgePanel');
    if (!el) return;
    const r = st.realm;
    if (!r) { el.innerHTML = '<div class="res-h">Verification</div><p class="vj-lead">This match used <b>simulated secrets</b> in your browser. No blockchain transactions were made and no FHE was involved. Play a <b>Verified Match</b> to see every step on Sepolia.</p>'; return; }
    const info = r.info;
    const me = r.slot;
    const who = (slot) => (slot === me ? 'You' : `Wizard ${slot + 1}`);
    const tiles = [];
    let notes = '', buttons = '';
    if (info) {
      tiles.push(['Realm', STATUS[info.statusCode]]);
      if (info.statusCode === 4) {
        tiles.push(['Winner', who(info.arenaWinner), info.arenaWinner === me ? 'gold' : '']);
        if (r.funded) tiles.push(['Prize to', who(info.prizeWinner), info.prizeWinner === me ? 'gold' : '']);
        if (r.funded && info.prizeWinner === me && !r.claimed) buttons += '<button class="primary" data-act="claimPrize">Claim prize</button>';
        notes += '<p class="vj-note"><b>The winner was picked on chain from 4 encrypted scores.</b> Only the winning seat was ever decrypted. Each wizard can read their own score and nobody else\'s, not even our server.</p>';
      }
      if ((info.statusCode === 5 || info.statusCode === 6) && r.funded && !r.claimed && info.confirmedMask & (1 << me)) buttons += '<button class="primary" data-act="claimRefund">Claim refund</button>';
      if (r.myScore != null) tiles.push(['Your score', String(r.myScore), 'violet', 'only you can read it']);
    }
    tiles.push(['Transactions', String(st.evidence.filter((e) => e.hash).length)]);
    // where every random number in this realm came from
    const firstHex = {};
    for (const e of st.evidence.slice().reverse()) if (e.kind === 'hexSent' && e.hash && e.target != null && !firstHex[e.target]) firstHex[e.target] = e.hash;
    const chestTx = st.evidence.filter((e) => e.kind === 'chest' && e.hash);
    const hexLinks = Object.entries(firstHex).map(([t, h]) => `${t === '4' ? 'Warden' : 'elite ' + (Number(t) - 4)} ${txLink(h)}`).join(' · ');
    const rng = `<ul class="vj-rng">
      <li><b>Monster weaknesses</b> are drawn with FHE randomness on chain the first time anyone hexes each target, so nobody knows them in advance.${hexLinks ? ` Your hexes: ${hexLinks}` : ''}</li>
      <li><b>Chest loot</b> is drawn on chain inside each chest's own transaction${chestTx.length ? ` (${chestTx.length} in this match, listed below)` : ''}.</li>
      <li><b>Ties</b> are broken by an encrypted random byte when the realm is finalized.</li></ul>`;
    const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const ev = st.evidence.map((e) => {
      const extra = [when(e.t)];
      if (e.tier != null) extra.push(`outcome ${TIERS[e.tier]}`);
      if (e.encryptMs != null) extra.push(`encrypted in ${(e.encryptMs / 1000).toFixed(1)} s`);
      if (e.verifyMs != null) extra.push(`result after ${(e.verifyMs / 1000).toFixed(0)} s`);
      return `<li class="${e.kind === 'error' ? 'bad' : ''}"><div><b>${esc(e.label || e.kind)}</b><small>${esc(extra.join(' · '))}</small></div>${e.hash ? txLink(e.hash) : ''}</li>`;
    }).join('');
    if (r.joined) {
      // the key pays for finalize and publish, so its gas goes back only once the realm is settled or closed
      if (r.swept) buttons += `<span class="vj-ok">${r.swept.empty ? 'Session key is empty' : `Returned ${r.swept.eth.toFixed(4)} Sepolia ETH`}</span>`;
      else if (info && info.statusCode >= 4) buttons += `<button class="ghost" data-act="sweep" ${st.busy ? 'disabled' : ''}>${st.busy && /session gas/.test(st.busy) ? 'Returning…' : 'Return unused session gas'}</button>`;
      if (r.report && info && (info.statusCode === 2 || info.statusCode === 3)) buttons += '<button class="ghost" data-act="finalize">Finalize / publish now</button>';
    }
    el.innerHTML = `<div class="res-h">Verification evidence</div>
      <p class="vj-lead">Realm ${esc(short(r.realmId))} on Sepolia · ${r.funded ? 'Prize Match' : 'Verified Match'}. Every line below links to a real transaction.</p>
      <div class="res-stats vj-tiles">${tiles.map(([k, v, c, s]) => `<div class="st ${c || ''}"><b>${esc(v)}</b><small>${esc(k)}${s ? ` · ${esc(s)}` : ''}</small></div>`).join('')}</div>
      ${notes}
      ${buttons ? `<div class="vj-actions">${buttons}</div>` : ''}
      <div class="vj-sub">Where the randomness came from</div>${rng}
      <div class="vj-sub">Transactions</div>
      <ol class="tx-list">${ev || '<li class="muted"><div><b>No transactions yet</b></div></li>'}</ol>`;
    el.onclick = onPanelClick;
  }

  // ------------------------------------------------------------ inbound --
  async function handle(msg) {
    if (!msg || msg.t !== 'chain') return;
    switch (msg.op) {
      case 'roster': {
        const mine = (msg.slots || []).find((s) => s.wallet && st.account && s.wallet.toLowerCase() === st.account.toLowerCase());
        if (!mine) return; // spectating NPC-only or not our wallet
        if (st.realm && st.realm.realmId === msg.roster.realmId) return;
        st.realm = { realmId: msg.roster.realmId, roster: msg.roster, slot: mine.slot, funded: BigInt(msg.roster.entry || 0) > 0n, joined: false, started: false };
        st.evidence = []; st.feed = [];
        await loadChain();
        evidence('roster', { label: `Server-signed roster for realm ${short(msg.roster.realmId)} (${st.realm.funded ? 'prize' : 'free'})` });
        if (st.realm.funded) renderFunding();
        else joinCurrentRealm();
        break;
      }
      case 'funding':
        if (st.realm && st.realm.realmId === msg.realmId) refreshRealm();
        break;
      case 'hexAttest': onHexAttest(msg); break;
      case 'chestAttest': onChestAttest(msg); break;
      case 'hexVerified': {
        const sent = st.evidence.find((e) => e.kind === 'hexSent' && e.actionId === msg.actionId);
        if (st.realm && msg.slot === st.realm.slot) {
          const tierText = { 0: 'resisted', 1: 'a normal hit', 2: 'a CRITICAL hit', 3: 'WARD SHATTERED' }[msg.tier] || 'resolved';
          feed(`h${msg.actionId}`, `Hex result: ${tierText}`, `Decrypted by Zama KMS with a proof${sent ? ` · ${((performance.now() - sent.t0) / 1000).toFixed(0)} s` : ''}`, msg.txHash, 'ok');
        }
        evidence('hexVerified', {
          label: `${msg.slot === (st.realm && st.realm.slot) ? 'Your' : `Wizard ${msg.slot + 1}'s`} flask on ${['', '', '', '', 'the Warden', 'elite 1', 'elite 2'][msg.target] || 'target ' + msg.target}: KMS-decrypted outcome`,
          hash: msg.txHash, tier: msg.tier, verifyMs: sent ? performance.now() - sent.t0 : null,
        });
        break;
      }
      case 'hexFailed': st.toast(msg.error, 'bad'); feed(`h${msg.actionId}`, 'Hex could not be verified', 'The flask fizzles. No result is invented.', null, 'bad'); evidence('error', { label: msg.error }); break;
      case 'chestVerified': break;
      case 'report':
        // kept in this browser, so a closed tab can still be finalized from your next match (anyone may submit it)
        if (msg.report && msg.report.realmId) { try { localStorage.setItem('pp.report.' + msg.report.realmId, JSON.stringify(msg.report)); } catch {} }
        if (!(st.realm && st.realm.joined && (!msg.report.realmId || msg.report.realmId === st.realm.realmId))) {
          // the page already moved on (menu, rematch): finish that realm in the background all the same
          const bg = st.left.find((x) => x.realmId === msg.report.realmId);
          if (bg) { bg.report = msg.report; finalizeAndPublish(false, bg); }
        } else {
          st.realm.report = msg.report;
          st.realm.ended = true;
          renderHud();
          evidence('report', { label: 'Server-signed final report received (kills, chests, boss, extractions)' });
          finalizeAndPublish(false);
        }
        break;
    }
  }

  // --------------------------------------------------------------- styles --
  const css = `
  .v-head{font-weight:700;letter-spacing:.04em;margin-bottom:.4rem;display:flex;gap:.5rem;align-items:center}
  .pill.on{background:#2e7d4f;color:#fff}.pill.off{background:#555;color:#ddd}
  .v-row{display:flex;justify-content:space-between;gap:1rem;font-size:.85rem;padding:.12rem 0}
  .v-actions{display:flex;flex-wrap:wrap;gap:.4rem;margin:.4rem 0}
  .v-busy{color:#ffd27a;font-size:.85rem}.v-err{color:#ff8a80;font-size:.8rem;word-break:break-word}
  .small{font-size:.75rem}.link{background:none;border:0;color:#9fd3ff;text-decoration:underline;cursor:pointer;padding:0;font:inherit}
  .v-season{display:flex;flex-direction:column;gap:.15rem;font-size:.8rem;margin-top:.5rem;padding-top:.4rem;border-top:1px solid rgba(255,255,255,.1)}
  .v-overlay{position:fixed;inset:0;display:grid;place-items:center;background:rgba(6,4,14,.72);z-index:60}
  .v-card{max-width:460px}.v-list{margin:.5rem 0;padding-left:1.1rem;font-size:.9rem}
  .v-hud{position:fixed;left:14px;top:222px;z-index:40;width:250px;display:flex;flex-direction:column;gap:6px;font:600 12px/1.35 Nunito,sans-serif;padding:9px 11px;border-radius:10px;background:rgba(20,12,4,.84);border:2px solid rgba(232,196,138,.6);color:#ffe9c2;pointer-events:auto}
  .v-hud[hidden],#hud[hidden]~.v-hud,body.in-camp .v-hud{display:none}
  .v-hud small{display:block;opacity:.75;font-weight:600}
  .v-hud a{color:#ffd04a}
  .v-note{margin:.5rem 0;font-size:.85rem;line-height:1.4}
  .v-rng{margin:.6rem 0}.v-rng ul{margin:.3rem 0 0;padding-left:1.1rem;font-size:.82rem;line-height:1.45}.v-rng li{margin:.15rem 0}
  .v-hud-head{font-weight:800;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#ffd04a}
  .v-sat{display:grid;grid-template-columns:1fr auto;gap:0 8px;align-items:baseline}
  .v-sat b{color:#fff}.v-sat small{grid-column:1/-1}
  .v-hint{margin:0;opacity:.75}
  .v-feed{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
  .v-feed li{display:flex;gap:7px;align-items:flex-start}
  .v-feed li>i{flex:none;width:9px;height:9px;margin-top:4px;border-radius:50%;background:#ffd04a;box-shadow:0 0 6px #ffd04a}
  .v-feed li.wait>i{animation:vpulse 1s ease-in-out infinite alternate}
  .v-feed li.ok>i{background:#9be37a;box-shadow:0 0 6px #9be37a}
  .v-feed li.bad>i{background:#ff7a6a;box-shadow:0 0 6px #ff7a6a}
  @keyframes vpulse{from{opacity:.35}to{opacity:1}}
  @media (max-width:760px),(pointer:coarse){.v-hud{top:auto;bottom:150px;left:8px;width:210px;font-size:11px}}
  .v-ev{max-height:180px;overflow:auto;font-size:.78rem;padding-left:1rem;margin:.4rem 0}
  .v-ev a,.chain-panel a{color:#9fd3ff}`;

  function init(opts = {}) {
    if (opts.send) st.send = opts.send;
    if (opts.toast) st.toast = opts.toast;
    if (!$('vStyle')) {
      const s = document.createElement('style');
      s.id = 'vStyle';
      s.textContent = css;
      document.head.appendChild(s);
    }
    const panel = $('chainPanel');
    if (panel) panel.addEventListener('click', onPanelClick);
    fetchConfig();
    renderJudge();
  }

  window.PotionVerified = {
    init,
    handle,
    enabled: () => !!st.cfg,
    signedIn: () => !!st.auth,
    account: () => st.account,
    onWalletStep(fn) { st.onStep = fn; },
    retryJoin() { return joinCurrentRealm(); },
    /** All realms the connected wallet played, from the contract's events on Sepolia. */
    async history() { const c = await loadChain(); if (!st.account) return null; return c.proofHistory(st.account); },
    /** Every realm on the contract (public data only), your seat marked when a wallet is connected. */
    async allHistory() { const c = await loadChain(); return c.proofHistory(st.account || null, 40, true); },
    connectWallet() { return actions.connect(); },
    realmsAddress: () => (st.cfg && st.cfg.realms) || '',
    resendAuth() { if (st.auth) st.send({ t: 'auth', token: st.auth.token }); },
    matchStarted(slot) {
      st.mySlot = slot;
      if (st.realm) { st.realm.started = true; renderFunding(); renderHud(); }
    },
    matchEnded() { renderJudge(); },
    /** The server cancelled a realm we may already have joined: send the session key's unused ETH back. */
    async abandon() {
      const r = st.realm;
      if (!r || !r.joined || !st.chain) return;
      try { const res = await st.chain.sweepSession(r.realmId); if (res && res.hash) st.toast(`Returned ${(Number(res.amount) / 1e18).toFixed(4)} unused Sepolia ETH to your wallet.`, 'good'); } catch {}
    },
    reset() {
      // a joined realm that is not settled yet keeps being finished in the background
      if (st.realm && st.realm.joined && !(st.realm.info && st.realm.info.statusCode >= 4)) { st.left = [st.realm, ...st.left].slice(0, 4); if (!st.realm.finalizing) finishInBackground(st.realm); }
      st.realm = null; st.priv = null; st.evidence = []; st.feed = []; renderHud(); renderFunding(); renderJudge(); },
    connect: () => actions.connect(),
    /** The wallet sign-in doubles as the game login: the profile page uses this session token. */
    authToken: () => (st.auth ? st.auth.token : null),
    signOut() { st.auth = null; renderWallet(); },
    /** Public realm facts straight from the contract (winner, prize, claims) for the profile page. */
    async realmInfo(realmId) { const c = await loadChain(); return c.realmInfo(realmId); },
    explorer: (hashOrAddr) => (st.cfg && st.cfg.explorer ? st.cfg.explorer : 'https://sepolia.etherscan.io') + (String(hashOrAddr).length > 42 ? '/tx/' : '/address/') + hashOrAddr,
  };
})();
