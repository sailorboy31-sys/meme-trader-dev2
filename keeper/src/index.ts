/**
 * Devnet synthetic-short keeper.
 * Reads live pump.fun / PumpSwap prices (read-only, no mainnet transactions)
 * and posts verified marks to the DEVNET vault. Dry-run never sends a tx.
 *
 * Env (never commit these):
 *   DEVNET_RPC, PROGRAM_ID, POOL, KEEPER_KEYPAIR (path to local json, gitignored)
 *   DRY_RUN=1
 */
import fs from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { createRequire } from 'node:module';
import { readPumpPrice, usdToScaled } from './prices.ts';
import { TwapBook } from './twap.ts';

const require = createRequire(import.meta.url);
const Client = require('../../site/synthetic-short-client.js');

const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

function env(name: string, fallback = ''): string {
  return String(process.env[name] || fallback);
}

function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
  if (!Array.isArray(raw) || raw.length !== 64) throw new Error('KEEPER_KEYPAIR must be a 64-byte json array file');
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

async function assertDevnet(conn: Connection) {
  const g = await conn.getGenesisHash();
  if (g === MAINNET_GENESIS) throw new Error('refusing mainnet RPC');
  if (g !== DEVNET_GENESIS) throw new Error('RPC is not Solana devnet');
}

async function sendOrSim(conn: Connection, tx: Transaction, signers: Keypair[], dry: boolean) {
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  tx.sign(...signers);
  if (dry) {
    const sim = await conn.simulateTransaction(tx);
    if (sim.value.err) throw new Error('dry-run simulate failed: ' + JSON.stringify(sim.value.err));
    return 'dryrun';
  }
  const sig = await conn.sendRawTransaction(tx.serialize());
  await conn.confirmTransaction(sig, 'confirmed');
  return sig;
}

async function loadOpenShorts(conn: Connection, programId: PublicKey, pool: PublicKey) {
  const accs = await conn.getProgramAccounts(programId, {
    filters: [{ memcmp: { offset: 8, bytes: pool.toBase58() } }],
  });
  const out = [];
  for (const a of accs) {
    try {
      const p = Client.decodeShort(a.account.data);
      if (p.open && p.pool.equals(pool)) out.push({ pubkey: a.pubkey, ...p });
    } catch { /* not a short */ }
  }
  return out;
}

async function main() {
  if (Client.MAINNET_POOL_ENABLED) throw new Error('client MAINNET_POOL_ENABLED must stay false');
  const dry = env('DRY_RUN', '0') === '1' || process.argv.includes('--dry-run');
  const rpc = env('DEVNET_RPC', 'https://api.devnet.solana.com');
  if (/mainnet/i.test(rpc)) throw new Error('DEVNET_RPC must not be a mainnet URL');
  const programId = new PublicKey(env('PROGRAM_ID', '26azoz7mdm5JVRFimUtYvHPWRUZkzVg44UFjEa6vukjg'));
  const pool = new PublicKey(env('POOL'));
  const intervalMs = Number(env('INTERVAL_MS', '8000'));
  const conn = new Connection(rpc, 'confirmed');
  await assertDevnet(conn);

  let keeper: Keypair | null = null;
  const kpPath = env('KEEPER_KEYPAIR');
  if (kpPath) keeper = loadKeypair(kpPath);
  if (!dry && !keeper) throw new Error('set KEEPER_KEYPAIR or run with DRY_RUN=1');

  const book = new TwapBook(Number(env('TWAP_WINDOW_MS', '60000')));
  console.log(JSON.stringify({ ok: true, dry, rpc, programId: programId.toBase58(), pool: pool.toBase58(), keeper: keeper?.publicKey.toBase58() || null }));

  const tick = async () => {
    const poolInfo = await conn.getAccountInfo(pool);
    if (!poolInfo) throw new Error('pool not found on devnet');
    const poolState = Client.decodePool(poolInfo.data);
    const shorts = await loadOpenShorts(conn, programId, pool);
    const mints = [...new Set(shorts.map(s => s.mint.toBase58()))];
    const extra = env('WATCH_MINTS').split(',').map(s => s.trim()).filter(Boolean);
    for (const m of extra) if (!mints.includes(m)) mints.push(m);

    for (const mint of mints) {
      const live = await readPumpPrice(mint);
      book.push(mint, live.usd);
      const twap = book.twap(mint) || live.usd;
      const market = await Client.marketPda(programId, pool, mint);
      console.log(JSON.stringify({ mint, spotUsd: live.usd, twapUsd: twap, source: live.source, market: market.toBase58() }));
      if (!keeper) continue;
      const marketInfo = await conn.getAccountInfo(market);
      if (!marketInfo) {
        const tx = new Transaction().add(Client.ixRegisterMarket(programId, keeper.publicKey, pool, mint, market));
        console.log('register_market', await sendOrSim(conn, tx, [keeper], dry));
      }
      const tx = new Transaction().add(Client.ixUpdatePrice(programId, keeper.publicKey, pool, market, usdToScaled(live.usd), usdToScaled(twap)));
      console.log('update_price', await sendOrSim(conn, tx, [keeper], dry));
    }

    if (!keeper) return;
    const now = Math.floor(Date.now() / 1000);
    for (const pos of shorts) {
      const market = await Client.marketPda(programId, pool, pos.mint);
      const mi = await conn.getAccountInfo(market);
      if (!mi) continue;
      const m = Client.decodeMarket(mi.data);
      const mark = Client.markPrice(m.spotPrice, m.twapPrice);
      const pnl = Client.applyPayoutCap(Client.shortPnl(pos.notional, pos.entryPrice, mark), pos.reservedPayout);
      const funding = Client.fundingOwed(pos.notional, poolState.fundingBpsPerHour, Math.max(0, now - Number(pos.lastFundingAt)));
      const closeFee = Client.feeAmount(pos.notional, poolState.closeFeeBps);
      const credit = Client.traderCredit(pos.margin, pnl, closeFee, funding);
      const maint = BigInt(pos.margin) * BigInt(poolState.maintenanceBps) / 10000n;
      const stopHit = pos.stopPrice > 0n && mark >= pos.stopPrice;
      const tpHit = pos.takeProfit > 0n && mark <= pos.takeProfit;
      const expired = poolState.maxHoldSecs > 0 && now - Number(pos.openedAt) >= poolState.maxHoldSecs;
      if (!(stopHit || tpHit || expired || credit <= maint)) continue;
      const traderUsdc = await Client.ata(pos.trader, poolState.usdcMint);
      const tx = new Transaction().add(Client.ixLiquidateShort(programId, keeper.publicKey, pool, market, pos.pubkey, poolState.vault, traderUsdc));
      console.log('liquidate', pos.pubkey.toBase58(), await sendOrSim(conn, tx, [keeper], dry));
    }
  };

  await tick();
  if (env('ONCE', '0') === '1') return;
  setInterval(() => { tick().catch(e => console.error('tick', e.message || e)); }, intervalMs);
}

main().catch(e => { console.error(e); process.exit(1); });
