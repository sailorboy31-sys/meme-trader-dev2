/**
 * Localnet integration tests for the synthetic-short vault.
 * Starts nothing itself: expects PROGRAM_SO and a local validator, or skips.
 * Never uses mainnet. Never writes secrets into the repo.
 */
import { createRequire } from 'module';
import fs from 'fs';
import { spawnSync } from 'child_process';

const require = createRequire(import.meta.url);
const web3 = require(process.env.WEB3_PATH || '@solana/web3.js');
const spl = require(process.env.SPL_PATH || '@solana/spl-token');
const C = require('../../../site/synthetic-short-client.js');

const RPC = process.env.LOCAL_RPC || 'http://127.0.0.1:18899';
if (/mainnet/i.test(RPC)) throw new Error('refusing mainnet');
if (C.MAINNET_POOL_ENABLED) throw new Error('MAINNET_POOL_ENABLED must be false');

const conn = new web3.Connection(RPC, 'confirmed');
const USD = 1_000_000n;

function loadKp(path) {
  return web3.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path, 'utf8'))));
}

async function airdrop(pk, sol = 5) {
  const sig = await conn.requestAirdrop(pk, sol * web3.LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, 'confirmed');
}

async function send(payer, ixs, extra = []) {
  const tx = new web3.Transaction().add(...ixs);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  tx.sign(payer, ...extra);
  const sig = await conn.sendRawTransaction(tx.serialize());
  await conn.confirmTransaction(sig, 'confirmed');
  return sig;
}

async function tokenBal(ata) {
  const info = await conn.getAccountInfo(ata);
  return info ? C.decodeTokenAmount(info.data) : 0n;
}

async function main() {
  try { await conn.getGenesisHash(); } catch (e) {
    console.log('skip localnet: validator not reachable at', RPC);
    return;
  }
  const so = process.env.PROGRAM_SO || 'target/deploy/synthetic_short_vault.so';
  const progKpPath = process.env.PROGRAM_KEYPAIR || '/tmp/ssv-keys/program.json';
  if (!fs.existsSync(so) || !fs.existsSync(progKpPath)) {
    console.log('skip localnet: missing program binary or keypair');
    return;
  }

  const program = loadKp(progKpPath);
  const programId = program.publicKey;
  const deployed = await conn.getAccountInfo(programId);
  if (!deployed) {
    const payerPath = process.env.PAYER_KEYPAIR;
    if (!payerPath) throw new Error('set PAYER_KEYPAIR to deploy on localnet');
    const r = spawnSync('solana', ['program', 'deploy', '--url', RPC, '--keypair', payerPath, '--program-id', progKpPath, so], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('deploy failed: ' + (r.stderr || r.stdout));
  }

  const authority = web3.Keypair.generate();
  const keeper = web3.Keypair.generate();
  const trader = web3.Keypair.generate();
  await airdrop(authority.publicKey, 10);
  await airdrop(keeper.publicKey, 5);
  await airdrop(trader.publicKey, 5);

  const mint = await spl.createMint(conn, authority, authority.publicKey, null, 6);
  const authAta = await spl.getOrCreateAssociatedTokenAccount(conn, authority, mint, authority.publicKey);
  const traderAta = await spl.getOrCreateAssociatedTokenAccount(conn, trader, mint, trader.publicKey);
  await spl.mintTo(conn, authority, mint, authAta.address, authority, 200_000_000);
  await spl.mintTo(conn, authority, mint, traderAta.address, authority, 50_000_000);

  const pool = await C.poolPda(programId, authority.publicKey);
  const vault = await C.vaultPda(programId, pool);
  await send(authority, [C.ixInitializePool(programId, authority.publicKey, mint, pool, vault, keeper.publicKey)]);

  const meme = web3.Keypair.generate().publicKey;
  const market = await C.marketPda(programId, pool, meme);
  await send(keeper, [C.ixRegisterMarket(programId, keeper.publicKey, pool, meme, market)]);
  const px = C.usdToPrice(1);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, px, px)]);

  // $100 pool deposit
  const lp = await C.lpPda(programId, pool, authority.publicKey);
  await send(authority, [C.ixDeposit(programId, authority.publicKey, pool, vault, mint, authAta.address, lp).build(100n * USD)]);
  let poolState = C.decodePool((await conn.getAccountInfo(pool)).data);
  if (poolState.lpAssets !== 100n * USD) throw new Error('deposit failed');

  // stale price rejection: do not refresh, but we just posted; instead post then use a second market with no price
  const coldMint = web3.Keypair.generate().publicKey;
  const coldMarket = await C.marketPda(programId, pool, coldMint);
  await send(keeper, [C.ixRegisterMarket(programId, keeper.publicKey, pool, coldMint, coldMarket)]);
  let staleRejected = false;
  try {
    const pos = await C.shortPda(programId, pool, trader.publicKey, poolState.nextPositionId);
    await send(trader, [C.ixOpenShort(programId, trader.publicKey, pool, coldMarket, vault, traderAta.address, pos, 10n * USD, 20000, 0, 0)]);
  } catch (e) { staleRejected = true; }
  if (!staleRejected) throw new Error('stale/unpriced market should reject open_short');

  // OI cap: $20 margin @ 2x = $40 notional > 20% of $100
  poolState = C.decodePool((await conn.getAccountInfo(pool)).data);
  let oiRejected = false;
  try {
    const pos = await C.shortPda(programId, pool, trader.publicKey, poolState.nextPositionId);
    await send(trader, [C.ixOpenShort(programId, trader.publicKey, pool, market, vault, traderAta.address, pos, 20n * USD, 20000, 0, 0)]);
  } catch (e) { oiRejected = true; }
  if (!oiRejected) throw new Error('OI cap should reject $40 notional');

  // $10 short at 2x
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, px, px)]);
  poolState = C.decodePool((await conn.getAccountInfo(pool)).data);
  const pos1 = await C.shortPda(programId, pool, trader.publicKey, poolState.nextPositionId);
  const traderBefore = await tokenBal(traderAta.address);
  await send(trader, [C.ixOpenShort(programId, trader.publicKey, pool, market, vault, traderAta.address, pos1, 10n * USD, 20000, 0, 0)]);
  const opened = C.decodeShort((await conn.getAccountInfo(pos1)).data);
  if (!opened.open || opened.notional !== 20n * USD) throw new Error('open_short failed');

  // withdrawal reserve guard
  const lpState = C.decodeLp((await conn.getAccountInfo(lp)).data);
  let withdrawBlocked = false;
  try {
    await send(authority, [C.ixWithdraw(programId, authority.publicKey, pool, vault, authAta.address, lp, lpState.shares)]);
  } catch (e) { withdrawBlocked = true; }
  if (!withdrawBlocked) throw new Error('withdraw should be blocked by reserved payout');

  // winning short: price drops 25%
  const winPx = C.usdToPrice(0.75);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, winPx, winPx)]);
  const beforeClose = await tokenBal(traderAta.address);
  await send(trader, [C.ixCloseShort(programId, trader.publicKey, pool, market, pos1, vault, traderAta.address)]);
  const afterClose = await tokenBal(traderAta.address);
  if (afterClose <= beforeClose) throw new Error('winning short should pay the trader');
  if (afterClose <= traderBefore) throw new Error('trader should finish above pre-open balance after a win');

  // losing short + liquidation: reopen, pump 60%
  // A winning short shrinks LP assets, so top the pool back up before the next $20 notional.
  await send(authority, [C.ixDeposit(programId, authority.publicKey, pool, vault, mint, authAta.address, lp).build(20n * USD)]);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, px, px)]);
  poolState = C.decodePool((await conn.getAccountInfo(pool)).data);
  const pos2 = await C.shortPda(programId, pool, trader.publicKey, poolState.nextPositionId);
  await send(trader, [C.ixOpenShort(programId, trader.publicKey, pool, market, vault, traderAta.address, pos2, 10n * USD, 20000, 0, 0)]);
  const pump = C.usdToPrice(1.6);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, pump, pump)]);
  const loserBefore = await tokenBal(traderAta.address);
  await send(keeper, [C.ixLiquidateShort(programId, keeper.publicKey, pool, market, pos2, vault, traderAta.address)]);
  const loserAfter = await tokenBal(traderAta.address);
  if (loserAfter !== loserBefore) throw new Error('liquidated loser should receive 0');
  const closed = C.decodeShort((await conn.getAccountInfo(pos2)).data);
  if (closed.open) throw new Error('position should be closed');

  // wash trade: same wallet is LP and trader
  const wash = web3.Keypair.generate();
  await airdrop(wash.publicKey, 5);
  const washAta = await spl.getOrCreateAssociatedTokenAccount(conn, wash, mint, wash.publicKey);
  await spl.mintTo(conn, authority, mint, washAta.address, authority, 200_000_000);
  const start = await tokenBal(washAta.address);
  const washLp = await C.lpPda(programId, pool, wash.publicKey);
  await send(wash, [C.ixDeposit(programId, wash.publicKey, pool, vault, mint, washAta.address, washLp).build(100n * USD)]);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, px, px)]);
  poolState = C.decodePool((await conn.getAccountInfo(pool)).data);
  const pos3 = await C.shortPda(programId, pool, wash.publicKey, poolState.nextPositionId);
  await send(wash, [C.ixOpenShort(programId, wash.publicKey, pool, market, vault, washAta.address, pos3, 10n * USD, 20000, 0, 0)]);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool, market, px, px)]);
  await send(wash, [C.ixCloseShort(programId, wash.publicKey, pool, market, pos3, vault, washAta.address)]);
  const washLpState = C.decodeLp((await conn.getAccountInfo(washLp)).data);
  await send(wash, [C.ixWithdraw(programId, wash.publicKey, pool, vault, washAta.address, washLp, washLpState.shares)]);
  const end = await tokenBal(washAta.address);
  // Other LP (authority) still owns most of the original $100 pool, so wash user does not get 100% of fees.
  // Net wallet change equals LP share of fees minus fees paid, which is ~0 only if they own the whole pool.
  // Run a dedicated isolated pool for the strict wash-trade equality.
  console.log('wash mixed-pool start/end', start.toString(), end.toString());

  const auth2 = web3.Keypair.generate();
  await airdrop(auth2.publicKey, 8);
  const mint2 = await spl.createMint(conn, auth2, auth2.publicKey, null, 6);
  const ata2 = await spl.getOrCreateAssociatedTokenAccount(conn, auth2, mint2, auth2.publicKey);
  await spl.mintTo(conn, auth2, mint2, ata2.address, auth2, 200_000_000);
  const pool2 = await C.poolPda(programId, auth2.publicKey);
  const vault2 = await C.vaultPda(programId, pool2);
  await send(auth2, [C.ixInitializePool(programId, auth2.publicKey, mint2, pool2, vault2, keeper.publicKey)]);
  const market2 = await C.marketPda(programId, pool2, meme);
  await send(keeper, [C.ixRegisterMarket(programId, keeper.publicKey, pool2, meme, market2)]);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool2, market2, px, px)]);
  const lp2 = await C.lpPda(programId, pool2, auth2.publicKey);
  const washStart = await tokenBal(ata2.address);
  await send(auth2, [C.ixDeposit(programId, auth2.publicKey, pool2, vault2, mint2, ata2.address, lp2).build(100n * USD)]);
  poolState = C.decodePool((await conn.getAccountInfo(pool2)).data);
  const pos4 = await C.shortPda(programId, pool2, auth2.publicKey, poolState.nextPositionId);
  await send(auth2, [C.ixOpenShort(programId, auth2.publicKey, pool2, market2, vault2, ata2.address, pos4, 10n * USD, 20000, 0, 0)]);
  await send(keeper, [C.ixUpdatePrice(programId, keeper.publicKey, pool2, market2, px, px)]);
  await send(auth2, [C.ixCloseShort(programId, auth2.publicKey, pool2, market2, pos4, vault2, ata2.address)]);
  const lp2s = C.decodeLp((await conn.getAccountInfo(lp2)).data);
  await send(auth2, [C.ixWithdraw(programId, auth2.publicKey, pool2, vault2, ata2.address, lp2, lp2s.shares)]);
  const washEnd = await tokenBal(ata2.address);
  if (washEnd !== washStart) throw new Error('wash trade net changed: ' + washStart + ' -> ' + washEnd);

  console.log('localnet synthetic-short tests ok');
}

main().catch(e => { console.error(e); process.exit(1); });
