// Read-only pump.fun / PumpSwap price helper for the Worker. Never sends a transaction.
// Mainnet account reads are public market data only. Pool trading stays on devnet.
import * as S from './solana-lite.js';

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMPSWAP_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
export const WSOL = 'So11111111111111111111111111111111111111112';
const MAINNET_RPCS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];

async function mainnetRpc(method, params) {
  let last;
  for (const url of MAINNET_RPCS) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (!r.ok) { last = Error('HTTP ' + r.status); continue; }
      const j = await r.json();
      if (j.error) { last = Error(j.error.message || 'rpc'); continue; }
      return j.result;
    } catch (e) { last = e; }
  }
  throw last || Error('mainnet rpc failed');
}

async function getAccount(addr) {
  const r = await mainnetRpc('getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }]);
  return r && r.value ? r.value : null;
}

function dataOf(acc) { return acc ? S.unb64(acc.data[0]) : null; }

export function decodeBondingCurve(d) {
  if (!d || d.length < 49) throw Error('bonding curve too small');
  return {
    virtualTokenReserves: S.rdU(d, 8, 8),
    virtualSolReserves: S.rdU(d, 16, 8),
    complete: d[48] !== 0,
  };
}

export function bondingCurvePriceSol(c) {
  if (c.virtualTokenReserves === 0n) throw Error('empty curve');
  return Number(c.virtualSolReserves) / Number(c.virtualTokenReserves) / 1000;
}

export async function fetchSolUsd() {
  try {
    const r = await fetch('https://lite-api.jup.ag/price/v3?ids=' + WSOL, { headers: { accept: 'application/json' } });
    if (r.ok) {
      const v = Number(((await r.json())[WSOL] || {}).usdPrice);
      if (v > 0) return v;
    }
  } catch (e) { /* fallback */ }
  const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
  const v = Number(((await r.json()).solana || {}).usd);
  if (!(v > 0)) throw Error('no SOL/USD');
  return v;
}

async function httpPrice(mint) {
  const tries = [
    ['dexscreener', 'https://api.dexscreener.com/tokens/v1/solana/' + mint, j => {
      const pairs = (Array.isArray(j) ? j : (j && j.pairs) || []).filter(x => Number(x && x.priceUsd) > 0)
        .sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
      return pairs[0] ? Number(pairs[0].priceUsd) : 0;
    }],
    ['jupiter', 'https://lite-api.jup.ag/price/v3?ids=' + mint, j => Number((j[mint] || {}).usdPrice || 0)],
    ['pumpfun', 'https://frontend-api-v3.pump.fun/coins/' + mint, j => {
      const mc = Number(j && (j.usd_market_cap || j.market_cap));
      return mc > 0 ? mc / 1e9 : Number(j && j.price_usd || 0);
    }],
  ];
  for (const [source, url, pick] of tries) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (!r.ok) continue;
      const usd = pick(await r.json());
      if (usd > 0) return { usd, source };
    } catch (e) { /* next */ }
  }
  return null;
}

export async function readSyntheticPrice(mint) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(mint || ''))) throw Object.assign(Error('mint='), { status: 400 });
  const solUsd = await fetchSolUsd().catch(() => null);
  const curveAddr = S.b58encode(await S.findPda([new TextEncoder().encode('bonding-curve'), S.pk(mint)], PUMP_PROGRAM));
  try {
    const acc = await getAccount(curveAddr);
    if (acc && acc.owner === PUMP_PROGRAM && solUsd) {
      const curve = decodeBondingCurve(dataOf(acc));
      if (!curve.complete) {
        const usd = bondingCurvePriceSol(curve) * solUsd;
        if (usd > 0) return { mint, usd, source: 'pump-bonding-curve', complete: false, solUsd, curve: curveAddr, readOnly: true, mainnetTx: false };
      }
    }
  } catch (e) { /* fall through */ }

  const poolCandidates = [];
  try {
    if (solUsd) {
      const creator = S.b58encode(await S.findPda([new TextEncoder().encode('pool-authority'), S.pk(mint)], PUMP_PROGRAM));
      const index = Uint8Array.of(0, 0);
      poolCandidates.push(S.b58encode(await S.findPda([new TextEncoder().encode('pool'), index, S.pk(creator), S.pk(mint), S.pk(WSOL)], PUMPSWAP_PROGRAM)));
    }
  } catch (e) { /* canonical PDA may not match every migrated pool */ }
  try {
    const ds = await fetch('https://api.dexscreener.com/tokens/v1/solana/' + mint, { headers: { accept: 'application/json' } });
    if (ds.ok) {
      const pairs = await ds.json();
      for (const p of (Array.isArray(pairs) ? pairs : [])) if (p && p.dexId === 'pumpswap' && p.pairAddress) poolCandidates.push(p.pairAddress);
    }
  } catch (e) { /* optional discovery */ }
  if (solUsd) {
    for (const poolAddr of [...new Set(poolCandidates)]) {
      try {
        const poolAcc = await getAccount(poolAddr);
        if (!(poolAcc && poolAcc.owner === PUMPSWAP_PROGRAM)) continue;
        const d = dataOf(poolAcc);
        let o = 8 + 1 + 2 + 32 * 4; // bump, index, creator, base, quote, lp mint, then vaults
        const baseAta = S.b58encode(d.slice(o, o + 32)); o += 32;
        const quoteAta = S.b58encode(d.slice(o, o + 32));
        const [b, q] = await Promise.all([getAccount(baseAta), getAccount(quoteAta)]);
        if (b && q) {
          const baseAmt = S.rdU(dataOf(b), 64, 8);
          const quoteAmt = S.rdU(dataOf(q), 64, 8);
          if (baseAmt > 0n && quoteAmt > 0n) {
            const usd = (Number(quoteAmt) / 1e9) / (Number(baseAmt) / 1e6) * solUsd;
            if (usd > 0) return { mint, usd, source: 'pumpswap', complete: true, solUsd, pumpswapPool: poolAddr, curve: curveAddr, readOnly: true, mainnetTx: false };
          }
        }
      } catch (e) { /* next pool */ }
    }
  }

  const http = await httpPrice(mint);
  if (http) return { mint, usd: http.usd, source: http.source, complete: true, solUsd, curve: curveAddr, readOnly: true, mainnetTx: false };
  throw Object.assign(Error('no live pump.fun / PumpSwap price'), { status: 502 });
}
