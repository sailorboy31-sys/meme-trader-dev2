/* synthetic-short-client.js — browser + Node client for the synthetic-short USDC vault.
 * TEST BUILD: localnet/devnet only. Mainnet is hard-disabled (MAINNET_POOL_ENABLED).
 * Never handles seed phrases. Never logs secret keys.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('@solana/web3.js'));
  else root.SyntheticShortClient = factory(root.solanaWeb3);
})(typeof self !== 'undefined' ? self : this, function (web3) {
  'use strict';
  const { PublicKey, Transaction, TransactionInstruction, SystemProgram } = web3;

  const MAINNET_POOL_ENABLED = false;
  const GENESIS = {
    mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2LsNY',
  };
  const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const BPS = 10000n;
  const PRICE_SCALE = 1000000000000n;
  const USDC_UNIT = 1000000n;

  const IX = {
    initialize_pool: [95, 180, 10, 172, 84, 174, 232, 40],
    update_config: [29, 158, 252, 191, 10, 83, 219, 99],
    set_pause: [63, 32, 154, 2, 56, 103, 79, 45],
    set_keeper: [102, 94, 23, 78, 157, 222, 243, 214],
    register_market: [24, 163, 183, 185, 145, 243, 36, 146],
    set_market_enabled: [206, 60, 159, 159, 62, 242, 4, 82],
    update_price: [61, 34, 117, 155, 75, 34, 123, 208],
    deposit: [242, 35, 198, 137, 82, 225, 242, 182],
    withdraw: [183, 18, 70, 156, 148, 109, 161, 34],
    open_short: [66, 191, 209, 162, 3, 36, 159, 99],
    close_short: [159, 16, 29, 141, 209, 68, 25, 0],
    liquidate_short: [197, 62, 252, 198, 25, 93, 177, 131],
  };
  const ACC = {
    Pool: [241, 154, 109, 4, 17, 177, 109, 188],
    Market: [219, 190, 213, 55, 0, 227, 198, 154],
    LpPosition: [105, 241, 37, 200, 224, 2, 252, 90],
    ShortPosition: [110, 216, 100, 57, 75, 53, 168, 59],
  };

  const Buf = (typeof Buffer !== 'undefined') ? Buffer
    : SystemProgram.transfer({ fromPubkey: PublicKey.default, toPubkey: PublicKey.default, lamports: 0 }).data.constructor;

  const u8 = v => Buf.from([v & 255]);
  const u16le = v => { const b = Buf.alloc(2); b[0] = v & 255; b[1] = (v >> 8) & 255; return b; };
  const u64le = v => { v = BigInt(v); const b = Buf.alloc(8); for (let i = 0; i < 8; i++) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
  const i64le = v => u64le(BigInt.asUintN(64, BigInt(v)));
  const u128le = v => { v = BigInt(v); const b = Buf.alloc(16); for (let i = 0; i < 16; i++) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
  const pk32 = k => Buf.from(new PublicKey(k).toBytes());
  const rdU = (d, o, n) => { let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(d[o + i]); return v; };
  const rdI64 = (d, o) => { const v = rdU(d, o, 8); return v >= (1n << 63n) ? v - (1n << 64n) : v; };
  const rdPk = (d, o) => new PublicKey(d.slice(o, o + 32));
  const sameBytes = (d, arr) => arr.every((x, i) => d[i] === x);
  const cat = (...parts) => Buf.concat(parts.map(p => Buf.from(p)));

  function ceilDiv(a, b) { a = BigInt(a); b = BigInt(b); return a / b + (a % b !== 0n ? 1n : 0n); }
  function notionalFromMargin(margin, leverageBps) { return BigInt(margin) * BigInt(leverageBps) / BPS; }
  function feeAmount(notional, feeBps) { return ceilDiv(BigInt(notional) * BigInt(feeBps), BPS); }
  function payoutCap(notional, capBps) { return BigInt(notional) * BigInt(capBps) / BPS; }
  function oiCap(lpAssets, capBps) { return BigInt(lpAssets) * BigInt(capBps) / BPS; }
  function markPrice(spot, twap) { return BigInt(twap) > 0n ? BigInt(twap) : BigInt(spot); }
  function shortPnl(notional, entry, exit) {
    entry = BigInt(entry); exit = BigInt(exit);
    if (entry <= 0n || exit <= 0n) throw Error('bad price');
    return BigInt(notional) * (entry - exit) / entry;
  }
  function applyPayoutCap(pnl, cap) { pnl = BigInt(pnl); cap = BigInt(cap); return pnl > cap ? cap : pnl; }
  function fundingOwed(notional, bpsPerHour, elapsed) {
    elapsed = BigInt(elapsed); if (elapsed <= 0n) return 0n;
    return ceilDiv(BigInt(notional) * BigInt(bpsPerHour) * elapsed, BPS * 3600n);
  }
  function traderCredit(margin, pnl, closeFee, funding) {
    const eq = BigInt(margin) + BigInt(pnl) - BigInt(closeFee) - BigInt(funding);
    return eq > 0n ? eq : 0n;
  }
  function usdToPrice(usd) {
    const n = Number(usd); if (!(n > 0) || !Number.isFinite(n)) throw Error('bad usd');
    return BigInt(Math.round(n * 1e12));
  }
  function priceToUsd(p) { return Number(BigInt(p)) / 1e12; }
  function usdcFromUi(n) { return BigInt(Math.round(Number(n) * 1e6)); }
  function uiFromUsdc(n) { return Number(BigInt(n)) / 1e6; }

  async function pda(seeds, programId) {
    return PublicKey.findProgramAddressSync(seeds, new PublicKey(programId))[0];
  }
  async function poolPda(programId, authority) {
    return pda([Buf.from('pool'), new PublicKey(authority).toBuffer()], programId);
  }
  async function vaultPda(programId, pool) {
    return pda([Buf.from('vault'), new PublicKey(pool).toBuffer()], programId);
  }
  async function marketPda(programId, pool, mint) {
    return pda([Buf.from('market'), new PublicKey(pool).toBuffer(), new PublicKey(mint).toBuffer()], programId);
  }
  async function lpPda(programId, pool, owner) {
    return pda([Buf.from('lp'), new PublicKey(pool).toBuffer(), new PublicKey(owner).toBuffer()], programId);
  }
  async function shortPda(programId, pool, trader, positionId) {
    return pda([Buf.from('short'), new PublicKey(pool).toBuffer(), new PublicKey(trader).toBuffer(), u64le(positionId)], programId);
  }
  async function ata(owner, mint) {
    return pda([new PublicKey(owner).toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), new PublicKey(mint).toBuffer()], ATA_PROGRAM_ID);
  }

  function ix(programId, keys, data) {
    return new TransactionInstruction({ programId: new PublicKey(programId), keys, data: Buf.from(data) });
  }
  const meta = (pubkey, isSigner, isWritable) => ({ pubkey: new PublicKey(pubkey), isSigner: !!isSigner, isWritable: !!isWritable });

  function createAtaIdempotentIx(payer, owner, mint, ataAddr) {
    return new TransactionInstruction({
      programId: ATA_PROGRAM_ID,
      keys: [meta(payer, 1, 1), meta(ataAddr, 0, 1), meta(owner, 0, 0), meta(mint, 0, 0), meta(SystemProgram.programId, 0, 0), meta(TOKEN_PROGRAM_ID, 0, 0)],
      data: Buf.from([1]),
    });
  }

  function ixInitializePool(programId, authority, usdcMint, pool, vault, keeper) {
    return ix(programId, [
      meta(authority, 1, 1), meta(usdcMint, 0, 0), meta(pool, 0, 1), meta(vault, 0, 1),
      meta(TOKEN_PROGRAM_ID, 0, 0), meta(SystemProgram.programId, 0, 0), meta(web3.SYSVAR_RENT_PUBKEY, 0, 0),
    ], cat(IX.initialize_pool, pk32(keeper)));
  }
  function ixUpdateConfig(programId, authority, pool, cfg) {
    return ix(programId, [meta(authority, 1, 0), meta(pool, 0, 1)], cat(
      IX.update_config,
      u16le(cfg.openFeeBps), u16le(cfg.closeFeeBps), u16le(cfg.fundingBpsPerHour), u16le(cfg.maxLeverageBps),
      u16le(cfg.coinOiCapBps), u16le(cfg.totalOiCapBps), u16le(cfg.payoutCapBps), u16le(cfg.maintenanceBps),
      i64le(cfg.maxStalenessSecs), i64le(cfg.maxHoldSecs),
    ));
  }
  function ixSetPause(programId, authority, pool, paused) {
    return ix(programId, [meta(authority, 1, 0), meta(pool, 0, 1)], cat(IX.set_pause, u8(paused ? 1 : 0)));
  }
  function ixSetKeeper(programId, authority, pool, keeper) {
    return ix(programId, [meta(authority, 1, 0), meta(pool, 0, 1)], cat(IX.set_keeper, pk32(keeper)));
  }
  function ixRegisterMarket(programId, payer, pool, mint, market) {
    return ix(programId, [meta(payer, 1, 1), meta(pool, 0, 0), meta(mint, 0, 0), meta(market, 0, 1), meta(SystemProgram.programId, 0, 0)], IX.register_market);
  }
  function ixUpdatePrice(programId, keeper, pool, market, spot, twap) {
    return ix(programId, [meta(keeper, 1, 0), meta(pool, 0, 0), meta(market, 0, 1)], cat(IX.update_price, u128le(spot), u128le(twap)));
  }
  function ixDeposit(programId, owner, pool, vault, usdcMint, ownerUsdc, lp) {
    return {
      amountData: amount => cat(IX.deposit, u64le(amount)),
      keys: [meta(owner, 1, 1), meta(pool, 0, 1), meta(vault, 0, 1), meta(usdcMint, 0, 0), meta(ownerUsdc, 0, 1), meta(lp, 0, 1), meta(TOKEN_PROGRAM_ID, 0, 0), meta(SystemProgram.programId, 0, 0)],
      build(amount) { return ix(programId, this.keys, this.amountData(amount)); },
    };
  }
  function ixWithdraw(programId, owner, pool, vault, ownerUsdc, lp, shares) {
    return ix(programId, [meta(owner, 1, 0), meta(pool, 0, 1), meta(vault, 0, 1), meta(ownerUsdc, 0, 1), meta(lp, 0, 1), meta(TOKEN_PROGRAM_ID, 0, 0)], cat(IX.withdraw, u64le(shares)));
  }
  function ixOpenShort(programId, trader, pool, market, vault, traderUsdc, position, margin, leverageBps, stop, tp) {
    return ix(programId, [
      meta(trader, 1, 1), meta(pool, 0, 1), meta(market, 0, 1), meta(vault, 0, 1), meta(traderUsdc, 0, 1),
      meta(position, 0, 1), meta(TOKEN_PROGRAM_ID, 0, 0), meta(SystemProgram.programId, 0, 0),
    ], cat(IX.open_short, u64le(margin), u16le(leverageBps), u128le(stop || 0), u128le(tp || 0)));
  }
  function ixCloseShort(programId, trader, pool, market, position, vault, traderUsdc) {
    return ix(programId, [
      meta(trader, 1, 0), meta(pool, 0, 1), meta(market, 0, 1), meta(position, 0, 1), meta(vault, 0, 1), meta(traderUsdc, 0, 1), meta(TOKEN_PROGRAM_ID, 0, 0),
    ], IX.close_short);
  }
  function ixLiquidateShort(programId, liquidator, pool, market, position, vault, traderUsdc) {
    return ix(programId, [
      meta(liquidator, 1, 0), meta(pool, 0, 1), meta(market, 0, 1), meta(position, 0, 1), meta(vault, 0, 1), meta(traderUsdc, 0, 1), meta(TOKEN_PROGRAM_ID, 0, 0),
    ], IX.liquidate_short);
  }

  function decodePool(data) {
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!sameBytes(d, ACC.Pool)) throw Error('not a Pool account');
    let o = 8;
    const authority = rdPk(d, o); o += 32;
    const usdcMint = rdPk(d, o); o += 32;
    const vault = rdPk(d, o); o += 32;
    const keeper = rdPk(d, o); o += 32;
    const bump = d[o++]; const vaultBump = d[o++]; const paused = d[o++] !== 0;
    const openFeeBps = Number(rdU(d, o, 2)); o += 2;
    const closeFeeBps = Number(rdU(d, o, 2)); o += 2;
    const fundingBpsPerHour = Number(rdU(d, o, 2)); o += 2;
    const maxLeverageBps = Number(rdU(d, o, 2)); o += 2;
    const coinOiCapBps = Number(rdU(d, o, 2)); o += 2;
    const totalOiCapBps = Number(rdU(d, o, 2)); o += 2;
    const payoutCapBps = Number(rdU(d, o, 2)); o += 2;
    const maintenanceBps = Number(rdU(d, o, 2)); o += 2;
    const maxStalenessSecs = Number(rdI64(d, o)); o += 8;
    const maxHoldSecs = Number(rdI64(d, o)); o += 8;
    const totalShares = rdU(d, o, 8); o += 8;
    const lpAssets = rdU(d, o, 8); o += 8;
    const lockedMargin = rdU(d, o, 8); o += 8;
    const reserved = rdU(d, o, 8); o += 8;
    const totalOi = rdU(d, o, 8); o += 8;
    const nextPositionId = rdU(d, o, 8);
    return { authority, usdcMint, vault, keeper, bump, vaultBump, paused, openFeeBps, closeFeeBps, fundingBpsPerHour, maxLeverageBps, coinOiCapBps, totalOiCapBps, payoutCapBps, maintenanceBps, maxStalenessSecs, maxHoldSecs, totalShares, lpAssets, lockedMargin, reserved, totalOi, nextPositionId };
  }
  function decodeMarket(data) {
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!sameBytes(d, ACC.Market)) throw Error('not a Market account');
    let o = 8;
    const pool = rdPk(d, o); o += 32;
    const mint = rdPk(d, o); o += 32;
    const bump = d[o++]; const enabled = d[o++] !== 0;
    const spotPrice = rdU(d, o, 16); o += 16;
    const twapPrice = rdU(d, o, 16); o += 16;
    const updatedAt = rdI64(d, o); o += 8;
    const openInterest = rdU(d, o, 8);
    return { pool, mint, bump, enabled, spotPrice, twapPrice, updatedAt, openInterest };
  }
  function decodeLp(data) {
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!sameBytes(d, ACC.LpPosition)) throw Error('not an LpPosition');
    return { pool: rdPk(d, 8), owner: rdPk(d, 40), bump: d[72], shares: rdU(d, 73, 8) };
  }
  function decodeShort(data) {
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!sameBytes(d, ACC.ShortPosition)) throw Error('not a ShortPosition');
    let o = 8;
    const pool = rdPk(d, o); o += 32;
    const trader = rdPk(d, o); o += 32;
    const mint = rdPk(d, o); o += 32;
    const positionId = rdU(d, o, 8); o += 8;
    const bump = d[o++]; const open = d[o++] !== 0;
    const margin = rdU(d, o, 8); o += 8;
    const notional = rdU(d, o, 8); o += 8;
    const reservedPayout = rdU(d, o, 8); o += 8;
    const entryPrice = rdU(d, o, 16); o += 16;
    const openedAt = rdI64(d, o); o += 8;
    const lastFundingAt = rdI64(d, o); o += 8;
    const stopPrice = rdU(d, o, 16); o += 16;
    const takeProfit = rdU(d, o, 16); o += 16;
    const leverageBps = Number(rdU(d, o, 2));
    return { pool, trader, mint, positionId, bump, open, margin, notional, reservedPayout, entryPrice, openedAt, lastFundingAt, stopPrice, takeProfit, leverageBps };
  }
  function decodeTokenAmount(data) {
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    return rdU(d, 64, 8);
  }

  function assertRpcAllowed(network, rpc) {
    if (network === 'mainnet' || /mainnet/i.test(String(rpc || ''))) {
      if (!MAINNET_POOL_ENABLED) throw Error('MAINNET_POOL_ENABLED = false: synthetic-short vault transactions are disabled on mainnet');
    }
  }
  async function verifyNetwork(connection, network) {
    const g = await connection.getGenesisHash();
    if (network === 'mainnet' || g === GENESIS.mainnet) {
      if (!MAINNET_POOL_ENABLED) throw Error('refusing mainnet: MAINNET_POOL_ENABLED = false');
    }
    if (network === 'devnet' && g !== GENESIS.devnet) throw Error('RPC is not Solana devnet');
    return g;
  }

  function phantomSigner(provider, publicKey) {
    return { publicKey, async signTransaction(tx) { return provider.signTransaction(tx); } };
  }
  function keypairSigner(kp) {
    return { publicKey: kp.publicKey, async signTransaction(tx) { tx.partialSign(kp); return tx; } };
  }

  class Session {
    constructor({ connection, programId, pool, signer, network }) {
      this.connection = connection;
      this.programId = new PublicKey(programId);
      this.pool = new PublicKey(pool);
      this.signer = signer;
      this.network = network || 'devnet';
    }
    async send(ixs) {
      assertRpcAllowed(this.network, this.connection.rpcEndpoint);
      await verifyNetwork(this.connection, this.network);
      const tx = new Transaction().add(...ixs);
      tx.feePayer = this.signer.publicKey;
      tx.recentBlockhash = (await this.connection.getLatestBlockhash('confirmed')).blockhash;
      const signed = await this.signer.signTransaction(tx);
      const sig = await this.connection.sendRawTransaction(signed.serialize(), { skipPreflight: false });
      await this.connection.confirmTransaction(sig, 'confirmed');
      return sig;
    }
    async loadPool() {
      const info = await this.connection.getAccountInfo(this.pool);
      if (!info) throw Error('pool account not found');
      return decodePool(info.data);
    }
  }

  return {
    MAINNET_POOL_ENABLED, GENESIS, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, BPS, PRICE_SCALE, USDC_UNIT, IX, ACC,
    ceilDiv, notionalFromMargin, feeAmount, payoutCap, oiCap, markPrice, shortPnl, applyPayoutCap, fundingOwed,
    traderCredit, usdToPrice, priceToUsd, usdcFromUi, uiFromUsdc, poolPda, vaultPda, marketPda, lpPda, shortPda, ata,
    createAtaIdempotentIx, ixInitializePool, ixUpdateConfig, ixSetPause, ixSetKeeper, ixRegisterMarket, ixUpdatePrice,
    ixDeposit, ixWithdraw, ixOpenShort, ixCloseShort, ixLiquidateShort, decodePool, decodeMarket, decodeLp, decodeShort,
    decodeTokenAmount, assertRpcAllowed, verifyNetwork, phantomSigner, keypairSigner, Session,
  };
});
