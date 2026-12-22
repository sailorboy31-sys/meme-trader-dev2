// Meme Trader DEVNET services on Cloudflare (Workers Free plan). TEST TOKENS ONLY, never mainnet.
// One Durable Object ("Keeper", SQLite storage) holds the state and an alarm loop (every TICK_MS):
//   - price keeper: heartbeat update_price every HEARTBEAT_MS (pool freshness window is 30 s), signed by the
//     price-authority key; when a live coin is tracked, follows its % move (DexScreener, GeckoTerminal fallback)
//   - test swap desk at the pool oracle price +/- 0.30%, test USDC faucet (1,000 per request, 5/wallet/day)
// The Worker in front routes HTTP to the DO, answers CORS, and proxies JSON-RPC to devnet (fallback for the app).
// Signing keys are Worker SECRETS (PRICE_AUTHORITY_KEY, FAUCET_KEY, DESK_KEY). None of them is the pool admin.
// v2.1.4 (2026-12-07): optional second, PYTH-BACKED pool (PYTH_POOL): the price comes from the real Pyth SOL/USD feed
// (devnet sponsored PriceUpdateV2 account, posted by Pyth; no Hermes key needed). The Worker calls the permissionless
// refresh_price every PYTH_REFRESH_MS (fee paid by the price-authority key, which can NOT set prices on a Pyth pool)
// and the test desk prices that pool's token from the same Pyth account. The manual pool above is unchanged.
import { DurableObject } from 'cloudflare:workers';
import * as S from './solana-lite.js';
import * as T from './track-core.js';
import { readSyntheticPrice } from './synthetic-price.js';

const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const PYTH_RECEIVER = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';
const PYTH_DESK_MAX_AGE = 60; // seconds: the desk refuses to quote the Pyth pool on an older price
const POSITION_DISC = [170, 188, 143, 228, 122, 64, 247, 208];
const PRICE_DISC = [85, 228, 226, 113, 218, 91, 116, 92];
const SCALE = 1000000000n, BPS = 10000n, FEE_BPS = 30n;
const MIN_USD = 0.0005, MAX_USD = 0.05;
const FAUCET_AMOUNT = 1_000n * 1_000_000n, FAUCET_PER_WALLET_DAY = 5, FAUCET_GLOBAL_DAY = 100, DAY = 86400000;
const usdToScaled = usd => BigInt(Math.round(1e9 / usd));
const scaledToUsd = s => 1e9 / Number(s);
const ceilDiv = (a, b) => (a + b - 1n) / b;
const err = (msg, status, extra) => Object.assign(Error(msg), { status }, extra || {});
const isAddr = s => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s || ''));
const now = () => Date.now();
const sleep = ms => new Promise(k => setTimeout(k, ms));

function corsHeaders(env, req) {
  const origin = req.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes('*') || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return { 'Access-Control-Allow-Origin': ok ? origin || '*' : allowed[0] || 'null', 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Solana-Client, solana-client, ngrok-skip-browser-warning', 'Access-Control-Max-Age': '86400' };
}
const json = (code, body, extra) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(extra || {}) } });
// NOTE: api.devnet.solana.com answers 403 "Your IP or provider is blocked" to Cloudflare Workers (it rejects the
// CF-Worker header every Worker subrequest carries), so the Worker needs its own devnet RPC: RPC_URL (secret, e.g. a free
// Helius or Alchemy devnet URL with its key). OnFinality's keyless public devnet endpoint is the rate-limited fallback.
const rpcUrls = env => [env.RPC_URL, env.RPC_FALLBACK_URL, 'https://solana-devnet.api.onfinality.io/public'].filter((u, i, a) => u && a.indexOf(u) === i);

// ---- Worker entry -------------------------------------------------------------------------------
const rpcHits = new Map(); // per-isolate soft limiter for the RPC proxy
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url); const cors = corsHeaders(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      if (url.pathname === '/rpc') res = await rpcProxy(req, env);
      else if (url.pathname === '/synthetic/price' && req.method === 'GET') {
        const mint = url.searchParams.get('mint') || '';
        try { res = json(200, await readSyntheticPrice(mint)); }
        catch (e) { res = json(e.status || 502, { error: String(e.message || e).slice(0, 200), readOnly: true, mainnetTx: false }); }
      }
      else if (url.pathname === '/' && req.method === 'GET') res = json(200, { ok: true, service: 'meme-trader devnet services (test tokens only)', endpoints: ['/health', '/status', '/pyth/status', '/test/price', '/test/track-token', '/price/refresh', '/faucet', '/desk/swap', '/rpc', '/synthetic/price'] });
      else {
        const stub = env.KEEPER.get(env.KEEPER.idFromName('main'));
        const h = new Headers(req.headers); h.set('x-client-ip', req.headers.get('CF-Connecting-IP') || '?');
        res = await stub.fetch(new Request(req.url, { method: req.method, headers: h, body: req.method === 'POST' ? await req.text() : undefined }));
      }
    } catch (e) { res = json(500, { error: String(e.message || e).slice(0, 300) }); }
    const out = new Response(res.body, res); for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
  // Watchdog: once a minute make sure the DO alarm loop is alive (it re-arms itself every tick).
  async scheduled(event, env, ctx) {
    const stub = env.KEEPER.get(env.KEEPER.idFromName('main'));
    ctx.waitUntil(stub.fetch('https://keeper/_wake', { method: 'POST' }));
  },
};
async function rpcProxy(req, env) {
  if (req.method !== 'POST') return json(405, { error: 'POST only' });
  const ip = req.headers.get('CF-Connecting-IP') || '?', t = now();
  const a = (rpcHits.get(ip) || []).filter(x => t - x < 60000); a.push(t); rpcHits.set(ip, a);
  if (rpcHits.size > 5000) rpcHits.clear();
  if (a.length > 600) return json(429, { error: 'rpc proxy: slow down' });
  const body = await req.text(); if (body.length > 200000) return json(413, { error: 'body too large' });
  let last;
  for (const u of rpcUrls(env)) {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        if (r.status !== 429 && r.status < 500) return new Response(r.body, { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
        last = r.status;
      } catch (e) { last = e.message; }
      await sleep(300 * 2 ** i);
    }
  }
  return json(502, { error: 'rpc proxy: upstream ' + last });
}

// ---- Durable Object -------------------------------------------------------------------------------
export class Keeper extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env; this.rpc = S.rpcClient(rpcUrls(env));
    this.tickMs = Math.max(3000, Number(env.TICK_MS || 5000)); this.heartbeatMs = Math.max(5000, Number(env.HEARTBEAT_MS || 15000));
    this.dryrun = env.DRYRUN_NO_POST === '1';
    this.lastPost = { at: 0, sig: null, price: null }; this.posting = null; this.hits = new Map();
    this.oracleCache = null; this.posCache = { t: 0, list: [], ok: false }; this.lowSol = false; this.lastBalCheck = 0;
    this.filt = T.makeFilter(); this.filtMint = null; this.tickBusy = false; this.lastTrackWrite = 0; this.stats = { posts: 0, fails: 0, since: now() };
    this.ready = ctx.blockConcurrencyWhile(() => this.init());
  }
  async init() {
    const e = this.env;
    const cfg = { programId: e.PROGRAM_ID, pool: e.POOL, collateralMint: e.COLLATERAL_MINT, borrowMint: e.BORROW_MINT };
    for (const [k, v] of Object.entries(cfg)) if (!isAddr(v)) throw Error('config var missing: ' + k);
    this.cfg = cfg;
    this.priceKey = await S.loadKey(e.PRICE_AUTHORITY_KEY, 'PRICE_AUTHORITY_KEY');
    this.faucetKey = await S.loadKey(e.FAUCET_KEY, 'FAUCET_KEY');
    this.deskKey = await S.loadKey(e.DESK_KEY, 'DESK_KEY');
    if (e.EXPECT_PRICE_AUTHORITY && this.priceKey.address !== e.EXPECT_PRICE_AUTHORITY) throw Error('PRICE_AUTHORITY_KEY is not ' + e.EXPECT_PRICE_AUTHORITY);
    if (e.EXPECT_DESK && this.deskKey.address !== e.EXPECT_DESK) throw Error('DESK_KEY is not ' + e.EXPECT_DESK);
    if (e.EXPECT_FAUCET && this.faucetKey.address !== e.EXPECT_FAUCET) throw Error('FAUCET_KEY is not ' + e.EXPECT_FAUCET);
    this.priceAcc = await S.findPda([new TextEncoder().encode('price'), S.pk(cfg.pool)], cfg.programId);
    this.deskAtas = { [cfg.collateralMint]: await S.ata(this.deskKey.address, cfg.collateralMint), [cfg.borrowMint]: await S.ata(this.deskKey.address, cfg.borrowMint) };
    this.faucetAta = await S.ata(this.faucetKey.address, cfg.collateralMint);
    // v2.1.4: optional Pyth-backed pool (same program, same test USDC collateral, its own borrow token)
    this.pyth = null;
    if (e.PYTH_POOL) {
      const y = { pool: e.PYTH_POOL, borrowMint: e.PYTH_BORROW_MINT, feedAccount: e.PYTH_FEED_ACCOUNT, feedId: String(e.PYTH_FEED_ID || '').toLowerCase(), symbol: e.PYTH_SYMBOL || 'SOL' };
      for (const k of ['pool', 'borrowMint', 'feedAccount']) if (!isAddr(y[k])) throw Error('PYTH config var missing: ' + k);
      if (!/^[0-9a-f]{64}$/.test(y.feedId)) throw Error('PYTH_FEED_ID must be 64 hex chars');
      y.borrowDecimals = Number(e.PYTH_BORROW_DECIMALS || 9); y.collateralDecimals = Number(e.COLLATERAL_DECIMALS || 6);
      y.refreshMs = Math.max(10000, Number(e.PYTH_REFRESH_MS || 30000));
      y.priceAcc = await S.findPda([new TextEncoder().encode('price'), S.pk(y.pool)], cfg.programId);
      y.last = { at: 0, sig: null, publishTime: null, error: null }; y.stats = { refreshes: 0, skipped: 0, fails: 0 };
      this.deskAtas[y.borrowMint] = await S.ata(this.deskKey.address, y.borrowMint);
      this.pyth = y;
    }
    this.ignore = new Set(String(e.IGNORE_OWNERS || '').split(',').map(s => s.trim()).filter(Boolean));
    this.knownOwners = String(e.KNOWN_OWNERS || '').split(',').map(s => s.trim()).filter(Boolean);
    const st = this.ctx.storage;
    this.target = (await st.get('target')) || null; // scaled price string
    this.track = (await st.get('track')) || null;
    this.lastOpens = (await st.get('lastOpens')) || [];
    this.lastGpa = 0;
  }
  async ensureNetwork() {
    if (this.networkOk) return;
    const g = await this.rpc('getGenesisHash');
    if (g !== DEVNET_GENESIS) throw Error('RPC is not Solana devnet (genesis ' + g + '); refusing');
    if (!this.target) { const o = await this.oracle(true); this.target = o.price.toString(); await this.ctx.storage.put('target', this.target); } // first boot: start at the on-chain price (no jump)
    this.networkOk = true;
  }
  async ensureAlarm() { if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(now() + 1000); }
  async setTarget(scaled) { this.target = scaled.toString(); await this.ctx.storage.put('target', this.target); }
  async saveTrack(force) { if (force || now() - this.lastTrackWrite > 15000) { this.lastTrackWrite = now(); await this.ctx.storage.put('track', this.track); } }
  limited(ip, bucket, max, windowMs) {
    const k = bucket + '|' + ip, t = now(); const a = (this.hits.get(k) || []).filter(x => t - x < windowMs); a.push(t); this.hits.set(k, a);
    if (this.hits.size > 2000) this.hits.clear(); return a.length > max;
  }

  // -- chain reads
  async oracle(fresh) {
    if (!fresh && this.oracleCache && now() - this.oracleCache.at < 3500) return this.oracleCache;
    const r = await this.rpc('getMultipleAccounts', [[S.b58encode(this.priceAcc), S.b58encode(S.CLOCK_SYSVAR)], { encoding: 'base64', commitment: 'confirmed' }]);
    const [pi, ci] = r.value; if (!pi) throw Error('price account not found');
    const pd = S.unb64(pi.data[0]), cd = S.unb64(ci.data[0]);
    if (!PRICE_DISC.every((b, i) => pd[i] === b)) throw Error('not a PriceAccount');
    const price = S.rdU(pd, 40, 16), updatedAt = S.rdI64(pd, 56), clock = S.rdI64(cd, 32);
    this.oracleCache = { price, age: Number(clock - updatedAt), at: now() };
    return this.oracleCache;
  }
  async tokenAmount(addr) {
    const r = await this.rpc('getAccountInfo', [S.b58encode(addr), { encoding: 'base64', commitment: 'confirmed' }]);
    return r.value ? S.rdU(S.unb64(r.value.data[0]), 64, 8) : 0n;
  }
  async sendTx(bytes) { return this.rpc('sendTransaction', [S.b64(bytes), { encoding: 'base64', preflightCommitment: 'processed', maxRetries: 5 }]); }
  async confirm(sig, ms) {
    const until = now() + ms; await sleep(900);
    while (now() < until) {
      const r = await this.rpc('getSignatureStatuses', [[sig]]); const s = r.value[0];
      if (s && s.err) throw Error('transaction failed: ' + JSON.stringify(s.err));
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return true;
      await sleep(900);
    }
    throw Error('not confirmed after ' + Math.round(ms / 1000) + 's');
  }
  async blockhash(maxAgeMs = 0) { // price posts reuse a blockhash for up to 25 s (valid ~60 s): fewer RPC calls on the free-tier key
    if (maxAgeMs && this.bhCache && now() - this.bhCache.at < maxAgeMs) return this.bhCache.v;
    const v = (await this.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])).value; this.bhCache = { v, at: now() }; return v;
  }

  // -- price posting (price-authority key)
  postPrice(force, waitMs = 20000) {
    if (this.posting) return this.posting;
    if (!force && now() - this.lastPost.at < 4000) return Promise.resolve(this.lastPost);
    this.posting = (async () => {
      const target = BigInt(this.target); const bh = await this.blockhash(); // always fresh: an identical message (same price + blockhash) would be a duplicate transaction and not refresh the on-chain timestamp
      const tx = await S.buildTx(this.priceKey.address, [S.updatePriceIx(this.cfg.programId, this.cfg.pool, this.priceAcc, this.priceKey.address, target)], bh.blockhash, [this.priceKey]);
      if (this.dryrun) {
        const sim = await this.rpc('simulateTransaction', [S.b64(tx.bytes), { encoding: 'base64', sigVerify: true, commitment: 'confirmed' }]);
        if (sim.value.err) throw Error('dry-run simulate failed: ' + JSON.stringify(sim.value.err) + ' ' + (sim.value.logs || []).slice(-3).join(' | '));
        this.lastPost = { at: now(), sig: 'dryrun:' + tx.signature, price: target.toString(), simulated: true }; return this.lastPost;
      }
      const sig = await this.sendTx(tx.bytes);
      this.lastPost = { at: now(), sig, price: target.toString(), confirmed: false };
      try { await this.confirm(sig, waitMs); this.lastPost.confirmed = true; this.stats.posts++; } catch (e) { this.stats.fails++; throw e; }
      this.oracleCache = null; return this.lastPost;
    })().finally(() => { this.posting = null; });
    return this.posting;
  }

  // -- v2.1.4 Pyth-backed pool
  async pythQuote() {
    const y = this.pyth; if (!y) throw err('no Pyth pool configured', 404);
    const r = await this.rpc('getMultipleAccounts', [[y.feedAccount, S.b58encode(S.CLOCK_SYSVAR)], { encoding: 'base64', commitment: 'confirmed' }]);
    const [fi, ci] = r.value;
    if (!fi) throw err('Pyth price account not found', 503);
    if (fi.owner !== PYTH_RECEIVER) throw err('Pyth price account is not owned by the Pyth receiver', 503);
    const q = S.decodePriceUpdateV2(S.unb64(fi.data[0]));
    if (q.feedId !== y.feedId) throw err('Pyth feed id mismatch', 503);
    if (!q.full) throw err('Pyth update is not fully verified', 503);
    const clock = S.rdI64(S.unb64(ci.data[0]), 32);
    q.age = Number(clock - q.publishTime);
    q.usd = Number(q.price) * 10 ** q.expo;
    q.confBps = Number(q.conf) * 10000 / Number(q.price);
    // pool price (borrow base units per collateral base unit, x1e9), mirrors convert_feed_price(invert=true)
    const e = y.borrowDecimals - y.collateralDecimals + 9 - q.expo;
    if (q.price <= 0n || e < 0 || e > 38) throw err('Pyth price out of range', 503);
    q.poolPrice = 10n ** BigInt(e) / q.price;
    return q;
  }
  async tickPyth() {
    const y = this.pyth; if (!y || this.lowSol || now() - y.last.at < y.refreshMs) return;
    y.last.at = now();
    let q; try { q = await this.pythQuote(); } catch (e) { y.last.error = String(e.message).slice(0, 160); y.stats.fails++; return; }
    if (y.last.publishTime != null && q.publishTime <= BigInt(y.last.publishTime)) { y.stats.skipped++; return; } // nothing newer to record
    if (q.age > 60) { y.last.error = 'Pyth feed is ' + q.age + ' s old; not refreshing'; y.stats.skipped++; return; }
    try {
      const bh = await this.blockhash(25000);
      const tx = await S.buildTx(this.priceKey.address, [S.refreshPriceIx(this.cfg.programId, y.pool, y.priceAcc, y.feedAccount)], bh.blockhash, [this.priceKey]);
      if (this.dryrun) {
        const sim = await this.rpc('simulateTransaction', [S.b64(tx.bytes), { encoding: 'base64', sigVerify: true, commitment: 'confirmed' }]);
        if (sim.value.err) throw Error('dry-run simulate failed: ' + JSON.stringify(sim.value.err));
        y.last = { ...y.last, sig: 'dryrun:' + tx.signature, publishTime: q.publishTime.toString(), usd: q.usd, error: null }; return;
      }
      const sig = await this.sendTx(tx.bytes); await this.confirm(sig, 15000);
      y.last = { ...y.last, sig, publishTime: q.publishTime.toString(), usd: q.usd, confirmedAt: now(), error: null }; y.stats.refreshes++;
    } catch (e) { y.last.error = String(e.message).slice(0, 160); y.stats.fails++; console.log('pyth refresh failed:', y.last.error); }
  }
  async pythStatus() {
    const y = this.pyth; if (!y) return { ok: false, error: 'no Pyth pool configured' };
    const q = await this.pythQuote().catch(e => ({ error: String(e.message).slice(0, 160) }));
    return { ok: !q.error, pool: y.pool, oracle: 'pyth', feed: y.symbol + '/USD', feedId: y.feedId, feedAccount: y.feedAccount, borrowMint: y.borrowMint,
      usd: q.usd ?? null, ageSeconds: q.age ?? null, confBps: q.confBps != null ? Number(q.confBps.toFixed(3)) : null, publishTime: q.publishTime != null ? new Date(Number(q.publishTime) * 1000).toISOString() : null,
      feedError: q.error || null, refreshEveryMs: y.refreshMs, lastRefreshSig: y.last.sig, lastRefreshAt: y.last.confirmedAt ? new Date(y.last.confirmedAt).toISOString() : null,
      lastRefreshError: y.last.error, refreshes: y.stats.refreshes, skipped: y.stats.skipped, fails: y.stats.fails, lowSol: this.lowSol };
  }

  // -- live coin
  // Live USD price of the tracked coin. Several free sources, because Cloudflare's shared egress IPs are often
  // rate-limited (HTTP 429) by any single one. A source that answers 429 is skipped for 45 s.
  liveSources(track) {
    const HDR = { accept: 'application/json' };
    const dexPairs = d => (Array.isArray(d) ? d : (d && d.pairs) || []).filter(x => x && Number(x.priceUsd) > 0 && (!x.chainId || x.chainId === 'solana'))
      .sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    const m = encodeURIComponent(track.mint);
    const dex = url => async () => { const r = await fetch(url, { headers: HDR }); if (!r.ok) return [r.status]; const p = dexPairs(await r.json())[0]; return p ? { usd: Number(p.priceUsd), marketCap: Number(p.marketCap || p.fdv || 0) } : [0]; };
    return [
      ['dexscreener', dex('https://api.dexscreener.com/tokens/v1/solana/' + m)],
      ['jupiter', async () => { const r = await fetch('https://lite-api.jup.ag/price/v3?ids=' + m, { headers: HDR }); if (!r.ok) return [r.status]; const v = Number(((await r.json())[track.mint] || {}).usdPrice); return v > 0 ? { usd: v, marketCap: 0 } : [0]; }],
      ['raydium', async () => { const r = await fetch('https://api-v3.raydium.io/mint/price?mints=' + m, { headers: HDR }); if (!r.ok) return [r.status]; const v = Number(((await r.json()).data || {})[track.mint]); return v > 0 ? { usd: v, marketCap: 0 } : [0]; }],
      ['dexscreener2', dex('https://api.dexscreener.com/latest/dex/tokens/' + m)],
      ['gecko', async () => { if (!track.pairAddress) return [0]; const r = await fetch('https://api.geckoterminal.com/api/v2/networks/solana/pools/' + encodeURIComponent(track.pairAddress), { headers: HDR }); if (!r.ok) return [r.status]; const a = ((await r.json()).data || {}).attributes || {}; const v = Number(a.base_token_price_usd); return v > 0 ? { usd: v, marketCap: Number(a.fdv_usd || a.market_cap_usd || 0) } : [0]; }],
    ];
  }
  async fetchLive(track) {
    const why = []; this.skip = this.skip || {};
    const sources = this.liveSources(track);
    if (track.src) sources.sort((a, b) => (b[0] === track.src) - (a[0] === track.src)); // keep using the source the anchor was taken from while it answers
    for (const [name, fn] of sources) {
      if (this.skip[name] && now() < this.skip[name]) { why.push(name + ' backing off'); continue; }
      try {
        const r = await fn();
        if (Array.isArray(r)) { why.push(name + (r[0] ? ' HTTP ' + r[0] : ' no price')); if (r[0] === 429 || r[0] === 403) this.skip[name] = now() + 45000; continue; }
        return { ...r, src: name };
      } catch (e) { why.push(name + ' ' + String(e.message).slice(0, 40)); }
    }
    throw Error('no live price source answered (' + why.join('; ') + ')');
  }
  async diagSources(mint, pairAddress) { // GET /test/feed-debug?mint=  : what each price source answers right now
    const out = {};
    for (const [name, fn] of this.liveSources({ mint, pairAddress })) { try { const r = await fn(); out[name] = Array.isArray(r) ? (r[0] ? 'HTTP ' + r[0] : 'no price') : 'ok ' + r.usd; } catch (e) { out[name] = 'error ' + String(e.message).slice(0, 50); } }
    return out;
  }
  // For user actions (pick / resume a coin): a few attempts, ignoring the 429 back-off, before giving up.
  async fetchLiveRetry(track) {
    let last;
    for (let i = 0; i < 4; i++) { try { return await this.fetchLive(track); } catch (e) { last = e; this.skip = {}; await sleep(1500 * (i + 1)); } }
    throw last;
  }
  decodePos(d) {
    if (!POSITION_DISC.every((b, i) => d[i] === b)) return null;
    return { pool: S.b58encode(d.slice(8, 40)), owner: S.b58encode(d.slice(40, 72)), collateral: S.rdU(d, 72, 8), debtShares: S.rdU(d, 80, 8) };
  }
  isOpen(p) { return p && p.pool === this.cfg.pool && (p.collateral > 0n || p.debtShares > 0n) && !this.ignore.has(p.owner); }
  // Owners we can check cheaply via their position PDA (getMultipleAccounts). lastOpens is a watch
  // list, not only the last GPA result: faucet/desk add the wallet as soon as it is used, and
  // KNOWN_OWNERS (e.g. Casey's Phantom) are always included. GPA is only a discovery fallback.
  watchOwners() {
    const s = new Set();
    for (const row of this.lastOpens) if (row && row.owner) s.add(row.owner);
    for (const o of this.knownOwners) s.add(o);
    return [...s].filter(o => isAddr(o) && !this.ignore.has(o));
  }
  async watchOwner(owner) {
    const o = String(owner || '');
    if (!isAddr(o) || this.ignore.has(o)) return;
    if (this.lastOpens.some(r => r.owner === o)) return;
    this.lastOpens = [...this.lastOpens, { owner: o }];
    this.posCache = { t: 0, list: this.posCache.list, ok: false }; // next status rechecks PDAs
    await this.ctx.storage.put('lastOpens', this.lastOpens);
  }
  async recheckOwners(owners) {
    if (!owners.length) return [];
    const pdas = [];
    for (const o of owners) pdas.push(S.b58encode(await S.findPda([new TextEncoder().encode('position'), S.pk(this.cfg.pool), S.pk(o)], this.cfg.programId)));
    const r = await this.rpc('getMultipleAccounts', [pdas, { encoding: 'base64', commitment: 'confirmed' }]);
    return r.value.map(v => v && this.decodePos(S.unb64(v.data[0]))).filter(p => this.isOpen(p)).map(p => ({ owner: p.owner }));
  }
  async recheckKnown() { return this.recheckOwners(this.watchOwners()); }
  // discover=true (coin-switch lock): also run getProgramAccounts once, in case a short exists for a
  // wallet we have not watched yet. Status uses discover=false: PDA check only, plus a GPA at most
  // once a minute if the watch list is empty (keeps Helius use modest; GPA is the expensive call).
  async openPositions(maxAgeMs = 8000, { discover = false } = {}) {
    if (!discover && this.posCache.ok && now() - this.posCache.t < maxAgeMs) return this.posCache.list;
    let list = await this.recheckKnown().catch(() => null);
    const needDiscover = discover || (list && list.length === 0 && this.watchOwners().length === 0) || (now() - this.lastGpa > 60000 && (!list || !list.length));
    // Never treat an empty or failed GPA as "no open shorts" when PDAs already found some.
    if (needDiscover && (discover || !list || !list.length)) {
      try {
        const accs = await this.rpc('getProgramAccounts', [this.cfg.programId, { encoding: 'base64', commitment: 'confirmed', filters: [{ dataSize: 88 }, { memcmp: { offset: 8, bytes: this.cfg.pool } }] }]);
        this.lastGpa = now();
        const fromGpa = [];
        for (const a of accs) { const p = this.decodePos(S.unb64(a.account.data[0])); if (this.isOpen(p)) fromGpa.push({ owner: p.owner }); }
        if (fromGpa.length) {
          const have = new Set((list || []).map(r => r.owner));
          list = list || [];
          for (const r of fromGpa) if (!have.has(r.owner)) list.push(r);
        } else if (list == null) list = [];
      } catch (e) {
        if (list == null) {
          if (this.posCache.ok && this.posCache.list.length) list = this.posCache.list;
          else throw err('could not check open positions; not switching tokens', 503);
        }
      }
    }
    if (list == null) list = this.posCache.list || [];
    this.posCache = { t: now(), list, ok: true };
    // Remember currently-open owners (and keep KNOWN_OWNERS in the watch set via watchOwners()).
    // Do not replace the watch list with an empty GPA result: that was dropping a just-opened short.
    const have = new Set(this.lastOpens.map(r => r.owner));
    let changed = false;
    for (const r of list) if (!have.has(r.owner)) { this.lastOpens.push(r); have.add(r.owner); changed = true; }
    // Drop from the watch list only when the PDA check confirmed that owner is no longer open,
    // and they are not a configured known owner.
    const known = new Set(this.knownOwners);
    const open = new Set(list.map(r => r.owner));
    const kept = this.lastOpens.filter(r => open.has(r.owner) || known.has(r.owner));
    if (kept.length !== this.lastOpens.length) { this.lastOpens = kept; changed = true; }
    if (changed) await this.ctx.storage.put('lastOpens', this.lastOpens);
    return list;
  }
  async trackStatus() {
    const t = this.track; const o = await this.oracle().catch(() => null);
    // Same source of truth as the switch lock: position PDAs of watched wallets (not a cached empty GPA).
    const opens = await this.openPositions(5000).catch(() => this.posCache.list || []);
    const poolUsd = o ? scaledToUsd(o.price) : scaledToUsd(this.target);
    if (!t) return { ok: true, mode: 'off', mint: null, oracleUsd: poolUsd, synced: true, openPositions: opens.length, openOwners: opens.map(r => r.owner), devnetMapped: true };
    const target = t.targetUsd || scaledToUsd(this.target); const mode = t.mode || 'live';
    const stale = !t.marketAt || now() - t.marketAt > T.STALE_MS;
    return { ok: true, mode, mint: t.mint, symbol: t.symbol, name: t.name, pairAddress: t.pairAddress, priceUsd: t.marketUsd, marketUsd: t.marketUsd, targetUsd: target, oracleUsd: poolUsd,
      marketCap: t.anchorMarketCap > 0 && t.anchorPoolUsd > 0 ? t.anchorMarketCap * poolUsd / t.anchorPoolUsd : null,
      supply: t.anchorMarketCap > 0 && t.anchorPoolUsd > 0 ? t.anchorMarketCap / t.anchorPoolUsd : null,
      synced: Math.abs(poolUsd - target) / Math.max(poolUsd, target) < 0.01, openPositions: opens.length, openOwners: opens.map(r => r.owner), updatedAt: t.marketAt || null,
      poller: mode === 'live', devnetMapped: true, scaleK: t.anchorPoolUsd / t.anchorLiveUsd, anchorPoolUsd: t.anchorPoolUsd, anchorLiveUsd: t.anchorLiveUsd,
      changePct: t.marketUsd ? (t.marketUsd / t.anchorLiveUsd - 1) * 100 : null, feedStale: mode === 'live' && stale, holdReason: t.holdReason || null, catchingUp: !!t.catchingUp, limited: !!t.limited };
  }
  async applyTrackPost(j) {
    const cur = this.track;
    if (j && (j.mode === 'manual' || j.mode === 'live') && !j.mint) {
      if (!cur) throw err('no token is being tracked', 400);
      if (j.mode === 'live') {
        const live = await this.fetchLiveRetry(cur).catch(() => { throw err('the live price feed is not answering; try again in a moment', 502); });
        this.filt.reset(live.usd); this.filtMint = cur.mint;
        Object.assign(cur, { mode: 'live', anchorPoolUsd: scaledToUsd(this.target), anchorLiveUsd: live.usd, anchorMarketCap: live.marketCap || cur.anchorMarketCap, src: live.src, marketUsd: live.usd, marketAt: now(), holdReason: null, startedAt: now() });
      } else cur.mode = 'manual';
      this.track = cur; await this.saveTrack(true); return this.trackStatus();
    }
    const mint = String((j && j.mint) || '').trim();
    if (!isAddr(mint)) throw err('a valid token mint is required', 400);
    this.posCache.t = 0; const opens = await this.openPositions(0, { discover: true });
    if (opens.length && cur && cur.mint !== mint) throw err('A short is already open on ' + (cur.symbol || cur.mint) + '. Close it before switching the pool to another token.', 409, { code: 'open-short', tracked: { mint: cur.mint, symbol: cur.symbol, name: cur.name, pairAddress: cur.pairAddress }, openPositions: opens.length });
    if (opens.length && !cur) throw err('A short is already open on the test MEME at its manual price. Close it before switching the pool to a live token.', 409, { code: 'open-short', tracked: { mint: null, symbol: 'MEME' }, openPositions: opens.length });
    if (cur && cur.mint === mint && (cur.mode || 'live') === 'live') return this.trackStatus();
    const next = { mint, symbol: String(j.symbol || 'TOKEN').replace(/[^\w .-]/g, '').slice(0, 24), name: String(j.name || j.symbol || 'TOKEN').replace(/[^\w .-]/g, '').slice(0, 64), pairAddress: isAddr(j.pairAddress) ? String(j.pairAddress) : null };
    const live = await this.fetchLiveRetry(next).catch(e => { throw err('could not read that token\'s live price (' + String(e && e.message).slice(0, 120) + '); nothing was changed', 502); });
    if (!(live.usd > 0)) throw err('that token has no live price', 502);
    this.filt.reset(live.usd); this.filtMint = mint;
    Object.assign(next, { mode: 'live', anchorPoolUsd: scaledToUsd(this.target), anchorLiveUsd: live.usd, anchorMarketCap: live.marketCap || 0, src: live.src, marketUsd: live.usd, marketAt: now(), startedAt: now() });
    this.track = next; await this.saveTrack(true);
    console.log('tracking started', next.symbol, mint, 'anchor pool $' + next.anchorPoolUsd, 'live $' + live.usd);
    return this.trackStatus();
  }
  async tickTrack() {
    const t = this.track; if (!t || (t.mode || 'live') !== 'live') return;
    if (this.filtMint !== t.mint) { this.filt.reset(t.marketUsd || null); this.filtMint = t.mint; }
    let live; try { live = await this.fetchLive(t); } catch (e) { console.log('track feed skip:', String(e.message).slice(0, 120)); return; }
    if (live.src !== t.src) { // another source answered: its price level differs slightly, so rebase the anchor to avoid a false jump
      console.log('track source', t.src, '->', live.src);
      if (t.marketUsd > 0 && live.usd > 0) { t.anchorLiveUsd = t.anchorLiveUsd * live.usd / t.marketUsd; this.filt.reset(live.usd); }
      t.src = live.src;
    }
    const usd = this.filt.accept(live.usd); if (usd == null) { console.log('track: held a suspicious reading', live.usd); return; }
    t.marketUsd = usd; t.marketAt = now(); if (live.marketCap > 0) t.marketCap = live.marketCap;
    if (now() - this.lastBalCheck > 60000) { this.lastBalCheck = now(); this.lowSol = (await this.rpc('getBalance', [this.priceKey.address, { commitment: 'confirmed' }]).then(r => r.value / 1e9).catch(() => 1)) < 0.03; }
    t.holdReason = this.lowSol ? 'price-authority wallet is low on SOL; price held' : null;
    const r = T.nextPost({ anchorPoolUsd: t.anchorPoolUsd, anchorLiveUsd: t.anchorLiveUsd, liveUsd: usd, lastPostedUsd: scaledToUsd(this.target) });
    t.targetUsd = r.raw; t.catchingUp = r.catchingUp; t.limited = r.raw <= T.LO * 1.0001 || r.raw >= T.HI * 0.9999;
    if (r.post && !this.lowSol && now() - this.lastPost.at >= 2500) {
      await this.setTarget(usdToScaled(r.next));
      try { const p = await this.postPrice(true, 12000); t.lastPostSig = p.sig; } catch (e) { console.log('track post failed (heartbeat will retry):', String(e.message).slice(0, 160)); }
    }
    await this.saveTrack(false);
  }
  async alarm() {
    await this.ready;
    try {
      await this.ensureNetwork();
      if (!this.tickBusy) {
        this.tickBusy = true;
        try {
          await this.tickTrack().catch(e => console.log('track tick error', String(e.message).slice(0, 160)));
          await this.tickPyth().catch(e => console.log('pyth tick error', String(e.message).slice(0, 160)));
          if (now() - this.lastPost.at >= this.heartbeatMs && !this.lowSol) await this.postPrice(true, 12000).catch(e => console.log('heartbeat failed:', String(e.message).slice(0, 160)));
        } finally { this.tickBusy = false; }
      }
    } catch (e) { console.log('alarm error', String(e.message || e).slice(0, 200)); }
    finally { await this.ctx.storage.setAlarm(now() + this.tickMs); }
  }

  // -- desk + faucet
  async swap({ owner, side, amount, pool }) {
    if (!isAddr(owner)) throw err('bad wallet address', 400);
    try { amount = BigInt(amount); } catch (e) { throw err('bad amount', 400); }
    if (amount <= 0n || amount > 10n ** 17n) throw err('bad amount', 400);
    let o, c;
    if (pool && this.pyth && pool === this.pyth.pool) {
      // v2.1.4: Pyth-backed pool: desk price = Pyth mid price (no keeper price involved)
      const q = await this.pythQuote();
      if (q.age > PYTH_DESK_MAX_AGE) throw err('the Pyth ' + this.pyth.symbol + '/USD price is ' + q.age + ' s old; try again in a few seconds', 503);
      o = { price: q.poolPrice, age: q.age }; c = { collateralMint: this.cfg.collateralMint, borrowMint: this.pyth.borrowMint };
    } else {
      if (pool && pool !== this.cfg.pool) throw err('unknown pool for this desk', 400);
      if (amount > 10n ** 14n) throw err('bad amount', 400);
      await this.watchOwner(owner);
      o = await this.oracle(true);
      if (o.age > 10) { await this.postPrice(true); o = await this.oracle(true); }
      c = this.cfg;
    }
    const price = o.price;
    let inMint, outMint, inAmount, outAmount;
    if (side === 'sell') { inMint = c.borrowMint; outMint = c.collateralMint; inAmount = amount; outAmount = amount * SCALE / price * (BPS - FEE_BPS) / BPS; }
    else if (side === 'buy') { inMint = c.collateralMint; outMint = c.borrowMint; outAmount = amount; inAmount = ceilDiv(ceilDiv(amount * SCALE, price) * (BPS + FEE_BPS), BPS); }
    else throw err('side must be sell or buy', 400);
    if (outAmount <= 0n) throw err('amount too small', 400);
    if ((await this.tokenAmount(this.deskAtas[outMint])) < outAmount) throw err('the test desk is out of that token; ask the operator to refill it', 409);
    const ixs = [await S.createAtaIdempotentIx(owner, owner, outMint),
      S.tokenTransferIx(await S.ata(owner, inMint), this.deskAtas[inMint], owner, inAmount),
      S.tokenTransferIx(this.deskAtas[outMint], await S.ata(owner, outMint), this.deskKey.address, outAmount)];
    const bh = await this.blockhash();
    const tx = await S.buildTx(owner, ixs, bh.blockhash, [this.deskKey]);
    return { tx: S.b64(tx.bytes), inAmount: inAmount.toString(), outAmount: outAmount.toString(), inMint, outMint, desk: this.deskKey.address, oraclePrice: price.toString(), oracleAge: o.age, feeBps: Number(FEE_BPS), lastValidBlockHeight: bh.lastValidBlockHeight };
  }
  async faucet({ owner }) {
    if (!isAddr(owner)) throw err('bad wallet address', 400);
    await this.watchOwner(owner);
    let pkb; try { pkb = S.pk(owner); } catch (e) { throw err('bad wallet address', 400); }
    if (!S.isOnCurve(pkb)) throw err('that is not a wallet address', 400);
    const t = now(); const st = this.ctx.storage;
    const mine = ((await st.get('faucet:' + owner)) || []).filter(x => t - x < DAY);
    const global = ((await st.get('faucet:global')) || []).filter(x => t - x < DAY);
    if (mine.length >= FAUCET_PER_WALLET_DAY) throw err(`faucet limit: ${FAUCET_PER_WALLET_DAY} requests per wallet per day`, 429);
    if (global.length >= FAUCET_GLOBAL_DAY) throw err('faucet is out for today', 429);
    mine.push(t); global.push(t); await st.put({ ['faucet:' + owner]: mine, 'faucet:global': global });
    const c = this.cfg;
    const ixs = [await S.createAtaIdempotentIx(this.faucetKey.address, owner, c.collateralMint), S.tokenTransferIx(this.faucetAta, await S.ata(owner, c.collateralMint), this.faucetKey.address, FAUCET_AMOUNT)];
    const bh = await this.blockhash(); const tx = await S.buildTx(this.faucetKey.address, ixs, bh.blockhash, [this.faucetKey]);
    if (this.dryrun) {
      const sim = await this.rpc('simulateTransaction', [S.b64(tx.bytes), { encoding: 'base64', sigVerify: true, commitment: 'confirmed' }]);
      if (sim.value.err) throw err('dry-run simulate failed: ' + JSON.stringify(sim.value.err), 500);
      return { ok: true, sol: 0, usdc: Number(FAUCET_AMOUNT / 1_000_000n), sig: 'dryrun:' + tx.signature, simulated: true };
    }
    const sig = await this.sendTx(tx.bytes); await this.confirm(sig, 25000);
    return { ok: true, sol: 0, usdc: Number(FAUCET_AMOUNT / 1_000_000n), sig };
  }

  async fetch(req) {
    await this.ready;
    const url = new URL(req.url); const ip = req.headers.get('x-client-ip') || '?';
    try {
      await this.ensureAlarm();
      if (url.pathname === '/_wake') return json(200, { ok: true });
      await this.ensureNetwork();
      if (req.method === 'GET') {
        if (url.pathname === '/health') return json(200, { ok: true, network: 'devnet', pool: this.cfg.pool, pythPool: this.pyth ? this.pyth.pool : null, dryrun: this.dryrun });
        if (url.pathname === '/pyth/status') return json(200, await this.pythStatus());
        if (url.pathname === '/test/price') return json(200, { usd: scaledToUsd(this.target), min: MIN_USD, max: MAX_USD, devnetTest: true });
        if (url.pathname === '/status') { const o = await this.oracle(true); return json(200, { oracleAgeSeconds: o.age, oracleUsd: scaledToUsd(o.price), lastPost: this.lastPost.at ? new Date(this.lastPost.at).toISOString() : null, lastPostConfirmed: !!this.lastPost.confirmed, tickMs: this.tickMs, heartbeatMs: this.heartbeatMs, postsSinceStart: this.stats.posts, failsSinceStart: this.stats.fails, since: new Date(this.stats.since).toISOString(), lowSol: this.lowSol, dryrun: this.dryrun, priceAuthority: this.priceKey.address, faucet: this.faucetKey.address, desk: this.deskKey.address }); }
        if (url.pathname === '/test/track-token') return json(200, await this.trackStatus());
        if (url.pathname === '/test/feed-debug') { const m = url.searchParams.get('mint') || ''; if (!isAddr(m)) return json(400, { error: 'mint=' }); if (this.limited(ip, 'dbg', 6, 60000)) return json(429, { error: 'slow down' }); return json(200, await this.diagSources(m, url.searchParams.get('pair') || null)); }
        return json(404, { error: 'not found' });
      }
      if (req.method === 'POST') {
        if (this.limited(ip, 'post', 40, 60000)) return json(429, { error: 'slow down a little (rate limit)' });
        let j = {}; try { const t = await req.text(); if (t.length > 20000) throw err('body too large', 413); j = t ? JSON.parse(t) : {}; } catch (e) { throw e.status ? e : err('bad json', 400); }
        if (url.pathname === '/price/refresh') { const r = await this.postPrice(false); return json(200, { ok: true, sig: r.sig, usd: scaledToUsd(BigInt(r.price)), postedAt: new Date(r.at).toISOString() }); }
        if (url.pathname === '/test/price') {
          const usd = Number(j.usd);
          if (!(usd >= MIN_USD && usd <= MAX_USD)) return json(400, { error: `devnet test price must be between $${MIN_USD} and $${MAX_USD}` });
          await this.setTarget(usdToScaled(usd)); if (this.track) { this.track.mode = 'manual'; this.track.targetUsd = usd; await this.saveTrack(true); }
          const r = await this.postPrice(true);
          return json(200, { ok: true, usd: scaledToUsd(BigInt(r.price)), sig: r.sig, mode: this.track ? 'manual' : 'off' });
        }
        if (url.pathname === '/faucet') return json(200, await this.faucet(j));
        if (url.pathname === '/desk/swap') return json(200, await this.swap(j));
        if (url.pathname === '/test/track-token') return json(200, await this.applyTrackPost(j));
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      return json(e.status || 500, { error: String(e.message || e).slice(0, 300), ...(e.code ? { code: e.code } : {}), ...(e.tracked ? { tracked: e.tracked, openPositions: e.openPositions } : {}) });
    }
  }
}
