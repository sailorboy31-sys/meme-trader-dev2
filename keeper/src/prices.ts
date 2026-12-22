/** Read-only pump.fun / PumpSwap price reader. Never sends a transaction. */

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMPSWAP_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const WSOL = 'So11111111111111111111111111111111111111112';
export const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';
export const PRICE_SCALE = 1_000_000_000_000n;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58decode(str: string): Uint8Array {
  let n = 0n;
  for (const c of str) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  for (const c of str) { if (c === '1') out.unshift(0); else break; }
  return Uint8Array.from(out);
}

export function b58encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = '1' + s; }
  return s;
}

function rdU(d: Uint8Array, o: number, n: number): bigint {
  let v = 0n;
  for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(d[o + i]);
  return v;
}

export type BondingCurve = {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
};

export function decodeBondingCurve(data: Uint8Array): BondingCurve {
  if (data.length < 49) throw new Error('bonding curve account too small');
  return {
    virtualTokenReserves: rdU(data, 8, 8),
    virtualSolReserves: rdU(data, 16, 8),
    realTokenReserves: rdU(data, 24, 8),
    realSolReserves: rdU(data, 32, 8),
    tokenTotalSupply: rdU(data, 40, 8),
    complete: data[48] !== 0,
  };
}

export function bondingCurvePriceSol(curve: BondingCurve): number {
  if (curve.virtualTokenReserves === 0n) throw new Error('empty curve');
  // token 6 dp, SOL 9 dp: SOL per token = vSol/vTok * 10^(6-9) = vSol/vTok / 1000
  return Number(curve.virtualSolReserves) / Number(curve.virtualTokenReserves) / 1000;
}

export type PumpSwapPool = {
  poolBump: number;
  index: number;
  creator: string;
  baseMint: string;
  quoteMint: string;
  lpMint: string;
  poolBaseTokenAccount: string;
  poolQuoteTokenAccount: string;
  virtualQuoteReserves: bigint;
};

export function decodePumpSwapPool(data: Uint8Array): PumpSwapPool {
  if (data.length < 8 + 1 + 2 + 32 * 6 + 8) throw new Error('pumpswap pool too small');
  let o = 8;
  const poolBump = data[o]; o += 1;
  const index = data[o] | (data[o + 1] << 8); o += 2;
  const pk = () => { const s = b58encode(data.slice(o, o + 32)); o += 32; return s; };
  const creator = pk();
  const baseMint = pk();
  const quoteMint = pk();
  const lpMint = pk();
  const poolBaseTokenAccount = pk();
  const poolQuoteTokenAccount = pk();
  o += 8; // lp_supply
  if (data.length >= o + 32) o += 32; // coin_creator
  if (data.length >= o + 1) o += 1; // is_mayhem_mode
  if (data.length >= o + 1) o += 1; // is_cashback_coin
  let virtualQuoteReserves = 0n;
  if (data.length >= o + 16) {
    const raw = rdU(data, o, 16);
    virtualQuoteReserves = raw >= (1n << 127n) ? raw - (1n << 128n) : raw;
  }
  return { poolBump, index, creator, baseMint, quoteMint, lpMint, poolBaseTokenAccount, poolQuoteTokenAccount, virtualQuoteReserves };
}

export function pumpswapPriceSol(baseAmount: bigint, quoteAmount: bigint, virtualQuote: bigint, baseDecimals = 6, quoteDecimals = 9): number {
  const quote = quoteAmount + (virtualQuote > 0n ? virtualQuote : 0n);
  if (baseAmount <= 0n || quote <= 0n) throw new Error('empty pumpswap reserves');
  const base = Number(baseAmount) / 10 ** baseDecimals;
  const q = Number(quote) / 10 ** quoteDecimals;
  return q / base;
}

export function usdToScaled(usd: number): bigint {
  if (!(usd > 0) || !Number.isFinite(usd)) throw new Error('bad usd');
  return BigInt(Math.round(usd * 1e12));
}

export function scaledToUsd(p: bigint | string): number {
  return Number(BigInt(p)) / 1e12;
}

export type TwapSample = { t: number; usd: number };

export function computeTwap(samples: TwapSample[], now: number, windowMs: number): number | null {
  const rows = samples.filter(s => s.usd > 0 && now - s.t <= windowMs).sort((a, b) => a.t - b.t);
  if (!rows.length) return null;
  if (rows.length === 1) return rows[0].usd;
  let acc = 0;
  let span = 0;
  for (let i = 1; i < rows.length; i++) {
    const dt = rows[i].t - rows[i - 1].t;
    if (dt <= 0) continue;
    acc += rows[i - 1].usd * dt;
    span += dt;
  }
  const tail = Math.max(0, now - rows[rows.length - 1].t);
  acc += rows[rows.length - 1].usd * tail;
  span += tail;
  return span > 0 ? acc / span : rows[rows.length - 1].usd;
}

type RpcAccount = { data: [string, string]; owner: string } | null;

export async function rpcCall(url: string, method: string, params: unknown[]): Promise<any> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!r.ok) throw new Error('rpc HTTP ' + r.status);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}

async function getAccount(rpc: string, addr: string): Promise<RpcAccount> {
  const r = await rpcCall(rpc, 'getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }]);
  return r?.value || null;
}

function decodeAccountData(acc: RpcAccount): Uint8Array | null {
  if (!acc) return null;
  const b64 = Array.isArray(acc.data) ? acc.data[0] : null;
  if (!b64) return null;
  return Uint8Array.from(Buffer.from(b64, 'base64'));
}

export async function findPda(seeds: Uint8Array[], programId: string): Promise<string> {
  const { PublicKey } = await import('@solana/web3.js');
  const [pda] = PublicKey.findProgramAddressSync(seeds.map(s => Buffer.from(s)), new PublicKey(programId));
  return pda.toBase58();
}

export async function bondingCurveAddress(mint: string): Promise<string> {
  return findPda([Buffer.from('bonding-curve'), b58decode(mint)], PUMP_PROGRAM);
}

export async function pumpPoolAuthority(mint: string): Promise<string> {
  return findPda([Buffer.from('pool-authority'), b58decode(mint)], PUMP_PROGRAM);
}

export async function canonicalPumpSwapPool(mint: string): Promise<string> {
  const creator = await pumpPoolAuthority(mint);
  const index = Buffer.alloc(2); index.writeUInt16LE(0);
  return findPda([Buffer.from('pool'), index, b58decode(creator), b58decode(mint), b58decode(WSOL)], PUMPSWAP_PROGRAM);
}

export async function fetchSolUsd(): Promise<number> {
  const urls = [
    'https://lite-api.jup.ag/price/v3?ids=' + WSOL,
    'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (!r.ok) continue;
      const j = await r.json();
      const v = Number(j?.[WSOL]?.usdPrice ?? j?.solana?.usd);
      if (v > 0) return v;
    } catch { /* try next */ }
  }
  throw new Error('could not read SOL/USD');
}

export type LivePrice = {
  mint: string;
  usd: number;
  source: string;
  complete: boolean;
  solUsd: number | null;
  curve?: string;
  pumpswapPool?: string;
};

export async function readPumpPrice(mint: string, opts: { rpc?: string; solUsd?: number } = {}): Promise<LivePrice> {
  const rpc = opts.rpc || MAINNET_RPC;
  const solUsd = opts.solUsd ?? await fetchSolUsd();
  const curveAddr = await bondingCurveAddress(mint);
  const curveAcc = await getAccount(rpc, curveAddr);
  const curveData = decodeAccountData(curveAcc);
  if (curveData && curveAcc?.owner === PUMP_PROGRAM) {
    try {
      const curve = decodeBondingCurve(curveData);
      if (!curve.complete && curve.virtualTokenReserves > 0n && curve.virtualSolReserves > 0n) {
        const usd = bondingCurvePriceSol(curve) * solUsd;
        if (usd > 0) return { mint, usd, source: 'pump-bonding-curve', complete: false, solUsd, curve: curveAddr };
      }
    } catch { /* graduated or empty curves fall through to PumpSwap */ }
  }

  const poolCandidates: string[] = [];
  try { poolCandidates.push(await canonicalPumpSwapPool(mint)); } catch { /* creator may not be the pump authority */ }
  try {
    const ds = await fetch('https://api.dexscreener.com/tokens/v1/solana/' + mint, { headers: { accept: 'application/json' } });
    if (ds.ok) {
      const pairs = await ds.json();
      for (const p of (Array.isArray(pairs) ? pairs : [])) {
        if (p?.dexId === 'pumpswap' && typeof p.pairAddress === 'string') poolCandidates.push(p.pairAddress);
      }
    }
  } catch { /* HTTP discovery is optional */ }

  for (const poolAddr of [...new Set(poolCandidates)]) {
    try {
      const poolAcc = await getAccount(rpc, poolAddr);
      const poolData = decodeAccountData(poolAcc);
      if (!(poolData && poolAcc?.owner === PUMPSWAP_PROGRAM)) continue;
      const pool = decodePumpSwapPool(poolData);
      if (pool.baseMint !== mint && pool.quoteMint !== mint) continue;
      const [baseAcc, quoteAcc] = await Promise.all([
        getAccount(rpc, pool.poolBaseTokenAccount),
        getAccount(rpc, pool.poolQuoteTokenAccount),
      ]);
      const baseData = decodeAccountData(baseAcc);
      const quoteData = decodeAccountData(quoteAcc);
      if (!(baseData && quoteData)) continue;
      const baseAmt = rdU(baseData, 64, 8);
      const quoteAmt = rdU(quoteData, 64, 8);
      const usd = pumpswapPriceSol(baseAmt, quoteAmt, pool.virtualQuoteReserves) * solUsd;
      if (usd > 0) return { mint, usd, source: 'pumpswap', complete: true, solUsd, pumpswapPool: poolAddr, curve: curveAddr };
    } catch { /* try next pool */ }
  }

  const http = await fetchHttpPrice(mint);
  if (http) return { ...http, mint, complete: true, solUsd, curve: curveAddr };
  throw new Error('no live pump.fun / PumpSwap price for ' + mint);
}

async function fetchHttpPrice(mint: string): Promise<{ usd: number; source: string } | null> {
  const sources: Array<[string, string, (j: any) => number]> = [
    ['pumpfun', 'https://frontend-api-v3.pump.fun/coins/' + mint, j => {
      const mc = Number(j?.usd_market_cap || j?.market_cap);
      const supply = Number(j?.total_supply || 1_000_000_000_000_000) / 1e6;
      if (mc > 0 && supply > 0) return mc / supply;
      return Number(j?.price_usd || 0);
    }],
    ['dexscreener', 'https://api.dexscreener.com/tokens/v1/solana/' + mint, j => {
      const pairs = Array.isArray(j) ? j : (j?.pairs || []);
      const p = pairs.filter((x: any) => Number(x?.priceUsd) > 0)
        .sort((a: any, b: any) => ((b.liquidity?.usd) || 0) - ((a.liquidity?.usd) || 0))[0];
      return p ? Number(p.priceUsd) : 0;
    }],
    ['jupiter', 'https://lite-api.jup.ag/price/v3?ids=' + mint, j => Number(j?.[mint]?.usdPrice || 0)],
  ];
  for (const [name, url, pick] of sources) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (!r.ok) continue;
      const usd = pick(await r.json());
      if (usd > 0) return { usd, source: name };
    } catch { /* next */ }
  }
  return null;
}
