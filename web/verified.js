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
    refundRealm: null, // a cancelled prize realm whose deposit this player can still claim back (shown from the menu)
    evidence: [], // judge panel entries
    priv: null, // { carried } decrypted locally
    onStep: null, // the game's wallet guide: (step, detail) for connect / sign / signed / join / joined / failed
    feed: [], // live chain feed shown during the match: { id, text, sub, hash, state }
    seasons: null,
    onSeasons: null, // the profile page redraws its season block when this data changes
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
  const sameId = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  const pause = (ms) => new Promise((res) => setTimeout(res, ms));
  /** One judge panel line. A line for a tx hash already listed (or the same `key`) updates that line instead
   *  of adding a second one, so every transaction appears once. */
  function evidence(kind, data) {
    const k = data.hash ? 'h:' + String(data.hash).toLowerCase() : data.key ? 'k:' + data.key : null;
    const old = k && st.evidence.find((e) => e.k === k);
    if (old) Object.assign(old, { kind }, data);
    else {
      st.evidence.unshift({ kind, t: Date.now(), k, ...data });
      st.evidence = st.evidence.slice(0, 40);
    }
    renderJudge();
  }
  /** Feed and evidence lines about realm r. Only the match on screen writes to the live feed; a realm finished
   *  in the background adds evidence lines that say it was an earlier match (with their tx links), and they
   *  never count as this match's transactions. */
  function realmLog(r) {
    const here = () => !!st.realm && !!r && (st.realm === r || sameId(st.realm.realmId, r.realmId));
    return {
      feed(...a) { if (here()) feed(...a); },
      ev(kind, data) {
        if (here()) evidence(kind, data);
        else if (st.realm) evidence(kind, { ...data, label: `Earlier match: ${data.label}`, other: true });
      },
    };
  }
  function fail(where, e) {
    const msg = (e && (e.shortMessage || e.message)) || String(e);
    st.error = `${where}: ${msg.slice(0, 160)}`;
    st.toast(st.error, 'bad');
    renderWallet();
    return null;
  }
  function renderBusy() { renderWallet(); renderFunding(); renderJudge(); }
  async function busy(label, fn) {
    if (st.busy) return null;
    st.busy = label;
    st.error = '';
    renderBusy();
    try {
      return await fn();
    } catch (e) {
      return fail(label, e);
    } finally {
      st.busy = '';
      renderBusy();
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
    r.waiting = true; // closeLeftovers leaves it alone meanwhile
    try {
      for (let i = 0; i < 90 && !r.report; i++) { r.report = await findReport(r.realmId); if (!r.report) await pause(10000); }
    } finally { r.waiting = false; }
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
        c.sessionBudget().then((b) => { st.budget = b; renderWallet(); renderFunding(); }).catch(() => {});
        c.on((type, data) => {
          const r = st.realm;
          // this player's own transactions for the match on screen (an earlier match's are logged by its own step)
          if (type === 'tx' && r && (data.realmId ? sameId(data.realmId, r.realmId) : r.joining)) evidence('tx', { label: data.kind, hash: data.hash, mine: true });
          if (type === 'txFailed') {
            const e = st.evidence.find((x) => x.hash && sameId(x.hash, data.hash));
            if (e) { e.failed = true; renderJudge(); }
          }
          if (type === 'account') {
            st.account = data; st.auth = null;
            // values decrypted for the previous account are not this account's
            st.revealed = null;
            if (st.seasons) for (const s of [st.seasons.weekly, st.seasons.monthly]) if (s) s.myPoints = null;
            if (st.realm) st.realm.myScore = null;
            refreshBalances(); renderJudge();
          }
          if (type === 'txStage' && r && r.joining) step('stage', data);
          if (type === 'joinRetry' && r && r.joining) {
            const why = 'That session key was already registered on Sepolia, so this tab made a new one. Your wallet will ask you to confirm the join once more.';
            step('failed', { error: why, retrying: true });
            st.toast(why, 'bad');
          }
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
      seasonsChanged();
    },
    async rank(kind, id) { await busy('Ranking season (encrypted)', async () => { await st.chain.rankSeason(kind, id, 10); await loadSeasons(); }); },
    async publishSeason(kind, id) { await busy('Publishing season winners', async () => { await st.chain.publishSeason(kind, id); await loadSeasons(); }); },
    async claimSeason(kind, id) { await busy('Claiming season reward', async () => { await st.chain.claimSeason(kind, id); await loadSeasons(); }); },
    async join() { await joinCurrentRealm(); },
    async claimPrize() { const r = st.realm; if (r) await busy('Claiming prize', async () => { await st.chain.claimPrize(r.realmId); r.claimed = true; await refreshAny(r); }); },
    async claimRefund() { if (st.realm) await claimRefundFor(st.realm); },
    async refundHere() { const r = fundingRealm(); if (r) await claimRefundFor(r); },
    async cancelFunding() { const r = fundingRealm() || st.realm; if (r) await busy('Cancelling unfunded realm', async () => { await st.chain.cancelFunding(r.realmId); await refreshAny(r); }); },
    closeFunding() {
      const r = fundingRealm();
      if (!r) return;
      r.cardClosed = true;
      if (r === st.refundRealm) st.refundRealm = null;
      renderFunding();
      // an unjoined prize realm: the queue card offers "Join in wallet" instead (the game redraws it on any step)
      if (r === st.realm && !r.joined) step('cardClosed');
    },
    async sweep() { const r = st.realm; if (r) await busy('Returning unused session gas', () => sweepLocked(r, true)); },
    async revealScore() {
      const r = st.realm;
      if (!r) return;
      await busy('Decrypting your score (signature request)', async () => {
        const w = r.roster && r.roster.players && r.roster.players[r.slot];
        if (w && st.account && !sameId(w, st.account)) throw new Error(`only the wallet that played can read it (${short(w)}). Switch to it in your wallet`);
        r.myScore = await st.chain.myFinalScore(r.realmId, r.slot);
      });
    },
  };
  /** Re-reads a realm's public state, whichever card shows it. */
  async function refreshAny(r) {
    if (r === st.realm) return refreshRealm();
    try { r.info = await st.chain.realmInfo(r.realmId); } catch {}
    renderFunding();
    return r.info;
  }
  async function claimRefundFor(r) {
    await busy('Claiming refund', async () => {
      await st.chain.claimRefund(r.realmId, r.slot);
      r.claimed = true;
      await refreshAny(r);
      st.toast('Refund claimed: your entry is back in your confidential balance.', 'good');
    });
  }

  // Returning a session key's unused gas. Automatic returns run outside busy() (no wallet pop-up is
  // involved, so they must not be dropped because another action is running), one at a time per realm,
  // with a few retries.
  const sweeping = new Map(); // realmId (lower case) -> running return
  function sweepLocked(r, manual) {
    const id = String(r.realmId).toLowerCase();
    if (!sweeping.has(id)) {
      sweeping.set(id, sweepRetry(r, manual).finally(() => { sweeping.delete(id); if (r === st.realm) renderJudge(); }));
      if (r === st.realm) renderJudge();
    }
    return sweeping.get(id);
  }
  async function sweepRetry(r, manual) {
    const out = realmLog(r);
    // never pull the gas out from under an earlier match that this key is still closing
    if (leftoverJob && sameId(leftoverVia, r.realmId)) await leftoverJob.catch(() => {});
    for (let i = 0; ; i++) {
      try {
        const res = await st.chain.sweepSession(r.realmId);
        if (res && res.hash) {
          r.swept = { hash: res.hash, eth: Number(res.amount) / 1e18 };
          out.ev('sweep', { label: `Returned ${r.swept.eth.toFixed(4)} unused Sepolia ETH from the session key to your wallet`, hash: res.hash });
          st.toast(`Returned ${r.swept.eth.toFixed(4)} Sepolia ETH to your wallet.`, 'good');
        } else if (res && res.skipped === 'empty') {
          r.swept = { empty: true };
          if (manual) st.toast('Nothing left to return: the session key is empty.', 'good');
        } else if (res && res.skipped === 'no-session' && manual) {
          st.toast('This tab does not hold the session key for that match (it lives only in the tab that played it).', 'bad');
        }
        refreshBalances();
        return res;
      } catch (e) {
        if (manual) throw e;
        if (i >= 3) {
          out.ev('error', { label: `Returning the unused session gas did not go through: ${shortWhy(e)}. It stays on the session key in this tab and can be retried.` });
          return null;
        }
        await pause(5000 * (i + 1));
      }
    }
  }
  Object.assign(actions, { async finalize() { await finalizeAndPublish(true); } });

  async function loadSeasons() {
    if (!st.chain || !st.cfg || !st.cfg.seasons) return;
    const old = st.seasons;
    try {
      const fresh = await st.chain.seasonOverview();
      // a revealed point total stays on screen while the season and the wallet are the same
      for (const k of ['weekly', 'monthly']) {
        const a = old && old[k], b = fresh[k];
        if (a && b && a.id === b.id && a.myPoints != null && old.account === st.account) b.myPoints = a.myPoints;
      }
      fresh.account = st.account;
      st.seasons = fresh;
    } catch (e) {
      st.seasons = null;
    }
    renderWallet();
    seasonsChanged();
  }
  function seasonsChanged() { if (st.onSeasons) { try { st.onSeasons(st.seasons); } catch (e) { /* the profile redraws next time */ } } }

  function seasonHtml(name, s) {
    if (!s) return '';
    const left = Math.max(0, s.end - Date.now() / 1000);
    const d = Math.floor(left / 86400), h = Math.floor((left % 86400) / 3600), m = Math.floor((left % 3600) / 60);
    let prev = '';
    if (s.prev && s.prev.pool > 0n) {
      const p = s.prev;
      if (!p.rankingDone && Date.now() / 1000 >= p.rankFrom) prev = `<button class="ghost" data-act="rank" data-kind="${s.kind}" data-id="${p.id}">Rank last ${name} (encrypted)</button>`;
      else if (p.rankingDone && !p.published) prev = `<button class="ghost" data-act="publishSeason" data-kind="${s.kind}" data-id="${p.id}">Publish last ${name} winners</button>`;
      else if (p.myClaim === 'ready') prev = `<button class="primary" data-act="claimSeason" data-kind="${s.kind}" data-id="${p.id}">Claim ${name} reward</button>`;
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
        <p class="muted small">Prize entry ${fmtUnits(c.entry)} · 80% winner · 15% weekly · 5% monthly · 0% fee. Each match: 1 wallet confirmation (join + deposit + ${st.budget || SESSION_BUDGET_ETH} ETH of session gas, sized to today's fee; what is left comes back).</p>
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
  /** The realm the funding card is about: the current prize realm before it starts, or, from the menu, a
   *  cancelled one that still holds this player's deposit. */
  function fundingRealm() {
    const r = st.realm;
    if (r) return r.funded && !r.started ? r : null;
    return st.refundRealm;
  }
  /** The contract's claimRefund() conditions: Refunding or Cancelled, a prize realm, this seat joined (a
   *  deposit was taken, verified or not) and not claimed yet. The caller must be the seat's wallet. */
  function refundable(r) {
    const i = r && r.info;
    if (!i || !(i.statusCode === 5 || i.statusCode === 6)) return false;
    const bit = 1 << r.slot;
    return BigInt(i.entry || 0) > 0n && (Number(i.joinedMask) & bit) !== 0 && (Number(i.claimedMask) & bit) === 0 && !r.claimed;
  }
  const seatWallet = (r) => (r && r.roster && r.roster.players ? r.roster.players[r.slot] : null);
  function renderFunding() {
    const r = fundingRealm();
    const el = funding();
    if (!r || r.cardClosed) { el.hidden = true; return; }
    el.hidden = false;
    const info = r.info;
    const code = info ? info.statusCode : 1;
    const humans = [];
    for (let i = 0; i < 4; i++) if (r.roster.humanMask & (1 << i)) humans.push(i);
    const rows = humans.map((i) => {
      const joined = info && info.joinedMask & (1 << i), ok = info && info.confirmedMask & (1 << i);
      return `<li>${i === r.slot ? '<b>You</b>' : `Wizard ${i + 1}`}: ${ok ? '✅ deposit verified' : joined ? '⏳ deposited, verifying (KMS)' : '… waiting to join'}</li>`;
    });
    const over = code === 5 || code === 6;
    const canRefund = refundable(r);
    const w = seatWallet(r);
    const otherWallet = canRefund && w && st.account && !sameId(w, st.account);
    const gotBack = over && info && (Number(info.claimedMask) & (1 << r.slot)) !== 0;
    let refundHtml = '';
    if (canRefund) {
      refundHtml = `<button class="primary" data-act="refundHere" ${st.busy || otherWallet ? 'disabled' : ''}>Claim refund</button>`
        + (otherWallet ? `<p class="muted small">Switch your wallet to ${esc(short(w))}, the one that joined, to claim it.</p>` : '');
    } else if (gotBack) refundHtml = '<p>✅ Your refund was claimed.</p>';
    el.innerHTML = `<div class="card v-card"><div class="eyebrow">PRIZE REALM · SEPOLIA</div><h3>${over ? (code === 6 ? 'Realm cancelled' : 'Deposits are being refunded') : 'Fund your entry'}</h3>
      ${over
        ? `<p>${code === 5 ? 'Nobody won the prize, so every deposit goes back.' : 'The realm was cancelled, so every deposit goes back.'} ${canRefund ? 'Your entry is waiting for you: one wallet confirmation returns it to your confidential balance.' : ''}</p>`
        : `<p>Entry <b>${fmtUnits(r.roster.entry)}</b> test cUSDTMock (confidential) + <b>${st.budget || SESSION_BUDGET_ETH}</b> Sepolia ETH of gas for your one-match session key (sized to today's fee; what is left comes back after the match).
      Pool = only the human deposits. NPCs never pay or win money. If funding fails, everyone is refunded.</p>`}
      <ul class="v-list">${rows.join('')}</ul>
      <p class="muted small">Status: ${esc(STATUS[code] || 'Funding')} · realm ${esc(short(r.realmId))}</p>
      ${!r.joined && !r.abandoned && code <= 1 && r === st.realm ? `<button class="primary" data-act="join" ${st.busy ? 'disabled' : ''}>Join &amp; deposit (1 confirmation)</button>` : ''}
      ${code === 1 && Date.now() / 1000 > r.roster.joinDeadline ? `<button class="ghost" data-act="cancelFunding" ${st.busy ? 'disabled' : ''}>Cancel &amp; refund</button>` : ''}
      ${refundHtml}
      <button class="ghost" data-act="closeFunding">Close</button>
      ${r === st.realm && !over ? '<p class="muted small">Closing this card cancels nothing. To leave, use Cancel on the queue screen; a deposit you made stays refundable if the realm does not start.</p>' : ''}
      ${st.busy ? `<p class="v-busy">⏳ ${esc(st.busy)}…</p>` : ''}${st.error ? `<p class="v-err">${esc(st.error)}</p>` : ''}</div>`;
  }
  /** Keeps the refund card of an abandoned prize realm up to date until its deposit can be claimed. */
  async function watchRefund(r) {
    if (r.watching || !st.chain) return;
    r.watching = true;
    try {
      for (let i = 0; i < 60 && st.refundRealm === r; i++) {
        try { r.info = await st.chain.realmInfo(r.realmId); } catch {}
        renderFunding();
        const c = r.info && r.info.statusCode;
        if (c === 5 || c === 6 || c === 2 || c === 3 || c === 4) break; // claimable now, or the realm went on without this page
        await pause(10000);
      }
    } finally { r.watching = false; }
    // nothing to claim here: no card
    if (st.refundRealm === r && !refundable(r) && !(r.info && r.info.statusCode === 1)) { st.refundRealm = null; renderFunding(); }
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
    // the session key gets gas money sized to today's Sepolia fee; what it does not use comes back after the match
    let budget = SESSION_BUDGET_ETH;
    try { budget = await (await loadChain()).sessionBudget(); } catch { /* keep the safe amount */ }
    st.budget = budget;
    step('join', { funded: r.funded, budget });
    // another wallet action still running (a balance read, say): wait for it instead of failing the join
    for (let i = 0; i < 60 && st.busy; i++) await new Promise((res) => setTimeout(res, 500));
    const ok = await busy(r.funded ? 'Joining realm with deposit' : 'Joining verified realm', async () => {
      const c = await loadChain();
      if (r.funded) await c.ensureOperator(7);
      const res = await c.joinRealm(r.roster, r.slot, budget);
      r.joined = true;
      if (r.abandoned || st.realm !== r) {
        // the match was cancelled or replaced while the wallet was confirming: never report this join as the
        // current match's, and take the session budget straight back
        r.abandoned = true;
        sweepLocked(r, false);
        if (r.funded) { r.cardClosed = false; st.refundRealm = r; watchRefund(r); }
        return true;
      }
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
  let leftoverTimer = null, leftoverJob = null, leftoverVia = null;
  function closeLeftovers() {
    if (leftoverJob) return leftoverJob; // one pass at a time
    leftoverJob = closeLeftoversOnce().finally(() => { leftoverJob = null; leftoverVia = null; });
    return leftoverJob;
  }
  async function closeLeftoversOnce() {
    let again = false;
    try {
      if (!st.account) return;
      const c = await loadChain();
      const r = st.realm;
      // only ever signed by the current match's session key: no wallet pop-ups
      // never while that key's leftover gas is being returned (the two transactions would collide)
      const busyKey = (x) => sweeping.has(String(x.realmId).toLowerCase());
      const via = r && r.joined && !r.abandoned && !r.swept && !busyKey(r) && c.hasSession(r.realmId) ? r.realmId : null;
      if (!via) return;
      leftoverVia = via;
      const now = Date.now() / 1000;
      // realms this page is finishing itself (finishInBackground / finalizeAndPublish) are left to that
      const own = (id) => st.left.find((x) => sameId(x.realmId, id));
      const open = (await c.myOpenRealms(st.account)).filter((o) => !sameId(o.realmId, via) && !(own(o.realmId) && (own(o.realmId).finalizing || own(o.realmId).waiting)));
      for (const o of open) {
        if (!st.realm || st.realm.swept || busyKey(st.realm) || !sameId(st.realm.realmId, via)) { again = true; break; } // the page moved on
        const when = new Date(o.startedAt * 1000).toLocaleString();
        const out = realmLog(o);
        const saved = o.statusCode === 2 ? await findReport(o.realmId) : null;
        if (o.statusCode === 2 && !saved && now < o.closableAt) {
          out.ev('note', { label: `Your match from ${when} is still open. Sepolia allows closing it from ${new Date(o.closableAt * 1000).toLocaleTimeString()}; this page will do it then.`, key: 'open' + o.realmId });
          again = true;
          continue;
        }
        // the key pays for this: check it can, so it never falls back to a wallet pop-up nobody expected
        const pay = await c.sessionCanPay(via, o.statusCode === 2 && saved ? 4_000_000n : 1_500_000n).catch(() => null);
        if (!pay || !pay.ok) {
          out.ev('error', { label: `Your match from ${when} is still open, but this match's session key has too little test ETH left to close it. It will be tried again from your next Verified Match.`, key: 'gas' + o.realmId });
          break;
        }
        const bg = own(o.realmId);
        if (bg) bg.finalizing = true;
        try {
          if (o.statusCode === 2 && saved) {
            // this browser (or the server) kept the match's signed report: finish it properly, winners published
            const fin = await c.finalize(o.realmId, saved, via);
            out.ev('finalize', { label: `Finalized your match from ${when}`, hash: fin.hash });
            for (let i = 0; i < 20; i++) {
              const inf = await c.realmInfo(o.realmId);
              if (inf.statusCode === 2 && i < 6) { await pause(3000); continue; } // the RPC has not seen the finalize yet
              if (inf.statusCode !== 3) break;
              try { const pub = await c.publishResults(o.realmId, via); out.ev('publish', { label: `Published the winners of your match from ${when}`, hash: pub.hash }); break; }
              catch { await pause(5000); }
            }
            try { localStorage.removeItem('pp.report.' + o.realmId); } catch {}
          } else if (o.statusCode === 3) {
            // finalized, but its winners were never published: publish them now (KMS proof), or close it once allowed
            try {
              const pub = await c.publishResults(o.realmId, via);
              out.ev('publish', { label: `Published the winners of your match from ${when}`, hash: pub.hash });
            } catch (e) {
              if (now < o.closableAt) throw e;
              const res = await c.closeStaleRealm(o.realmId, via);
              out.ev('cancelStale', { label: `Closed your match from ${when}: its winners could not be published (cancelStale)`, hash: res.hash });
            }
          } else {
            const res = await c.closeStaleRealm(o.realmId, via);
            out.ev('cancelStale', { label: `Closed your unfinished match from ${when} (cancelStale)`, hash: res.hash });
          }
        } catch (e) {
          out.ev('error', { label: `Finishing your match from ${when} did not go through: ${shortWhy(e)}. This page tries again in a minute.` });
          again = true;
          continue;
        } finally { if (bg) bg.finalizing = false; }
        // its own session key, if this tab still holds it, gets its unused gas back too
        sweepLocked(bg || o, false);
      }
    } catch (e) {
      console.warn('closing an earlier match failed', e);
      again = true;
    } finally {
      clearTimeout(leftoverTimer);
      if (again && st.realm && st.realm.joined && !st.realm.swept) leftoverTimer = setTimeout(closeLeftovers, 60000);
    }
  }

  async function refreshRealm() {
    const r = st.realm;
    if (!r || !st.chain) return null;
    try {
      r.info = await st.chain.realmInfo(r.realmId);
    } catch {}
    if (r.info && r.info.statusCode >= 3) await loadScoreHandle(r);
    renderFunding();
    renderJudge();
    return r.info;
  }
  /** Whether this seat has a final score to reveal (non-zero handle): read once, after the finalize. */
  async function loadScoreHandle(r) {
    if (r.scoreHandle !== undefined || !r.joined) return;
    try { r.scoreHandle = await st.chain.finalScoreHandle(r.realmId, r.slot); } catch {}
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
    const out = realmLog(r);
    const info_ = async () => { const i = await st.chain.realmInfo(r.realmId); r.info = i; if (r === st.realm) { renderFunding(); renderJudge(); } return i; };
    const retryHint = 'It can be retried with the Finalize / publish now button.';
    try {
      let info = await info_();
      if (info && info.statusCode === 2 && !manual) await pause(1500 + r.slot * 4000); // stagger: not every client at once
      for (let i = 0; i < 6; i++) {
        info = await info_();
        if (!info || info.statusCode !== 2) break;
        try {
          const res = await st.chain.finalize(r.realmId, r.report);
          out.ev('finalize', { label: 'Finalized: encrypted scoring + encrypted argmax', hash: res.hash });
          out.feed(`fin${r.realmId}`, 'Match result recorded on Sepolia', 'Encrypted scoring done. Publishing the winners next.', res.hash, 'ok');
          break;
        } catch (e) {
          // another wizard's finalize may have landed first (BadState): if the realm moved on, nothing to retry
          const now = await info_().catch(() => null);
          if (now && now.statusCode !== 2) { info = now; break; }
          const why = (e.shortMessage || e.message || '').slice(0, 120);
          if (i < 5) {
            out.feed(`fin${r.realmId}`, 'Recording the result failed, retrying', why, null, 'bad');
            out.ev('error', { label: `Finalize attempt ${i + 1} failed: ${why}` });
            await pause(5000 + i * 5000);
          } else {
            out.feed(`fin${r.realmId}`, 'Recording the result did not go through', retryHint, null, 'bad');
            out.ev('error', { label: `Finalize did not go through after ${i + 1} attempts: ${why}. ${retryHint}` });
          }
        }
      }
      let published = false, pubErr = null;
      for (let i = 0; i < 40; i++) {
        info = await info_();
        if (info && info.statusCode === 2 && i < 8) { await pause(3000); continue; } // a load-balanced RPC can lag behind the finalize receipt
        if (!info || info.statusCode !== 3) break;
        try {
          const res = await st.chain.publishResults(r.realmId);
          // name only what was actually decrypted (null = the contract knew that winner without decrypting)
          const seen = [];
          if (res.prize != null) seen.push(`prize: Wizard ${res.prize + 1}`);
          if (res.arena != null) seen.push(`champion: Wizard ${res.arena + 1}`);
          r.winnersDecrypted = seen.length > 0;
          out.ev('publish', { label: `Winners published with KMS proof${seen.length ? ` (decrypted ${seen.join(', ')})` : ''}`, hash: res.hash });
          out.feed(`pub${r.realmId}`, 'Winners published', 'Decrypted by Zama KMS with a proof. The match is settled.', res.hash, 'ok');
          published = true;
          break;
        } catch (e) {
          pubErr = e;
          await pause(4000);
        }
      }
      if (!published && pubErr) {
        info = await info_().catch(() => info);
        if (info && info.statusCode === 3) {
          const why = (pubErr.shortMessage || pubErr.message || '').slice(0, 120);
          out.feed(`pub${r.realmId}`, 'Publishing the winners did not go through', retryHint, null, 'bad');
          out.ev('error', { label: `Publishing the winners did not go through: ${why}. ${retryHint}` });
        }
      }
      info = await info_();
      if (info && info.statusCode >= 3) await loadScoreHandle(r);
      // whether anything had to be decrypted to name the winners (both handles empty: 0 or 1 candidates)
      if (info && info.statusCode >= 4 && r.winnersDecrypted == null) {
        try { const w = await st.chain.winnerHandles(r.realmId); r.winnersDecrypted = !!(w.prize || w.arena); } catch {}
      }
      if (r === st.realm) renderJudge();
      loadSeasons();
      // settled on chain: forget the kept report and send the session key's unused test ETH back, no click needed
      if (info && info.statusCode >= 4) {
        try { localStorage.removeItem('pp.report.' + r.realmId); } catch {}
        if (!r.swept) await sweepLocked(r, false);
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
    const seat = (slot) => (slot === 255 || slot == null ? 'no winner' : who(slot)); // 255 = NONE on chain
    const dis = st.busy ? 'disabled' : '';
    const tiles = [];
    let notes = '', buttons = '';
    if (info) {
      tiles.push(['Realm', STATUS[info.statusCode]]);
      if (info.statusCode === 4) {
        tiles.push(['Winner', seat(info.arenaWinner), info.arenaWinner === me ? 'gold' : '']);
        if (r.funded) tiles.push(['Prize to', seat(info.prizeWinner), info.prizeWinner === me ? 'gold' : '']);
        if (r.funded && info.prizeWinner === me && !r.claimed && !(Number(info.claimedMask) & (1 << me))) buttons += `<button class="primary" data-act="claimPrize" ${dis}>Claim prize</button>`;
        if (r.winnersDecrypted === true) notes += '<p class="vj-note"><b>The winner was picked on chain from the encrypted scores.</b> Only the winning seat was ever decrypted. Each wizard can read their own score and nobody else\'s, not even our server.</p>';
        else if (r.winnersDecrypted === false) notes += '<p class="vj-note"><b>No more than one wizard could win, so nothing had to be decrypted to name the winner.</b> Each wizard can read their own score and nobody else\'s, not even our server.</p>';
      }
      if (refundable(r)) buttons += `<button class="primary" data-act="claimRefund" ${dis}>Claim refund</button>`;
      if (r.myScore != null) tiles.push(['Your score', String(r.myScore), 'violet', 'only you can read it']);
      else if (r.scoreHandle) buttons += `<button class="ghost" data-act="revealScore" ${dis}>Reveal my score</button>`;
    }
    // this player's own transactions for this realm, each counted once
    tiles.push(['Transactions', String(new Set(st.evidence.filter((e) => e.mine && e.hash).map((e) => String(e.hash).toLowerCase())).size)]);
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
      if (e.failed) extra.push('reverted on Sepolia, it did not go through');
      return `<li class="${e.kind === 'error' || e.failed ? 'bad' : ''}"><div><b>${esc(e.label || e.kind)}</b><small>${esc(extra.join(' · '))}</small></div>${e.hash ? txLink(e.hash) : ''}</li>`;
    }).join('');
    if (r.joined) {
      // the key pays for finalize and publish, so its gas goes back only once the realm is settled or closed
      const returning = sweeping.has(String(r.realmId).toLowerCase());
      if (r.swept) buttons += `<span class="vj-ok">${r.swept.empty ? 'Session key is empty' : `Returned ${r.swept.eth.toFixed(4)} Sepolia ETH`}</span>`;
      else if (info && info.statusCode >= 4) buttons += `<button class="ghost" data-act="sweep" ${st.busy || returning ? 'disabled' : ''}>${returning ? 'Returning…' : 'Return unused session gas'}</button>`;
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
  /** A per-realm server message for a realm other than the one on screen (a late one from an earlier match). */
  function foreignRealm(msg) {
    const id = msg.realmId || (msg.att && msg.att.realmId);
    return !!id && !(st.realm && sameId(id, st.realm.realmId));
  }
  /** Repeats the public decryption of this player's own flask result in this browser, in the background, so
   *  the outcome does not rest on the server's word alone. Never delays the game result. */
  function checkHexHere(r, sent, msg) {
    const h = (sent && sent.handle) || msg.handle;
    if (!h || !st.chain || !st.chain.publicValue) return;
    const out = realmLog(r), key = 'chk' + msg.actionId;
    const target = ['', '', '', '', 'the Warden', 'elite 1', 'elite 2'][msg.target] || 'target ' + msg.target;
    (async () => {
      let v = null, err = null;
      for (let i = 0; i < 4 && v == null; i++) {
        try { v = await st.chain.publicValue(h); } catch (e) { err = e; await pause(5000 + i * 5000); }
      }
      if (v == null) { out.ev('error', { label: `Could not repeat the decryption of your flask on ${target} in this browser: ${shortWhy(err)}. The result shown came from the server.`, key }); return; }
      const sameHandle = !(sent && sent.handle && msg.handle) || sameId(sent.handle, msg.handle);
      if (v === Number(msg.tier) && sameHandle) out.ev('check', { label: `Checked in this browser: same result for your flask on ${target} (${TIERS[v]})`, key });
      else out.ev('error', { label: `Warning: this browser decrypted ${TIERS[v] || 'value ' + v} for your flask on ${target}, but the server reported ${TIERS[msg.tier] || 'value ' + msg.tier}${sameHandle ? '' : ' for a different handle'}.`, key });
    })();
  }

  async function handle(msg) {
    if (!msg || msg.t !== 'chain') return;
    // a late message about an earlier match never lands in this match's feed, toasts or evidence
    if (msg.op !== 'report' && msg.op !== 'roster' && foreignRealm(msg)) return;
    switch (msg.op) {
      case 'roster': {
        const mine = (msg.slots || []).find((s) => s.wallet && st.account && s.wallet.toLowerCase() === st.account.toLowerCase());
        if (!mine) return; // spectating NPC-only or not our wallet
        if (st.realm && sameId(st.realm.realmId, msg.roster.realmId)) return;
        if (st.realm) leaveCurrent(); // an earlier realm still on screen: finish it in the background, never mix the two
        st.realm = { realmId: msg.roster.realmId, roster: msg.roster, slot: mine.slot, funded: BigInt(msg.roster.entry || 0) > 0n, joined: false, started: false };
        st.evidence = []; st.feed = []; st.priv = null;
        await loadChain();
        evidence('roster', { label: `Server-signed roster for realm ${short(msg.roster.realmId)} (${st.realm.funded ? 'prize' : 'free'})` });
        if (st.realm.funded) renderFunding();
        else joinCurrentRealm();
        break;
      }
      case 'funding':
        if (st.realm && sameId(st.realm.realmId, msg.realmId)) refreshRealm();
        break;
      case 'hexAttest': onHexAttest(msg); break;
      case 'chestAttest': onChestAttest(msg); break;
      case 'hexVerified': {
        if (!st.realm) break;
        const sent = st.evidence.find((e) => e.kind === 'hexSent' && e.actionId === msg.actionId);
        const mineHex = msg.slot === st.realm.slot;
        const verifyMs = sent && sent.t0 ? performance.now() - sent.t0 : null;
        if (mineHex) {
          const tierText = { 0: 'resisted', 1: 'a normal hit', 2: 'a CRITICAL hit', 3: 'WARD SHATTERED' }[msg.tier] || 'resolved';
          feed(`h${msg.actionId}`, `Hex result: ${tierText}`, `Decrypted by Zama KMS with a proof${verifyMs != null ? ` · ${(verifyMs / 1000).toFixed(0)} s` : ''}`, msg.txHash, 'ok');
        }
        if (mineHex && sent) {
          // the same transaction as the line already listed for this flask: add the outcome to it
          sent.tier = msg.tier; sent.verifyMs = verifyMs;
          renderJudge();
        } else {
          evidence('hexVerified', {
            label: `${mineHex ? 'Your' : `Wizard ${msg.slot + 1}'s`} flask on ${['', '', '', '', 'the Warden', 'elite 1', 'elite 2'][msg.target] || 'target ' + msg.target}: KMS-decrypted outcome`,
            hash: msg.txHash, tier: msg.tier, verifyMs,
          });
        }
        if (mineHex) checkHexHere(st.realm, sent, msg);
        break;
      }
      case 'hexFailed': st.toast(msg.error, 'bad'); feed(`h${msg.actionId}`, 'Hex could not be verified', 'The flask fizzles. No result is invented.', null, 'bad'); evidence('error', { label: msg.error }); break;
      case 'chestVerified': break;
      case 'report':
        // kept in this browser, so a closed tab can still be finalized from your next match (anyone may submit it)
        if (!msg.report) break;
        if (msg.report.realmId) { try { localStorage.setItem('pp.report.' + msg.report.realmId, JSON.stringify(msg.report)); } catch {} }
        if (!(st.realm && st.realm.joined && (!msg.report.realmId || sameId(msg.report.realmId, st.realm.realmId)))) {
          // the page already moved on (menu, rematch): finish that realm in the background all the same
          const bg = st.left.find((x) => sameId(x.realmId, msg.report.realmId));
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

  /** The page moves on from the current realm: a joined realm that is not settled yet keeps being finished in
   *  the background; its HUD, feed, evidence and decrypted satchel are cleared so nothing leaks into the next match. */
  function leaveCurrent() {
    const r = st.realm;
    if (r && r.joining && !r.joined) r.abandoned = true; // a join still waiting in the wallet no longer belongs on screen
    if (r && r.joined && !(r.info && r.info.statusCode >= 4)) {
      st.left = [r, ...st.left.filter((x) => x !== r)].slice(0, 4);
      if (!r.finalizing && !r.waiting) finishInBackground(r);
    }
    st.realm = null; st.priv = null; st.evidence = []; st.feed = [];
    renderHud(); renderFunding(); renderJudge();
  }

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
    /** The server cancelled a realm we may already have joined (or the player left the queue): send the
     *  session key's unused ETH back, keep a deposit claimable, and leave nothing of it on screen. */
    async abandon() {
      const r = st.realm;
      if (!r) return;
      r.abandoned = true; // a join still waiting in the wallet sweeps its key as soon as it lands
      leaveCurrent();
      if (r.funded && r.joined) { r.cardClosed = false; st.refundRealm = r; watchRefund(r); renderFunding(); }
      if (r.joined && st.chain) sweepLocked(r, false);
    },
    reset() { leaveCurrent(); },
    /** Season tracks from the contract for the profile page (loads the chain bundle on first use). */
    async seasons(refresh) {
      if (!st.cfg || !st.cfg.seasons) return null;
      try { await loadChain(); } catch (e) { return null; }
      if (refresh || !st.seasons || st.seasons.account !== st.account) await loadSeasons();
      return st.seasons;
    },
    onSeasons(fn) { st.onSeasons = fn; },
    /** rank | publishSeason | claimSeason | seasonPoints, the same actions as the wallet panel. */
    async seasonAction(act, kind, id) {
      const fn = { rank: 1, publishSeason: 1, claimSeason: 1, seasonPoints: 1 }[act] && actions[act];
      if (!fn) return;
      await fn(kind, id != null ? BigInt(id) : undefined);
      seasonsChanged();
    },
    busyLabel: () => st.busy,
    /** A prize realm on screen that still waits for this player's join, with its card closed. */
    pendingJoin: () => !!(st.realm && st.realm.funded && !st.realm.joined && !st.realm.abandoned && st.realm.cardClosed),
    lastError: () => st.error,
    connect: () => actions.connect(),
    /** The wallet sign-in doubles as the game login: the profile page uses this session token. */
    authToken: () => (st.auth ? st.auth.token : null),
    signOut() { st.auth = null; renderWallet(); },
    /** Public realm facts straight from the contract (winner, prize, claims) for the profile page. */
    async realmInfo(realmId) { const c = await loadChain(); return c.realmInfo(realmId); },
    explorer: (hashOrAddr) => (st.cfg && st.cfg.explorer ? st.cfg.explorer : 'https://sepolia.etherscan.io') + (String(hashOrAddr).length > 42 ? '/tx/' : '/address/') + hashOrAddr,
  };
})();
