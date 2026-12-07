/* pool-client.js (v2) — browser + Node client for the solana-lending-pool v2 Anchor program
 * (separate price-authority key, Pyth pull-oracle mode, u128 prices).
 * Hand-encoded instructions (Anchor discriminators from target/idl/solana_lending_pool.json),
 * manual account decoders, BigInt math that mirrors the Rust program, and a pluggable swap layer.
 * TEST BUILD: pool features run on localnet/devnet only. Mainnet is hard-disabled (MAINNET_POOL_ENABLED).
 * Never handles seed phrases. Never logs secret keys.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('@solana/web3.js'));
  else root.PoolClient = factory(root.solanaWeb3);
})(typeof self !== 'undefined' ? self : this, function (web3) {
  'use strict';
  const { PublicKey, Transaction, TransactionInstruction, SystemProgram, VersionedTransaction } = web3;

  // ---- HARD SAFETY FLAG ---------------------------------------------------------------
  // Pool transactions on mainnet are disabled on purpose. Turning this on requires a deliberate
  // code change AND the "Before mainnet" checklist in README.md (audit, real oracle, open findings).
  const MAINNET_POOL_ENABLED = false;
  // --------------------------------------------------------------------------------------

  const GENESIS = {
    mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
    devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2LsNY',
  };
  const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
  const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const CLOCK_SYSVAR = new PublicKey('SysvarC1ock11111111111111111111111111111111');
  const RENT_SYSVAR = new PublicKey('SysvarRent111111111111111111111111111111111');
  const U64_MAX = (1n << 64n) - 1n;
  const BPS = 10000n, SCALE = 1000000000n, YEAR = 31536000n, MAX_PRICE = 10n ** 33n;
  const PYTH_RECEIVER_ID = new PublicKey('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
  const ORACLE_MANUAL = 0, ORACLE_PYTH = 1;

  // Anchor discriminators (sha256("global:<name>")[0..8]); test/e2e.cjs checks them against the IDL.
  const IX = {
    accept_admin: [112, 42, 45, 90, 116, 181, 13, 170],
    accrue_interest: [47, 40, 115, 198, 91, 12, 222, 49],
    borrow: [228, 253, 131, 202, 207, 116, 89, 18],
    deposit_collateral: [156, 131, 142, 116, 146, 247, 162, 120],
    fund_liquidity: [92, 113, 223, 209, 191, 118, 31, 8],
    initialize_pool: [95, 180, 10, 172, 84, 174, 232, 40],
    liquidate: [223, 179, 226, 125, 48, 46, 39, 74],
    propose_admin: [121, 214, 199, 212, 87, 39, 117, 234],
    repay: [234, 103, 67, 82, 208, 234, 219, 166],
    set_borrow_caps: [92, 194, 139, 113, 223, 185, 162, 243],
    set_oracle: [186, 128, 81, 104, 74, 79, 18, 224],
    set_price_authority: [51, 241, 68, 137, 206, 207, 244, 107],
    update_config: [29, 158, 252, 191, 10, 83, 219, 99],
    update_price: [61, 34, 117, 155, 75, 34, 123, 208],
    withdraw_collateral: [115, 135, 168, 106, 139, 214, 138, 150],
    withdraw_liquidity: [149, 158, 33, 185, 47, 243, 253, 31],
    withdraw_reserves: [93, 101, 132, 31, 64, 18, 132, 209],
    write_off_bad_debt: [166, 5, 239, 3, 173, 87, 155, 155],
    // v2.1
    cancel_withdrawal: [183, 104, 181, 250, 28, 128, 210, 70],
    migrate_pool: [55, 170, 171, 123, 210, 69, 39, 172],
    refresh_price: [253, 61, 142, 248, 9, 32, 158, 32],
    request_withdrawal: [251, 85, 121, 205, 56, 201, 12, 177],
    set_guardian: [147, 243, 50, 121, 154, 164, 50, 30],
    set_pause: [63, 32, 154, 2, 56, 103, 79, 45],
    set_stable_oracle: [8, 94, 135, 15, 36, 157, 235, 86],
    set_withdraw_delay: [184, 89, 21, 192, 34, 24, 3, 142],
    // v2.1.2
    apply_guardian: [21, 53, 96, 47, 52, 160, 87, 189],
    cancel_admin_change: [231, 68, 100, 173, 150, 100, 93, 57],
    cancel_guardian_change: [51, 140, 17, 235, 175, 95, 15, 108],
    set_liquidation_conf_cap: [70, 73, 50, 255, 90, 188, 125, 138],
    // v2.1.3
    propose_price_authority: [239, 69, 70, 144, 166, 229, 115, 0],
    propose_oracle: [95, 188, 180, 73, 7, 248, 232, 78],
    propose_liquidation_conf_cap: [58, 254, 45, 116, 43, 166, 171, 169],
    propose_stable_oracle: [178, 50, 208, 161, 129, 26, 153, 177],
    propose_price_ages: [77, 13, 137, 231, 234, 115, 87, 19],
    apply_price_change: [160, 215, 207, 47, 216, 86, 183, 69],
    cancel_price_change: [250, 41, 50, 135, 74, 220, 152, 101],
  };
  const ACC = {
    Pool: [241, 154, 109, 4, 17, 177, 109, 188],
    Position: [170, 188, 143, 228, 122, 64, 247, 208],
    PriceAccount: [85, 228, 226, 113, 218, 91, 116, 92],
    PendingPriceChanges: [26, 67, 68, 77, 53, 37, 238, 84], // v2.1.3
  };
  const ERRORS = {
    6000: ["MathOverflow", "Checked arithmetic overflow or invalid division"],
    6001: ["ZeroAmount", "Amount must be positive"],
    6002: ["InvalidConfig", "Invalid risk or interest configuration"],
    6003: ["InvalidPrice", "Price out of supported range"],
    6004: ["SameMint", "Collateral and borrow mints must differ"],
    6005: ["Unauthorized", "Signer is not authorized"],
    6006: ["InvalidPosition", "Position belongs to another pool"],
    6007: ["InsufficientLiquidity", "Not enough tokens in borrow vault"],
    6008: ["InsufficientBalance", "Not enough position balance"],
    6009: ["BorrowLimit", "Operation exceeds collateral borrowing limit"],
    6010: ["StalePrice", "Oracle price stale or timestamp in future"],
    6011: ["ClockRegression", "Clock moved backwards"],
    6012: ["NoDebt", "Position has no debt"],
    6013: ["AmountTooSmall", "Amount too small after rounding"],
    6014: ["HealthyPosition", "Position is not liquidatable"],
    6015: ["Slippage", "Collateral output below minimum"],
    6016: ["InsufficientCollateral", "Requested liquidation exceeds collateral; use a smaller repayment"],
    6017: ["InsufficientReserves", "Not enough free protocol reserves"],
    6018: ["HasCollateral", "Position still has collateral; liquidate it instead"],
    6019: ["PriceAuthorityIsAdmin", "Price authority must be a different key from the admin"],
    6020: ["PriceSameSlot", "Liquidation needs a price posted in an earlier slot"],
    6021: ["PriceMoveTooLarge", "Price move exceeds the per-slot cap"],
    6022: ["WrongOracleMode", "Instruction not available in this oracle mode"],
    6023: ["MissingPriceUpdate", "Pyth mode: PriceUpdateV2 account missing (first remaining account)"],
    6024: ["PythWrongOwner", "Price update account is not owned by the Pyth receiver program"],
    6025: ["PythNotFullyVerified", "Pyth price update is not fully Wormhole-verified"],
    6026: ["PythWrongFeed", "Pyth price update is for a different feed"],
    6027: ["PythConfidenceTooWide", "Pyth confidence interval too wide"],
    6028: ["OracleLocked", "Oracle feed is locked once the pool uses Pyth"],
    6029: ["ConfigLocked", "Liquidation threshold/bonus are fixed and LTV can only be lowered"],
    6030: ["BorrowCapExceeded", "Borrow cap exceeded"],
    6031: ["MintHasFreezeAuthority", "Mint has a freeze authority; not allowed for this side of the pool"],
    6032: ["MintHasMintAuthority", "Collateral mint still has a mint authority"],
    6033: ["PythPriceOlderThanLast", "Pyth price is older than one this pool already used"],
    6034: ["PoolPaused", "New borrows are paused on this pool"],
    6035: ["WithdrawalLocked", "Admin withdrawal is timelocked: request it first and wait for the delay"],
    6036: ["MissingStablePriceUpdate", "Stablecoin price update missing (second remaining account)"],
    6037: ["StablecoinDepegged", "Collateral stablecoin is off its peg beyond the pool limit; new borrows are stopped"],
    6038: ["PriceAlreadyPostedThisSlot", "The price already changed in this slot; post the next change in a later slot"],
    6039: ["KeyRoleConflict", "This key is already the pool's guardian or price authority; use separate keys"],
    // v2.1.2
    6040: ["AdminChangeLocked", "Admin change is timelocked: wait for the delay after propose_admin"],
    6041: ["GuardianChangeLocked", "Guardian change is timelocked: wait for the delay after set_guardian"],
    6042: ["NoPendingChange", "No pending change to apply or cancel"],
    6043: ["StablePriceOlderThanLast", "Stablecoin price is older than one this pool already used"],
    6044: ["PriceChangeLocked", "Price-setting change is timelocked: wait for the delay after propose_*"],
    6045: ["PriceChangeNeedsProposal", "A withdrawal delay is set: propose this price-setting change and apply it after the delay"],
    // v2.1.4
    6046: ["OverrideNotCancellable", "This is an admin override after a guardian veto: only the admin can cancel it"],
  };
  // v2.1.2: default liquidation confidence cap (bps) when the pool's liq_max_conf_bps is 0.
  const DEFAULT_LIQ_MAX_CONF_BPS = 500;
  // v2.1 pool flags / sizes
  const PAUSE_BORROW = 1, WITHDRAW_LIQUIDITY = 1, WITHDRAW_RESERVES = 2, POOL_LEN_V20 = 356, POOL_LEN_V21 = 514;
  // Hard cap on the swap slippage a caller may allow (the desk tx is also checked against minOut / maxIn).
  const MAX_SLIPPAGE_BPS = 300;
  const HINTS = {
    StalePrice: 'The price is older than the pool allows (5 s for borrow/withdraw). Manual-oracle pool: the price keeper is probably stopped. Pyth pool: fetch a fresh Pyth update and retry.',
    PriceSameSlot: 'Liquidation needs a price posted in an earlier slot. Wait half a second and retry.',
    PriceMoveTooLarge: 'The new price moves more than the pool allows per slot; the keeper steps toward it.',
    PriceAlreadyPostedThisSlot: 'The pool price already changed in this slot (one change per slot). The keeper retries in the next slot.',
    KeyRoleConflict: 'The guardian and the price key must be different keys.',
    AdminChangeLocked: 'Admin changes wait the same delay as admin withdrawals. Try again after the unlock time.',
    GuardianChangeLocked: 'Guardian changes wait the same delay as admin withdrawals. Apply it after the unlock time.',
    StablePriceOlderThanLast: 'Someone already used a newer stablecoin price. Fetch the latest update and retry.',
    PriceChangeLocked: 'Price-setting changes wait the same delay as admin withdrawals. Apply it after the unlock time.',
    PriceChangeNeedsProposal: 'This pool has a withdrawal delay: propose the price-setting change (propose_*) and apply it after the delay.',
    OverrideNotCancellable: 'The guardian already vetoed this change once; the admin re-proposed it as an override (2x the delay). Only the admin can cancel it now.',
    MissingPriceUpdate: 'This pool uses the Pyth oracle: the transaction must include a Pyth price update.',
    PythConfidenceTooWide: 'Pyth reports a very uncertain price right now (wide confidence). Try again shortly.',
    PythPriceOlderThanLast: 'Someone already used a newer Pyth price. Fetch the latest update and retry.',
    PythNotFullyVerified: 'The Pyth update must be fully Wormhole-verified.',
    BorrowCapExceeded: 'The pool\'s borrow cap is reached (small caps for the first live test). Borrow less.',
    BorrowLimit: 'This would go over the pool\'s 65% borrow limit (LTV). Borrow less or add collateral.',
    InsufficientLiquidity: 'The pool does not have that many tokens to lend right now.',
    HealthyPosition: 'This position is still healthy, so it cannot be liquidated.',
    NoDebt: 'There is no debt on this position.',
    InsufficientBalance: 'Not enough collateral in the position for that withdrawal.',
    PoolPaused: 'The pool operator paused new borrows. Closing, repaying and adding collateral still work.',
    StablecoinDepegged: 'The collateral stablecoin is off its $1 peg, so new borrows are stopped until it recovers. Closing still works.',
    MissingStablePriceUpdate: 'This pool also checks the collateral stablecoin price: the transaction must include that Pyth update too.',
  };

  // ---- bytes ---------------------------------------------------------------------------
  // In the browser IIFE, Buffer is not global; borrow web3's own Buffer class.
  const Buf = (typeof Buffer !== 'undefined') ? Buffer
    : SystemProgram.transfer({ fromPubkey: PublicKey.default, toPubkey: PublicKey.default, lamports: 0 }).data.constructor;
  const u64le = v => { v = BigInt(v); if (v < 0n || v > U64_MAX) throw Error('u64 out of range'); const b = Buf.alloc(8); for (let i = 0; i < 8; i++) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
  const u16le = v => { const b = Buf.alloc(2); b[0] = v & 255; b[1] = (v >> 8) & 255; return b; };
  const u32le = v => { const b = Buf.alloc(4); for (let i = 0; i < 4; i++) b[i] = (v >>> (8 * i)) & 255; return b; };
  const u128le = v => { v = BigInt(v); if (v < 0n || v >= (1n << 128n)) throw Error('u128 out of range'); const b = Buf.alloc(16); for (let i = 0; i < 16; i++) { b[i] = Number(v & 255n); v >>= 8n; } return b; };
  const pk32 = k => Buf.from(new PublicKey(k).toBytes());
  const rdU = (d, o, n) => { let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(d[o + i]); return v; };
  const rdI64 = (d, o) => { const v = rdU(d, o, 8); return v >= (1n << 63n) ? v - (1n << 64n) : v; };
  const rdPk = (d, o) => new PublicKey(d.slice(o, o + 32));
  const sameBytes = (d, arr) => arr.every((x, i) => d[i] === x);

  // ---- base58 (the original app loaded bs58@5 index.js, a CommonJS file that cannot run in a browser) ----
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58encode(bytes) {
    let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
    let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
    for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
    return s;
  }
  function b58decode(str) {
    let n = 0n; for (const c of str) { const i = B58.indexOf(c); if (i < 0) throw Error('bad base58'); n = n * 58n + BigInt(i); }
    const out = []; while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
    for (const c of str) { if (c === '1') out.unshift(0); else break; }
    return Uint8Array.from(out);
  }

  // ---- math (mirrors programs/solana-lending-pool/src/lib.rs) ------------------------------
  const ceilDiv = (a, b) => a / b + (a % b !== 0n ? 1n : 0n);
  const debtOf = (shares, index) => ceilDiv(BigInt(shares) * BigInt(index), SCALE);
  // Pool.accrue(now) without side effects.
  function projectPool(pool, now) {
    const p = { ...pool };
    const elapsed = BigInt(now) - p.lastAccrual;
    if (elapsed <= 0n) return p;
    if (p.totalDebtShares > 0n) {
      const debt = debtOf(p.totalDebtShares, p.borrowIndex);
      const util = debt * BPS / (p.availableLiquidity + debt);
      const rate = BigInt(p.config.baseRateBps) + BigInt(p.config.slopeRateBps) * util / BPS;
      const num = p.borrowIndex * rate * elapsed + p.interestRemainder;
      const before = debt;
      p.interestRemainder = num % (BPS * YEAR);
      p.borrowIndex = p.borrowIndex + num / (BPS * YEAR);
      const after = debtOf(p.totalDebtShares, p.borrowIndex);
      p.totalReserves += (after > before ? after - before : 0n) * BigInt(p.config.reserveFactorBps) / BPS;
    } else p.interestRemainder = 0n;
    p.lastAccrual = BigInt(now);
    return p;
  }
  function aprBps(pool) {
    const debt = debtOf(pool.totalDebtShares, pool.borrowIndex);
    const util = (pool.availableLiquidity + debt) === 0n ? 0n : debt * BPS / (pool.availableLiquidity + debt);
    return { util, apr: BigInt(pool.config.baseRateBps) + BigInt(pool.config.slopeRateBps) * util / BPS };
  }
  // Collateral value in borrow-token base units (floor, like healthy()).
  const collValue = (coll, price) => BigInt(coll) * BigInt(price) / SCALE;
  const isHealthy = (coll, debt, price, thrBps) => BigInt(debt) * BPS <= collValue(coll, price) * BigInt(thrBps);
  // Largest borrow that passes `healthy(..., ltv)` given the double ceil rounding (+2 units margin).
  function maxBorrow({ collateral, debt, price, ltvBps, available }) {
    const lim = collValue(collateral, price) * BigInt(ltvBps) / BPS;
    let b = lim - BigInt(debt) - 2n;
    if (available !== undefined && b > BigInt(available)) b = BigInt(available);
    return b > 0n ? b : 0n;
  }
  // Human prices. Pool price = borrow base units per collateral base unit * 1e9.
  function usdPerBorrowToken(price, dColl, dBorrow) { return Number(SCALE) / Number(price) * Math.pow(10, dBorrow - dColl); }
  function priceFromUsd(usd, dColl, dBorrow) { return BigInt(Math.round(Number(SCALE) * Math.pow(10, dBorrow - dColl) / usd)); }
  // Health = (collateral value * liquidation threshold) / debt. Below 1.0 => liquidatable.
  function health(coll, debt, price, thrBps) {
    if (BigInt(debt) === 0n) return Infinity;
    return Number(collValue(coll, price) * BigInt(thrBps)) / Number(BigInt(debt) * BPS);
  }
  // Meme price (USD per token) at which the position becomes liquidatable.
  function liquidationPriceUsd(coll, debt, thrBps, dColl, dBorrow) {
    if (BigInt(debt) === 0n) return null;
    return (Number(coll) / 10 ** dColl) * (thrBps / 10000) / (Number(debt) / 10 ** dBorrow);
  }
  // Oracle price (scaled) threshold: liquidatable when price < this (fewer meme per USDC = meme pumped).
  function liquidationPriceScaled(coll, debt, thrBps) {
    if (BigInt(debt) === 0n) return null;
    return ceilDiv(BigInt(debt) * BPS * SCALE, BigInt(coll) * BigInt(thrBps));
  }

  // Mirrors convert_feed_price() in lib.rs: Pyth (price, expo) -> pool price (floor).
  function convertFeedPrice(px, expo, invert, bd, cd) {
    px = BigInt(px); if (px <= 0n) throw Error('Pyth price <= 0');
    const dec = Number(bd) - Number(cd) + 9; let out;
    if (invert) { const e = dec - expo; if (e < 0 || e > 38) throw Error('exponent out of range'); out = 10n ** BigInt(e) / px; }
    else { const e = dec + expo; out = e >= 0 ? px * 10n ** BigInt(e) : px / 10n ** BigInt(-e); }
    if (out <= 0n || out > MAX_PRICE) throw Error('price out of range');
    return out;
  }
  // Pool price for a Pyth quote: mid (liquidation) and conservative edge (borrow/withdraw), like pyth_pool_price().
  function pythPoolPrices(q, oracle, bd, cd) {
    const px = BigInt(q.price), conf = BigInt(q.conf);
    const initialPx = oracle.pythInvert ? px + conf : px - conf;
    return { mid: convertFeedPrice(px, q.expo, oracle.pythInvert, bd, cd), initial: convertFeedPrice(initialPx, q.expo, oracle.pythInvert, bd, cd) };
  }
  // Collateral-stablecoin factor (mirrors stable_value + apply_stable in lib.rs). sq = { price, conf, expo }.
  // Returns { mid, initial, depegged }: initial = min(price - conf, $1) (borrows), mid = price (liquidations).
  function stableFactor(sq, st) {
    const px = BigInt(sq.price), conf = BigInt(sq.conf), expo = Number(sq.expo);
    if (px <= 0n || expo > 0 || expo < -18) throw Error('stablecoin price out of range');
    const one = 10n ** BigInt(-expo);
    const dev = px > one ? px - one : one - px;
    const lo = px > conf ? px - conf : 0n;
    return { one, mid: px, initial: lo < one ? lo : one, depegged: dev * BPS > one * BigInt(st.maxDepegBps || 0), confTooWide: conf * BPS > px * BigInt(st.maxConfBps || 0) };
  }
  const applyStable = (price, value, one) => price * value / one;
  function decodePriceUpdateV2(d) {
    let o = 8 + 32; const tag = d[o]; o += tag === 0 ? 2 : 1;
    const feedId = Buf.from(d.slice(o, o + 32)).toString('hex'); o += 32;
    const price = rdI64(d, o); o += 8; const conf = rdU(d, o, 8); o += 8;
    const e = Number(rdU(d, o, 4)); const expo = e >= 2 ** 31 ? e - 2 ** 32 : e; o += 4;
    const publishTime = rdI64(d, o);
    return { full: tag === 1, feedId, price, conf, expo, publishTime };
  }

  // ---- addresses ----------------------------------------------------------------------
  const pda = (programId, seeds) => PublicKey.findProgramAddressSync(seeds, new PublicKey(programId))[0];
  const enc = s => Buf.from(s);
  function poolAddresses(cfg, owner) {
    const programId = new PublicKey(cfg.programId);
    const pool = new PublicKey(cfg.pool);
    const a = {
      programId, pool,
      price: pda(programId, [enc('price'), pool.toBuffer()]),
      collateralVault: pda(programId, [enc('collateral'), pool.toBuffer()]),
      borrowVault: pda(programId, [enc('liquidity'), pool.toBuffer()]),
      collateralMint: new PublicKey(cfg.collateralMint), borrowMint: new PublicKey(cfg.borrowMint),
    };
    if (cfg.admin) {
      // v2: the pool PDA uses the CREATOR key (the first admin); admin rotation does not move the pool.
      const expect = pda(programId, [enc('pool'), new PublicKey(cfg.creator || cfg.admin).toBuffer(), a.collateralMint.toBuffer(), a.borrowMint.toBuffer()]);
      if (!expect.equals(pool)) throw Error('Config mismatch: pool address does not match admin + mints');
    }
    if (owner) {
      owner = new PublicKey(owner);
      a.owner = owner;
      a.position = pda(programId, [enc('position'), pool.toBuffer(), owner.toBuffer()]);
      a.userCollateral = ata(owner, a.collateralMint);
      a.userLiquidity = ata(owner, a.borrowMint);
    }
    return a;
  }
  const ata = (owner, mint) => PublicKey.findProgramAddressSync([new PublicKey(owner).toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), new PublicKey(mint).toBuffer()], ATA_PROGRAM_ID)[0];
  function createAtaIdempotentIx(payer, owner, mint) {
    return new TransactionInstruction({ programId: ATA_PROGRAM_ID, data: Buf.from([1]), keys: [
      { pubkey: new PublicKey(payer), isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(owner), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(mint), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ] });
  }
  function tokenTransferIx(src, dst, authority, amount) {
    return new TransactionInstruction({ programId: TOKEN_PROGRAM_ID, data: Buf.concat([Buf.from([3]), u64le(amount)]), keys: [
      { pubkey: new PublicKey(src), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(dst), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(authority), isSigner: true, isWritable: false },
    ] });
  }

  // ---- instruction builders (account order = IDL order) --------------------------------
  const m = (pubkey, w, s) => ({ pubkey: new PublicKey(pubkey), isWritable: !!w, isSigner: !!s });
  const data = (name, ...parts) => Buf.concat([Buf.from(IX[name]), ...parts]);
  function ixDepositCollateral(a, amount) {
    return new TransactionInstruction({ programId: a.programId, data: data('deposit_collateral', u64le(amount)), keys: [
      m(a.owner, 1, 1), m(a.pool), m(a.position, 1), m(a.collateralVault, 1), m(a.userCollateral, 1), m(TOKEN_PROGRAM_ID), m(SystemProgram.programId)] });
  }
  // borrow / repay / withdraw_collateral share the UserAction account list.
  // v2: the price account is writable (Pyth mode records the newest publish time). In Pyth mode pass the
  // PriceUpdateV2 account as `priceUpdate`; it is appended as the first remaining account.
  function userAction(name, a, amount, priceUpdate) {
    const keys = [m(a.owner, 0, 1), m(a.pool, 1), m(a.position, 1), m(a.price, 1), m(a.collateralVault, 1), m(a.borrowVault, 1),
      m(a.userCollateral, 1), m(a.userLiquidity, 1), m(TOKEN_PROGRAM_ID)];
    for (const pu of [].concat(priceUpdate || [])) keys.push(m(pu));
    return new TransactionInstruction({ programId: a.programId, data: data(name, u64le(amount)), keys });
  }
  const ixBorrow = (a, amt, priceUpdate) => userAction('borrow', a, amt, priceUpdate);
  const ixRepay = (a, maxAmt) => userAction('repay', a, maxAmt);
  const ixWithdrawCollateral = (a, amt, priceUpdate) => userAction('withdraw_collateral', a, amt, priceUpdate);
  function ixLiquidate(a, liquidator, positionOwner, maxRepay, minCollOut, priceUpdate) {
    const position = pda(a.programId, [enc('position'), a.pool.toBuffer(), new PublicKey(positionOwner).toBuffer()]);
    const keys = [m(liquidator, 0, 1), m(a.pool, 1), m(position, 1), m(a.price, 1), m(a.collateralVault, 1), m(a.borrowVault, 1),
      m(ata(liquidator, a.collateralMint), 1), m(ata(liquidator, a.borrowMint), 1), m(TOKEN_PROGRAM_ID)];
    for (const pu of [].concat(priceUpdate || [])) keys.push(m(pu));
    return new TransactionInstruction({ programId: a.programId, data: data('liquidate', u64le(maxRepay), u64le(minCollOut)), keys });
  }
  // Manual mode only; signer must be the pool's price authority (never the admin).
  function ixUpdatePrice(a, priceAuthority, price) {
    return new TransactionInstruction({ programId: a.programId, data: data('update_price', u128le(price)), keys: [m(priceAuthority, 0, 1), m(a.pool), m(a.price, 1)] });
  }
  const encConfig = cfg => Buf.concat([u16le(cfg.ltvBps), u16le(cfg.liquidationThresholdBps), u16le(cfg.liquidationBonusBps), u16le(cfg.baseRateBps), u16le(cfg.slopeRateBps),
    u32le(cfg.maxPriceAgeStrict), u32le(cfg.maxPriceAgeLoose), u16le(cfg.reserveFactorBps)]);
  // oracle: { mode, pythFeedId (hex or 32 bytes), pythInvert, pythMaxAge, pythMaxConfBps, maxPriceMoveBps }
  function encOracle(o = {}) {
    let feed = o.pythFeedId || new Uint8Array(32);
    if (typeof feed === 'string') feed = Buf.from(feed.replace(/^0x/, ''), 'hex');
    if (feed.length !== 32) throw Error('pythFeedId must be 32 bytes');
    return Buf.concat([Buf.from([o.mode || 0]), Buf.from(feed), Buf.from([o.pythInvert ? 1 : 0]), u32le(o.pythMaxAge || 0), u16le(o.pythMaxConfBps || 0), u32le(o.maxPriceMoveBps || 0)]);
  }
  const adminOnly = (a, admin, name, body) => new TransactionInstruction({ programId: a.programId, data: data(name, body), keys: [m(admin, 0, 1), m(a.pool, 1)] });
  const ixSetPriceAuthority = (a, admin, newAuthority) => adminOnly(a, admin, 'set_price_authority', pk32(newAuthority));
  const ixSetOracle = (a, admin, oracle) => adminOnly(a, admin, 'set_oracle', encOracle(oracle));
  const ixSetBorrowCaps = (a, admin, poolCap, positionCap) => adminOnly(a, admin, 'set_borrow_caps', Buf.concat([u64le(poolCap), u64le(positionCap)]));
  const ixUpdateConfig = (a, admin, cfg) => adminOnly(a, admin, 'update_config', encConfig(cfg));
  // ---- v2.1 instructions ----
  // Pyth mode, permissionless: record a newer price on the pool (raises the "no older price" floor).
  function ixRefreshPrice(a, priceUpdate) {
    const keys = [m(a.pool, 1), m(a.price, 1)]; // v2.1.2: pool is writable (stablecoin publish-time floor)
    for (const pu of [].concat(priceUpdate || [])) keys.push(m(pu));
    return new TransactionInstruction({ programId: a.programId, data: data('refresh_price'), keys });
  }
  // admin_or_guardian signs; guardian may only ADD flags (PAUSE_BORROW), admin may clear them.
  const ixSetPause = (a, authority, flags) => adminOnly(a, authority, 'set_pause', Buf.from([flags]));
  const ixCancelWithdrawal = (a, authority) => adminOnly(a, authority, 'cancel_withdrawal', Buf.alloc(0));
  const ixSetGuardian = (a, admin, guardian) => adminOnly(a, admin, 'set_guardian', pk32(guardian));
  const ixSetWithdrawDelay = (a, admin, seconds) => adminOnly(a, admin, 'set_withdraw_delay', u32le(seconds));
  const ixRequestWithdrawal = (a, admin, kind, amount) => adminOnly(a, admin, 'request_withdrawal', Buf.concat([Buf.from([kind]), u64le(amount)]));
  // ---- v2.1.2: timelocked role changes + liquidation confidence cap ----
  const ixProposeAdmin = (a, admin, newAdmin) => adminOnly(a, admin, 'propose_admin', pk32(newAdmin));
  const ixAcceptAdmin = (a, newAdmin) => adminOnly(a, newAdmin, 'accept_admin', Buf.alloc(0));
  const ixCancelAdminChange = (a, authority) => adminOnly(a, authority, 'cancel_admin_change', Buf.alloc(0));
  const ixApplyGuardian = (a, admin) => adminOnly(a, admin, 'apply_guardian', Buf.alloc(0));
  const ixCancelGuardianChange = (a, authority) => adminOnly(a, authority, 'cancel_guardian_change', Buf.alloc(0));
  const ixSetLiquidationConfCap = (a, admin, bps) => adminOnly(a, admin, 'set_liquidation_conf_cap', u16le(bps));
  // settings: { feedId (hex), maxDepegBps, maxAge, maxConfBps } — Pyth pools only, set once.
  function encStable(st) {
    const feed = Buf.from(String(st.feedId).replace(/^0x/, ''), 'hex'); if (feed.length !== 32) throw Error('stable feedId must be 32 bytes');
    return Buf.concat([feed, u16le(st.maxDepegBps), u32le(st.maxAge), u16le(st.maxConfBps)]);
  }
  const ixSetStableOracle = (a, admin, st) => adminOnly(a, admin, 'set_stable_oracle', encStable(st));
  // ---- v2.1.3: timelocked price-setting changes (propose -> wait withdraw_delay -> apply; guardian/admin cancel) ----
  const PC_PRICE_AUTHORITY = 1, PC_ORACLE = 2, PC_LIQ_CONF_CAP = 4, PC_STABLE_ORACLE = 8, PC_PRICE_AGES = 16, PC_ALL = 31;
  // v2.1.4 guardian veto -> admin override bits (with the PC_* bits) in pool.guardianVetoed / pool.overridePending
  const GV_ADMIN = 32, GV_GUARDIAN = 64, GV_WITHDRAW = 128;
  const pendingPriceAddress = a => pda(a.programId, [Buf.from('pending_price'), new PublicKey(a.pool).toBuffer()]);
  const proposeIx = (a, admin, name, body) => new TransactionInstruction({ programId: a.programId, data: data(name, body),
    keys: [m(admin, 1, 1), m(a.pool, 1), m(pendingPriceAddress(a), 1), m(SystemProgram.programId)] });
  const ixProposePriceAuthority = (a, admin, newAuthority) => proposeIx(a, admin, 'propose_price_authority', pk32(newAuthority));
  const ixProposeOracle = (a, admin, oracle) => proposeIx(a, admin, 'propose_oracle', encOracle(oracle));
  const ixProposeLiquidationConfCap = (a, admin, bps) => proposeIx(a, admin, 'propose_liquidation_conf_cap', u16le(bps));
  const ixProposeStableOracle = (a, admin, st) => proposeIx(a, admin, 'propose_stable_oracle', encStable(st));
  const ixProposePriceAges = (a, admin, strict, loose) => proposeIx(a, admin, 'propose_price_ages', Buf.concat([u32le(strict), u32le(loose)]));
  const ixApplyPriceChange = (a, admin, kind) => new TransactionInstruction({ programId: a.programId, data: data('apply_price_change', Buf.from([kind])),
    keys: [m(admin, 0, 1), m(a.pool, 1), m(pendingPriceAddress(a))] });
  const ixCancelPriceChange = (a, authority, kinds = PC_ALL) => adminOnly(a, authority, 'cancel_price_change', Buf.from([kinds]));
  // One-time upgrade of a v2.0 pool account (356 bytes) to the v2.1 layout; admin pays the extra rent.
  function ixMigratePool(a, admin) {
    return new TransactionInstruction({ programId: a.programId, data: data('migrate_pool'), keys: [m(admin, 1, 1), m(a.pool, 1), m(SystemProgram.programId)] });
  }
  function ixAccrueInterest(a) {
    return new TransactionInstruction({ programId: a.programId, data: data('accrue_interest'), keys: [m(a.pool, 1), m(a.borrowVault)] });
  }
  // params: { price, priceAuthority (required, != admin), trustedIssuers=0, oracle={mode:0}, borrowCap=0, positionBorrowCap=0 }
  function ixInitializePool(programId, admin, collMint, borrowMint, cfg, params) {
    programId = new PublicKey(programId);
    if (typeof params !== 'object' || !params.priceAuthority) throw Error('v2 initialize_pool needs params.priceAuthority (a key that is NOT the admin)');
    const pool = pda(programId, [enc('pool'), new PublicKey(admin).toBuffer(), new PublicKey(collMint).toBuffer(), new PublicKey(borrowMint).toBuffer()]);
    const a = poolAddresses({ programId: programId.toBase58(), pool: pool.toBase58(), collateralMint: collMint.toString(), borrowMint: borrowMint.toString() });
    const body = Buf.concat([encConfig(cfg), u128le(params.price || 0n), pk32(params.priceAuthority), Buf.from([params.trustedIssuers || 0]),
      encOracle(params.oracle), u64le(params.borrowCap || 0n), u64le(params.positionBorrowCap || 0n)]);
    return { pool, ix: new TransactionInstruction({ programId, data: data('initialize_pool', body), keys: [
      m(admin, 1, 1), m(collMint), m(borrowMint), m(pool, 1), m(a.price, 1), m(a.collateralVault, 1), m(a.borrowVault, 1), m(TOKEN_PROGRAM_ID), m(SystemProgram.programId), m(RENT_SYSVAR)] }) };
  }
  function ixFundLiquidity(a, admin, adminTokens, amount) {
    return new TransactionInstruction({ programId: a.programId, data: data('fund_liquidity', u64le(amount)), keys: [m(admin, 0, 1), m(a.pool, 1), m(a.borrowVault, 1), m(adminTokens, 1), m(TOKEN_PROGRAM_ID)] });
  }

  // ---- decoders -----------------------------------------------------------------------
  function decodePool(d) {
    if (!d || !sameBytes(d, ACC.Pool)) throw Error('Not a v2 Pool account (old layout or wrong address)');
    let o = 8; const pk = () => { const v = rdPk(d, o); o += 32; return v; };
    const u = n => { const v = rdU(d, o, n); o += n; return v; };
    const creator = pk(), admin = pk(), pendingAdmin = pk(), priceAuthority = pk(), collateralMint = pk(), borrowMint = pk();
    const collateralDecimals = Number(u(1)), borrowDecimals = Number(u(1)), trustedIssuers = Number(u(1));
    const config = { ltvBps: Number(u(2)), liquidationThresholdBps: Number(u(2)), liquidationBonusBps: Number(u(2)), baseRateBps: Number(u(2)), slopeRateBps: Number(u(2)),
      maxPriceAgeStrict: Number(u(4)), maxPriceAgeLoose: Number(u(4)), reserveFactorBps: Number(u(2)) };
    const mode = Number(u(1)); const pythFeedId = Buf.from(d.slice(o, o + 32)).toString('hex'); o += 32;
    const oracle = { mode, pythFeedId, pythInvert: Number(u(1)) === 1, pythMaxAge: Number(u(4)), pythMaxConfBps: Number(u(2)), maxPriceMoveBps: Number(u(4)) };
    const borrowCap = u(8), positionBorrowCap = u(8);
    const borrowIndex = u(16), interestRemainder = u(16), totalDebtShares = u(8), availableLiquidity = u(8);
    const lastAccrual = rdI64(d, o); o += 8;
    const bump = Number(u(1)), totalReserves = u(8), badDebt = u(8);
    // v2.1 fields (appended; a not-yet-migrated v2.0 account reads as all-off)
    let guardian = PublicKey.default, paused = 0, withdrawDelay = 0, pendingWithdrawKind = 0, pendingWithdrawAmount = 0n, pendingWithdrawUnlock = 0n;
    let stable = { feedId: '00'.repeat(32), maxDepegBps: 0, maxAge: 0, maxConfBps: 0 };
    let pendingAdminUnlock = 0n, pendingGuardian = PublicKey.default, pendingGuardianUnlock = 0n, liqMaxConfBps = 0, stableUpdatedAt = 0n, pendingPriceChanges = 0, guardianVetoed = 0, overridePending = 0;
    const layout = d.length >= POOL_LEN_V21 ? 'v2.1' : 'v2.0';
    if (layout === 'v2.1') {
      guardian = pk(); paused = Number(u(1)); withdrawDelay = Number(u(4)); pendingWithdrawKind = Number(u(1)); pendingWithdrawAmount = u(8);
      pendingWithdrawUnlock = rdI64(d, o); o += 8;
      const feedId = Buf.from(d.slice(o, o + 32)).toString('hex'); o += 32;
      stable = { feedId, maxDepegBps: Number(u(2)), maxAge: Number(u(4)), maxConfBps: Number(u(2)) };
      // v2.1.2 (inside the old reserved bytes; all zero on older pools)
      pendingAdminUnlock = rdI64(d, o); o += 8;
      pendingGuardian = pk(); pendingGuardianUnlock = rdI64(d, o); o += 8;
      liqMaxConfBps = Number(u(2)); stableUpdatedAt = rdI64(d, o); o += 8;
      pendingPriceChanges = Number(u(1)); // v2.1.3
      guardianVetoed = Number(u(1)); overridePending = Number(u(1)); // v2.1.4 (0 on older programs)
    }
    const liqConfCapBps = Math.max(liqMaxConfBps || DEFAULT_LIQ_MAX_CONF_BPS, oracle.pythMaxConfBps);
    stable.enabled = /[1-9a-f]/.test(stable.feedId);
    return { creator, admin, pendingAdmin, priceAuthority, collateralMint, borrowMint, collateralDecimals, borrowDecimals, trustedIssuers, config, oracle,
      borrowCap, positionBorrowCap, borrowIndex, interestRemainder, totalDebtShares, availableLiquidity, lastAccrual, bump, totalReserves, badDebt,
      layout, needsMigration: layout === 'v2.0', guardian, paused, borrowPaused: (paused & PAUSE_BORROW) !== 0, withdrawDelay,
      pendingWithdrawKind, pendingWithdrawAmount, pendingWithdrawUnlock, stable,
      pendingAdminUnlock, pendingGuardian, pendingGuardianUnlock, guardianChangePending: pendingGuardianUnlock !== 0n, liqMaxConfBps, liqConfCapBps, stableUpdatedAt, pendingPriceChanges, guardianVetoed, overridePending };
  }
  function decodePosition(d) {
    if (!d) return null;
    if (!sameBytes(d, ACC.Position)) throw Error('Not a Position account');
    return { pool: rdPk(d, 8), owner: rdPk(d, 40), collateral: rdU(d, 72, 8), debtShares: rdU(d, 80, 8) };
  }
  function decodePrice(d) {
    if (!d || !sameBytes(d, ACC.PriceAccount)) throw Error('Not a PriceAccount');
    // v2: price u128; in Pyth mode updatedAt = newest accepted Pyth publish time and price = its mid pool price.
    return { pool: rdPk(d, 8), price: rdU(d, 40, 16), updatedAt: rdI64(d, 56), updatedSlot: rdU(d, 64, 8), slotOpenPrice: rdU(d, 72, 16) };
  }
  const decodeMint = d => ({ supply: rdU(d, 36, 8), decimals: d[44], freezeAuthority: rdU(d, 46, 4) === 1n ? rdPk(d, 50) : null, mintAuthority: rdU(d, 0, 4) === 1n ? rdPk(d, 4) : null });
  const decodeTokenAmount = d => d ? rdU(d, 64, 8) : 0n;
  const decodeClock = d => ({ slot: rdU(d, 0, 8), unixTimestamp: rdI64(d, 32) });

  // ---- errors -------------------------------------------------------------------------
  function parseError(e) {
    const logs = (e && (e.logs || (e.transactionLogs) || [])) || [];
    const text = String((e && e.message) || e) + '\n' + logs.join('\n');
    let code = null;
    const m1 = text.match(/Error Number: (\d+)/); if (m1) code = Number(m1[1]);
    if (code === null) { const m2 = text.match(/custom program error: 0x([0-9a-fA-F]+)/); if (m2) code = parseInt(m2[1], 16); }
    if (code === null) { const m3 = text.match(/"Custom":\s*(\d+)/); if (m3) code = Number(m3[1]); }
    if (code !== null && ERRORS[code]) {
      const [name, msg] = ERRORS[code];
      return { code, name, message: `${name}: ${msg}` + (HINTS[name] ? ' — ' + HINTS[name] : ''), raw: text };
    }
    if (/Tokenkeg\S* failed: (custom program error: 0x1|insufficient funds)/i.test(text) || (code === 1 && /Tokenkeg/.test(text)))
      return { code: 1, name: 'TokenInsufficientFunds', message: 'Token transfer failed: not enough tokens in your wallet.', raw: text };
    if (/insufficient (funds|lamports)|Attempt to debit an account but found no record of a prior credit/i.test(text))
      return { code: null, name: 'NoSol', message: 'Not enough SOL to pay the network fee. Use "Get test SOL" (localnet) or a devnet faucet.', raw: text };
    return { code, name: 'Error', message: String((e && e.message) || e).split('\n')[0].slice(0, 300), raw: text };
  }

  // ---- network guard --------------------------------------------------------------------
  async function verifyNetwork(connection, network) {
    const g = await connection.getGenesisHash();
    if (g === GENESIS.mainnet || network === 'mainnet') {
      if (!MAINNET_POOL_ENABLED) throw Error('Pool features are disabled on mainnet in this build (MAINNET_POOL_ENABLED = false). See README "Before mainnet".');
    }
    if (g === GENESIS.testnet) throw Error('Testnet is not supported');
    if (network === 'devnet' && g !== GENESIS.devnet) throw Error('RPC is not devnet (genesis ' + g + ')');
    if (network === 'localnet' && (g === GENESIS.devnet || g === GENESIS.mainnet)) throw Error('Localnet selected but RPC is a public cluster');
    return g;
  }
  const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];
  // Ephemeral HTTPS tunnels used to share this box's localnet (test tokens only). Unknown public hosts stay blocked.
  const HOSTED_LOCALNET_HOST = /(\.trycloudflare\.com|\.ngrok-free\.app|\.ngrok\.io|\.ngrok-free\.dev|\.loca\.lt|\.bore\.pub|\.localhost\.run|\.lhr\.life|\.serveo\.net|\.serveousercontent\.com|\.pinggy\.link|\.pinggy\.io)$/i;
  function isLoopbackHost(host) {
    return LOOPBACK_HOSTS.includes(String(host || '').replace(/^\[|\]$/g, '').toLowerCase());
  }
  function assertRpcAllowed(network, rpc) {
    const u = new URL(rpc);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (network !== 'mainnet' && /mainnet/i.test(rpc)) throw Error('Refusing a mainnet RPC for ' + network);
    if (network === 'localnet') {
      const hosted = u.protocol === 'https:' && HOSTED_LOCALNET_HOST.test(host);
      // Same-origin HTTPS (the page and /rpc share one tunnel) is also allowed in the browser.
      const sameOrigin = (typeof location !== 'undefined' && location.protocol === 'https:' && location.hostname &&
        host === location.hostname.replace(/^\[|\]$/g, ''));
      if (!isLoopbackHost(host) && !hosted && !sameOrigin) throw Error('Localnet RPC must be loopback or a known test tunnel: ' + rpc);
    }
  }

  // ---- swap layer (pluggable) ------------------------------------------------------------
  // Adapter interface: { name, testOnly, async swapTx({owner, side:'sell'|'buy', amount}) -> {tx: Transaction, inAmount, outAmount, inMint, outMint, venue} }
  //   side 'sell': exact-in `amount` of the borrow token (meme) -> collateral token (USDC)
  //   side 'buy' : exact-out `amount` of the borrow token, paid in collateral token
  // v2.1.4: opts.pool tells a multi-pool desk (the devnet Worker) which pool's price to use.
  function testDeskAdapter(deskUrl, fetchImpl, opts = {}) {
    const f = fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    return {
      name: 'Test swap desk (localnet/devnet only — NOT a real market)', testOnly: true,
      async swapTx({ owner, side, amount }) {
        const r = await f(deskUrl.replace(/\/$/, '') + '/desk/swap', { method: 'POST', headers: { 'Content-Type': 'application/json', 'ngrok-skip-browser-warning': 'true' }, body: JSON.stringify({ owner: owner.toString(), side, amount: amount.toString(), ...(opts.pool ? { pool: String(opts.pool) } : {}) }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw Error('Swap desk: ' + (j.error || r.status));
        const tx = Transaction.from(Buf.from(j.tx, 'base64'));
        tx.lastValidBlockHeight = Number(j.lastValidBlockHeight);
        return { tx, inAmount: BigInt(j.inAmount), outAmount: BigInt(j.outAmount), inMint: new PublicKey(j.inMint), outMint: new PublicKey(j.outMint), desk: new PublicKey(j.desk), venue: 'test-desk' };
      },
    };
  }
  // Jupiter adapter for a FUTURE mainnet build. Pool flows refuse to use it while MAINNET_POOL_ENABLED is false.
  function jupiterAdapter(opts = {}) {
    const base = opts.base || 'https://quote-api.jup.ag/v6';
    return {
      name: 'Jupiter (mainnet)', testOnly: false,
      async swapTx() {
        if (!MAINNET_POOL_ENABLED) throw Error('Jupiter swaps for pool shorts are disabled in this build (MAINNET_POOL_ENABLED = false).');
        // Intended flow when enabled: GET {base}/quote (swapMode ExactIn for sell, ExactOut for buy),
        // POST {base}/swap -> VersionedTransaction; verify with verifySwapTx-style checks before signing.
        throw Error('Jupiter adapter not implemented for pool flows yet (' + base + ')');
      },
    };
  }
  // Client-side check of a counterparty-built swap tx before the user signs it.
  function verifyDeskTx(tx, { owner, inMint, outMint, inAmount, minOut, desk }) {
    owner = new PublicKey(owner);
    if (!tx.feePayer || !tx.feePayer.equals(owner)) throw Error('Swap tx rejected: fee payer is not you');
    const userIn = ata(owner, inMint), userOut = ata(owner, outMint);
    let sawIn = false, sawOut = false;
    for (const ix of tx.instructions) {
      const pid = ix.programId.toBase58();
      if (pid === ATA_PROGRAM_ID.toBase58()) {
        if (ix.data.length !== 1 || ix.data[0] !== 1 || !ix.keys[2].pubkey.equals(owner)) throw Error('Swap tx rejected: unexpected ATA instruction');
        continue;
      }
      if (pid === 'ComputeBudget111111111111111111111111111111') continue;
      if (pid !== TOKEN_PROGRAM_ID.toBase58() || ix.data[0] !== 3 || ix.data.length !== 9) throw Error('Swap tx rejected: unexpected instruction ' + pid);
      const amt = rdU(ix.data, 1, 8);
      const [src, dst, auth] = ix.keys.map(k => k.pubkey);
      if (auth.equals(owner)) {
        if (!src.equals(userIn) || amt !== BigInt(inAmount) || dst.equals(userIn) || sawIn) throw Error('Swap tx rejected: your transfer does not match the quote');
        if (!dst.equals(ata(desk, inMint))) throw Error('Swap tx rejected: payment goes to an unexpected account');
        sawIn = true;
      } else if (auth.equals(new PublicKey(desk))) {
        if (!dst.equals(userOut) || amt < BigInt(minOut) || sawOut) throw Error('Swap tx rejected: payout does not match the quote');
        sawOut = true;
      } else throw Error('Swap tx rejected: unknown transfer authority');
    }
    if (!sawIn || !sawOut) throw Error('Swap tx rejected: incomplete swap');
    if (tx.instructions.some(ix => ix.keys.some(k => k.isSigner && !k.pubkey.equals(owner) && !k.pubkey.equals(new PublicKey(desk))))) throw Error('Swap tx rejected: extra signer');
  }

  // ---- session ------------------------------------------------------------------------
  // signer: { publicKey, signTransaction(tx) -> signed tx }  (Keypair wrapper or Phantom provider)
  // ---- Pyth price-update adapters (Pyth-mode pools) -------------------------------------
  // An adapter supplies the PriceUpdateV2 account the program reads, plus any instructions that must
  // run in the SAME transaction before the borrow/withdraw/liquidate (so the price is used the moment
  // it is posted). Interface:
  //   quote()            -> { price, conf, expo, publishTime, feedId }   (for previews; read-only)
  //   build({ payer })   -> { preIxs: [], account: PublicKey, postIxs: [], signers: [] }
  // Adapters:
  //   mockPythAdapter      LOCALNET TESTS ONLY: the mock receiver (same id as the real one, loaded only on a
  //                        throwaway validator) writes the update inside the trade transaction.
  //   accountPythAdapter   an already-posted, fully verified PriceUpdateV2 account (e.g. a Pyth sponsored feed
  //                        account, or one posted by your own Hermes-backed service). No extra instructions.
  //   relayPythAdapter     v2.1: a server-side Hermes relay (scripts/pyth-relay.cjs) keeps the Pyth API key
  //                        and builds the post/verify transactions with the trade in the final one.
  const MOCK_WRITE_PRICE = [16, 186, 120, 224, 118, 178, 161, 152];
  function i64le(v) { v = BigInt(v); return u64le(v < 0n ? v + (1n << 64n) : v); }
  // Optional stablecoin feed (v2.1 pools with set_stable_oracle): stableFeedId + getStableQuote; the
  // stablecoin update goes in as the SECOND remaining account, so build().account becomes [meme, stable].
  function mockPythAdapter({ connection, feedId, seed = 1n, getQuote, publishOffset = 0, network, stableFeedId, getStableQuote, stableSeed }) {
    if (network === 'mainnet') throw Error('mockPythAdapter is for throwaway localnet validators only');
    const hex32 = (h, what) => { const b = Buf.from(String(h).replace(/^0x/, ''), 'hex'); if (b.length !== 32) throw Error(what + ' must be 32 bytes hex'); return b; };
    const sb = u64le(seed); const meme = pda(PYTH_RECEIVER_ID, [enc('mock'), sb]);
    const feed = hex32(feedId, 'feedId');
    const sfeed = stableFeedId ? hex32(stableFeedId, 'stableFeedId') : null;
    const ssb = sfeed ? u64le(stableSeed != null ? stableSeed : BigInt(seed) + 1n) : null;
    const stableAcc = sfeed ? pda(PYTH_RECEIVER_ID, [enc('mock'), ssb]) : null;
    const account = sfeed ? [meme, stableAcc] : meme;
    const writeIx = (payer, s, f, acc, q) => new TransactionInstruction({ programId: PYTH_RECEIVER_ID,
      data: Buf.concat([Buf.from(MOCK_WRITE_PRICE), s, f, i64le(q.price), u64le(q.conf), u32le(q.expo >>> 0), i64le(publishOffset), Buf.from([q.full === false ? 0 : 1])]),
      keys: [m(payer, 1, 1), m(acc, 1), m(SystemProgram.programId)] });
    return {
      kind: 'mock', account,
      async quote() {
        const q = await getQuote(); const c = decodeClock((await connection.getAccountInfo(CLOCK_SYSVAR, 'confirmed')).data);
        const publishTime = c.unixTimestamp + BigInt(publishOffset);
        const out = { ...q, publishTime, feedId: feed.toString('hex') };
        if (sfeed) out.stable = { ...(await getStableQuote()), publishTime, feedId: sfeed.toString('hex') };
        return out;
      },
      async build({ payer }) {
        const ixs = [writeIx(payer, sb, feed, meme, await getQuote())];
        if (sfeed) ixs.push(writeIx(payer, ssb, sfeed, stableAcc, await getStableQuote()));
        return { preIxs: ixs, account, postIxs: [], signers: [] };
      },
    };
  }
  function accountPythAdapter({ connection, account, stableAccount }) {
    const meme = new PublicKey(account), st = stableAccount ? new PublicKey(stableAccount) : null;
    const read = async k => {
      const i = await connection.getAccountInfo(k, 'confirmed');
      if (!i) throw Error('Pyth price update account not found: ' + k.toBase58());
      if (!i.owner.equals(PYTH_RECEIVER_ID)) throw Error('Not owned by the Pyth receiver: ' + k.toBase58());
      return decodePriceUpdateV2(i.data);
    };
    const accs = st ? [meme, st] : meme;
    return {
      kind: 'account', account: accs,
      async quote() { const q = await read(meme); if (st) q.stable = await read(st); return q; },
      async build() { return { preIxs: [], account: accs, postIxs: [], signers: [] }; },
    };
  }
  // Server-side Hermes relay (scripts/pyth-relay.cjs). The Pyth API key stays on the server. The client
  // builds its instructions with PLACEHOLDER price-update keys; the relay fetches the signed update,
  // builds the post/verify transactions with the consumer instructions in the LAST one, swaps the
  // placeholders for the real accounts, signs with its throwaway keys only, and returns unsigned-by-user
  // versioned transactions. The client signs and sends them in order.
  const RELAY_PLACEHOLDERS = [new PublicKey(Buf.alloc(32, 0xf1)), new PublicKey(Buf.alloc(32, 0xf2))];
  // botToken (server-side bots only, never in a browser): sent as x-relay-bot-token so the operator's
  // liquidation bot gets its own rate-limit bucket on the relay (v2.1.2).
  function relayPythAdapter({ relayUrl, fetchImpl, stable = false, botToken = '' }) {
    const f = fetchImpl || ((...x) => fetch(...x));
    const base = String(relayUrl).replace(/\/$/, '');
    const account = stable ? RELAY_PLACEHOLDERS.slice(0, 2) : RELAY_PLACEHOLDERS[0];
    const auth = botToken ? { 'x-relay-bot-token': botToken } : {};
    const j = async (r) => { const t = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(Error('Pyth relay: ' + (t.error || r.status)), { status: r.status }); return t; };
    return {
      kind: 'relay', account, placeholders: RELAY_PLACEHOLDERS,
      async quote() {
        const q = await j(await f(base + '/pyth/latest', { cache: 'no-store', headers: auth }));
        const conv = x => ({ price: BigInt(x.price), conf: BigInt(x.conf), expo: Number(x.expo), publishTime: BigInt(x.publishTime), feedId: x.feedId });
        const out = conv(q); if (q.stable) out.stable = conv(q.stable); return out;
      },
      async buildTxs({ payer, ixs }) {
        const body = { payer: new PublicKey(payer).toBase58(), ixs: ixs.map(ix => ({ programId: ix.programId.toBase58(), data: Buf.from(ix.data).toString('base64'),
          keys: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })) })) };
        const r = await j(await f(base + '/pyth/txs', { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) }));
        return { txs: r.txs.map(t => Buf.from(t, 'base64')), lastValidBlockHeight: r.lastValidBlockHeight };
      },
    };
  }

  class PoolSession {
    constructor({ connection, network, config, signer, swap, log, priceAdapter }) {
      this.connection = connection; this.network = network; this.cfg = config; this.signer = signer; this.priceAdapter = priceAdapter || null;
      this.swap = swap; this.log = log || (() => {});
      if (network === 'mainnet' && !MAINNET_POOL_ENABLED) throw Error('Pool features are disabled on mainnet in this build.');
      if (!config || !config.programId || !config.pool) throw Error('Pool config missing for ' + network + ' (run scripts/setup-localnet.cjs or fill pool-config.json)');
      this.a = poolAddresses(config, signer && signer.publicKey);
      this.verified = false;
    }
    async verify() { if (!this.verified) { this.genesis = await verifyNetwork(this.connection, this.network); this.verified = true; } return this.genesis; }

    async load() {
      const a = this.a;
      const keys = [a.pool, a.price, CLOCK_SYSVAR, a.collateralMint, a.borrowMint];
      if (a.owner) keys.push(a.position, a.userCollateral, a.userLiquidity, a.owner);
      const infos = await this.connection.getMultipleAccountsInfo(keys, 'confirmed');
      if (!infos[0]) throw Error('Pool account not found on this network (fresh validator? rerun setup)');
      const pool = decodePool(infos[0].data), price = decodePrice(infos[1].data), clock = decodeClock(infos[2].data);
      const cm = decodeMint(infos[3].data), bm = decodeMint(infos[4].data);
      if (!pool.collateralMint.equals(a.collateralMint) || !pool.borrowMint.equals(a.borrowMint)) throw Error('Config mints do not match the pool');
      if (!price.pool.equals(a.pool)) throw Error('Price account belongs to another pool');
      const now = clock.unixTimestamp;
      const pp = projectPool(pool, now);
      const s = { pool, poolNow: pp, price, clock, now, priceAge: Number(now - price.updatedAt), dColl: cm.decimals, dBorrow: bm.decimals, collMint: cm, borrowMint: bm };
      s.oracleMode = pool.oracle.mode === ORACLE_PYTH ? 'pyth' : 'manual';
      s.priceInitial = price.price; // price the program uses for borrow/withdraw checks
      if (s.oracleMode === 'pyth') {
        // The pool's own price account only holds the last price someone used. Each trade brings a
        // fresh Pyth update, so previews use the adapter's current quote (mid for health, the
        // conservative edge for how much you can borrow — exactly like the program).
        if (!this.priceAdapter) throw Error('This pool uses the Pyth oracle; the app needs a Pyth price adapter for ' + this.network);
        const q = await this.priceAdapter.quote();
        if (q.feedId && q.feedId !== pool.oracle.pythFeedId) throw Error('Price adapter feed does not match the pool feed');
        const pr = pythPoolPrices(q, pool.oracle, bm.decimals, cm.decimals);
        if (pool.stable.enabled) {
          // v2.1: collateral stablecoin price (USDC/USD) scales both prices like the program does.
          if (!q.stable) throw Error('This pool checks the collateral stablecoin price; the price adapter has no stablecoin feed');
          if (q.stable.feedId && q.stable.feedId !== pool.stable.feedId) throw Error('Stablecoin feed does not match the pool');
          const sf = stableFactor(q.stable, pool.stable);
          pr.mid = applyStable(pr.mid, sf.mid, sf.one); pr.initial = applyStable(pr.initial, sf.initial, sf.one);
          s.stableDepegged = sf.depegged; s.stableQuote = q.stable;
        }
        s.oracleQuote = q;
        s.price = { ...price, price: pr.mid, updatedAt: BigInt(q.publishTime) };
        s.priceInitial = pr.initial;
        s.priceAge = Number(now - BigInt(q.publishTime));
        s.maxAgeStrict = Math.min(pool.oracle.pythMaxAge, pool.config.maxPriceAgeStrict);
        // the adapter posts at trade time; a mock/Hermes adapter is always fresh, a pre-posted account may not be
        s.fresh = this.priceAdapter.kind === 'mock' || (s.priceAge >= 0 && s.priceAge <= s.maxAgeStrict);
      } else {
        s.maxAgeStrict = pool.config.maxPriceAgeStrict;
        s.fresh = s.priceAge >= 0 && s.priceAge <= pool.config.maxPriceAgeStrict;
      }
      s.borrowPaused = pool.borrowPaused; s.needsMigration = pool.needsMigration;
      const price2 = s.price; s.memeUsd = usdPerBorrowToken(price2.price, cm.decimals, bm.decimals);
      s.rate = aprBps(pp);
      if (a.owner) {
        s.position = infos[5] ? decodePosition(infos[5].data) : null;
        s.walletColl = decodeTokenAmount(infos[6] && infos[6].data);
        s.walletBorrow = decodeTokenAmount(infos[7] && infos[7].data);
        s.sol = infos[8] ? BigInt(infos[8].lamports) : 0n;
        const coll = s.position ? s.position.collateral : 0n, shares = s.position ? s.position.debtShares : 0n;
        s.collateral = coll; s.debtShares = shares;
        s.debt = shares > 0n ? debtOf(shares, pp.borrowIndex) : 0n;
        s.health = health(coll, s.debt, s.price.price, pool.config.liquidationThresholdBps);
        s.ltvNow = coll > 0n ? Number(s.debt * BPS) / Number(collValue(coll, s.price.price)) / 10000 : 0;
        s.liqPriceUsd = liquidationPriceUsd(coll, s.debt, pool.config.liquidationThresholdBps, cm.decimals, bm.decimals);
        s.liqPriceScaled = liquidationPriceScaled(coll, s.debt, pool.config.liquidationThresholdBps);
        s.liquidatable = s.debt > 0n && !isHealthy(coll, s.debt, s.price.price, pool.config.liquidationThresholdBps);
        // USDC needed to buy back the debt now at the oracle price (before desk fee).
        s.debtValueColl = s.debt * SCALE / s.price.price;
      }
      this.state = s; return s;
    }

    async send(ixs, label, extraSigners, relay) {
      await this.verify();
      if (relay) return this.sendViaRelay(ixs, label);
      const tx = new Transaction();
      ixs.forEach(ix => tx.add(ix));
      return this.sendTx(tx, label, false, extraSigners);
    }
    // Pyth mode: wrap price-reading instructions with the adapter's update in the same transaction.
    // build(priceUpdateAccount) returns the instruction list that needs the price.
    async withPrice(build) {
      if (!this.state || this.state.oracleMode !== 'pyth') return { ixs: build(undefined), signers: [] };
      if (this.priceAdapter.kind === 'relay') {
        const st = this.state.pool.stable && this.state.pool.stable.enabled;
        return { ixs: build(st ? this.priceAdapter.placeholders.slice(0, 2) : this.priceAdapter.placeholders[0]), signers: [], relay: true };
      }
      const u = await this.priceAdapter.build({ payer: this.a.owner });
      return { ixs: [...u.preIxs, ...build(u.account), ...u.postIxs], signers: u.signers || [] };
    }
    async confirmSig(signature, lastValidBlockHeight) {
      // HTTP polling only. Some hosted tunnels (and broken WS endpoints) make web3.js
      // confirmTransaction wait until the blockhash expires instead of seeing the landed tx.
      const want = ['confirmed', 'finalized'];
      for (;;) {
        const [st, height] = await Promise.all([
          this.connection.getSignatureStatus(signature, { searchTransactionHistory: true }),
          this.connection.getBlockHeight('confirmed'),
        ]);
        const v = st && st.value;
        if (v) {
          if (v.err) return { value: { err: v.err } };
          if (v.confirmationStatus && want.includes(v.confirmationStatus)) return { value: { err: null } };
        }
        if (lastValidBlockHeight != null && height > lastValidBlockHeight)
          throw Error('Signature ' + signature + ' has expired: block height exceeded.');
        await new Promise(r => setTimeout(r, 400));
      }
    }
    // Relay flow: the relay returns the post/verify transactions with our instructions in the last one.
    async sendViaRelay(ixs, label) {
      const run = async () => {
        const { txs, lastValidBlockHeight } = await this.priceAdapter.buildTxs({ payer: this.a.owner, ixs });
        if (!txs.length) throw Error('Pyth relay returned no transactions');
        let sig;
        for (let i = 0; i < txs.length; i++) {
          const vtx = VersionedTransaction.deserialize(txs[i]);
          if (!vtx.message.staticAccountKeys[0].equals(this.a.owner)) throw Error('Pyth relay transaction has the wrong fee payer');
          const signed = await this.signer.signTransaction(vtx);
          try { sig = await this.connection.sendRawTransaction(signed.serialize(), { skipPreflight: false, preflightCommitment: 'processed', maxRetries: 5 }); }
          catch (e) { const pe = parseError(e); pe.label = label; throw Object.assign(Error(pe.message), { parsed: pe }); }
          const res = await this.confirmSig(sig, lastValidBlockHeight);
          if (res.value.err) {
            const t = await this.connection.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }).catch(() => null);
            const pe = parseError({ message: JSON.stringify(res.value.err), logs: (t && t.meta && t.meta.logMessages) || [] });
            throw Object.assign(Error(pe.message), { parsed: pe, signature: sig });
          }
        }
        this.log(label + ' ' + sig);
        return sig;
      };
      try { return await run(); }
      catch (e) { if (/block height exceeded|blockhash not found|has expired/i.test(String(e.message || e))) return run(); throw e; }
    }
    async sendTx(tx, label, preSigned, extraSigners) {
      await this.verify();
      const once = async () => {
        if (this.beforeSign) await this.beforeSign(label); // devnet copy: fresh price right before borrow/withdraw
        if (!preSigned) {
          tx.signatures = [];
          const bh = await this.connection.getLatestBlockhash('confirmed');
          tx.recentBlockhash = bh.blockhash; tx.lastValidBlockHeight = bh.lastValidBlockHeight; tx.feePayer = this.a.owner;
          if (extraSigners && extraSigners.length) tx.partialSign(...extraSigners);
        }
        const signed = await this.signer.signTransaction(tx);
        const raw = signed.serialize();
        let sig;
        try { sig = await this.connection.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: 'processed', maxRetries: 5 }); }
        catch (e) { const pe = parseError(e); pe.label = label; throw Object.assign(Error(pe.message), { parsed: pe }); }
        const res = await this.confirmSig(sig, tx.lastValidBlockHeight);
        if (res.value.err) {
          const t = await this.connection.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }).catch(() => null);
          const pe = parseError({ message: JSON.stringify(res.value.err), logs: (t && t.meta && t.meta.logMessages) || [] });
          throw Object.assign(Error(pe.message), { parsed: pe, signature: sig });
        }
        this.log(label + ' ' + sig);
        return sig;
      };
      try { return await once(); }
      catch (e) {
        if (!preSigned && /block height exceeded|blockhash not found|has expired/i.test(String(e.message || e))) return once();
        throw e;
      }
    }

    ensureAtas() { const o = this.a.owner; return [createAtaIdempotentIx(o, o, this.a.collateralMint), createAtaIdempotentIx(o, o, this.a.borrowMint)]; }

    // Preview for the open-short form. collateral in collateral base units; targetLtvBps <= pool LTV.
    previewShort(collateral, targetLtvBps) {
      const s = this.state; if (!s) throw Error('load() first');
      const c = s.poolNow.config; const ltv = Math.min(Number(targetLtvBps), c.ltvBps);
      const totalColl = (s.collateral || 0n) + BigInt(collateral);
      // project interest 30 s ahead so a slow signature does not push the borrow over the limit
      const ahead = projectPool(s.poolNow, s.now + 30n);
      const debt0 = s.debtShares ? debtOf(s.debtShares, ahead.borrowIndex) : 0n;
      // v2: borrow capacity uses the price the program will use (Pyth: conservative edge), and the borrow caps.
      let available = s.poolNow.availableLiquidity;
      const pc = s.poolNow.positionBorrowCap, gc = s.poolNow.borrowCap;
      if (pc > 0n) { const room = pc > debt0 ? pc - debt0 : 0n; if (room < available) available = room; }
      if (gc > 0n) { const tot = debtOf(s.poolNow.totalDebtShares, ahead.borrowIndex); const room = gc > tot ? gc - tot : 0n; if (room < available) available = room; }
      const borrow = maxBorrow({ collateral: totalColl, debt: debt0, price: s.priceInitial || s.price.price, ltvBps: ltv, available });
      const newDebt = debt0 + borrow;
      return { totalColl, borrow, ltvBps: ltv, health: health(totalColl, newDebt, s.price.price, c.liquidationThresholdBps),
        liqPriceUsd: liquidationPriceUsd(totalColl, newDebt, c.liquidationThresholdBps, s.dColl, s.dBorrow),
        estProceeds: borrow * SCALE / s.price.price };
    }

    swapGuard() {
      if (!this.swap) throw Error('No swap venue configured');
      if (this.network === 'mainnet' && !MAINNET_POOL_ENABLED) throw Error('Mainnet swaps disabled');
      if (this.network !== 'mainnet' && !this.swap.testOnly) throw Error('Refusing a mainnet swap venue on ' + this.network);
    }
    async swapAndSend(side, amount, slippageBps = 100) {
      this.swapGuard();
      slippageBps = Number(slippageBps);
      if (!(slippageBps >= 0 && slippageBps <= MAX_SLIPPAGE_BPS)) throw Error(`Slippage ${slippageBps} bps is above the ${MAX_SLIPPAGE_BPS} bps limit`);
      const s = this.state;
      const q = await this.swap.swapTx({ owner: this.a.owner, side, amount: BigInt(amount) });
      const p = s.price.price;
      // our own expectation from the oracle price; reject quotes worse than slippage
      if (side === 'sell') {
        const fair = BigInt(amount) * SCALE / p;
        const minOut = fair * (BPS - BigInt(slippageBps)) / BPS;
        if (q.outAmount < minOut) throw Error(`Swap quote too low: ${q.outAmount} < min ${minOut}`);
        verifyDeskTx(q.tx, { owner: this.a.owner, inMint: this.a.borrowMint, outMint: this.a.collateralMint, inAmount: amount, minOut, desk: q.desk });
      } else {
        const fair = ceilDiv(BigInt(amount) * SCALE, p);
        const maxIn = fair * (BPS + BigInt(slippageBps)) / BPS + 1n;
        if (q.inAmount > maxIn) throw Error(`Swap quote too expensive: ${q.inAmount} > max ${maxIn}`);
        verifyDeskTx(q.tx, { owner: this.a.owner, inMint: this.a.collateralMint, outMint: this.a.borrowMint, inAmount: q.inAmount, minOut: amount, desk: q.desk });
      }
      const sig = await this.sendTx(q.tx, 'swap_' + side, true);
      return { sig, ...q };
    }

    // Open (or add to) a short: deposit collateral, borrow meme within LTV, sell it.
    async openShort({ collateral, targetLtvBps, borrow, slippageBps }) {
      await this.verify(); await this.load();
      const pv = this.previewShort(collateral, targetLtvBps);
      const amt = borrow !== undefined ? BigInt(borrow) : pv.borrow;
      if (this.state.borrowPaused) throw Error('New borrows are paused on this pool. ' + HINTS.PoolPaused);
      if (this.state.stableDepegged) throw Error(HINTS.StablecoinDepegged);
      if (amt <= 0n) throw Error('Nothing to borrow: add more collateral');
      if (BigInt(collateral) > this.state.walletColl) {
        const have = this.state.walletColl, need = BigInt(collateral), dec = Number(this.state.dColl || 6);
        const ui = (v) => { v = BigInt(v); const base = 10n ** BigInt(dec); const neg = v < 0n; if (neg) v = -v; const frac = (v % base).toString().padStart(dec, '0').replace(/0+$/, ''); return (neg ? '-' : '') + (v / base).toString() + (frac ? '.' + frac : ''); };
        if (have === 0n) throw Error('You have 0 test USDC. Tap Get 1,000 test USDC first, then open a short with ' + ui(need) + ' USDC or less.');
        throw Error('You have ' + ui(have) + ' test USDC, but this short needs ' + ui(need) + '. Enter a smaller collateral amount, or tap Get 1,000 test USDC for more.');
      }
      this.swapGuard();
      const ixs = [...this.ensureAtas()];
      if (BigInt(collateral) > 0n) ixs.push(ixDepositCollateral(this.a, collateral));
      // Pyth mode: the price update goes in this SAME transaction, right before the borrow.
      const wp = await this.withPrice(pu => [ixBorrow(this.a, amt, pu)]);
      ixs.push(...wp.ixs);
      const borrowSig = await this.send(ixs, 'deposit+borrow', wp.signers, wp.relay);
      await this.load();
      let sell;
      try { sell = await this.swapAndSend('sell', amt, slippageBps); }
      catch (e) { e.message = 'Borrowed ' + amt + ' but the sell failed (tokens are in your wallet; Close Short will use them): ' + e.message; e.partial = { borrowSig, borrowed: amt }; throw e; }
      await this.load();
      return { borrowSig, sellSig: sell.sig, borrowed: amt, proceeds: sell.outAmount, preview: pv };
    }

    // Close pct% of the short: buy back the shortfall, repay; at 100% also withdraw all collateral.
    async closeShort({ pct = 100, slippageBps } = {}) {
      await this.verify(); const s = await this.load();
      if (!s.position || (s.debtShares === 0n && s.collateral === 0n)) throw Error('No open position');
      const full = pct >= 100;
      let cost = 0n, buySig = null, bought = 0n;
      if (s.debtShares > 0n) {
        // debt grows every second: buy enough for 120 s of interest + 2 units of rounding
        const ahead = projectPool(s.poolNow, s.now + 120n);
        const debtAhead = debtOf(s.debtShares, ahead.borrowIndex) + 2n;
        const target = full ? debtAhead : debtAhead * BigInt(Math.round(pct * 100)) / 10000n;
        const need = target > s.walletBorrow ? target - s.walletBorrow : 0n;
        if (need > 0n) {
          const estCost = ceilDiv(need * SCALE, s.price.price);
          if (estCost > s.walletColl) throw Error(`Not enough USDC in wallet to buy back ${need} base units (needs ~${estCost}, have ${s.walletColl}). The short is losing; add USDC or close a smaller %.`);
          const r = await this.swapAndSend('buy', need, slippageBps);
          buySig = r.sig; cost = r.inAmount; bought = need;
          await this.load();
        }
      }
      const ixs = [...this.ensureAtas()];
      const s2 = this.state;
      if (s2.debtShares > 0n) {
        if (full) ixs.push(ixRepay(this.a, U64_MAX));
        else { const repayAmt = s2.debt * BigInt(Math.round(pct * 100)) / 10000n; if (repayAmt > 0n) ixs.push(ixRepay(this.a, repayAmt)); }
      }
      let signers = [], relay = false;
      if (full && s2.collateral > 0n) {
        // Debt should be zero after the repay (then no price is read), but if a sliver remains the
        // withdraw needs a price; in Pyth mode include the update in the same transaction anyway.
        const wp = await this.withPrice(pu => [ixWithdrawCollateral(this.a, s2.collateral, pu)]);
        ixs.push(...wp.ixs); signers = wp.signers; relay = wp.relay;
      }
      const closeSig = await this.send(ixs, full ? 'repay+withdraw' : 'repay', signers, relay);
      await this.load();
      return { buySig, closeSig, buyCost: cost, bought, withdrawn: full ? s2.collateral : 0n };
    }
    async repay(amount) { return this.send([...this.ensureAtas(), ixRepay(this.a, amount === 'all' ? U64_MAX : BigInt(amount))], 'repay'); }
    async withdraw(amount) {
      if (!this.state) await this.load();
      const wp = await this.withPrice(pu => [ixWithdrawCollateral(this.a, BigInt(amount), pu)]);
      return this.send([...this.ensureAtas(), ...wp.ixs], 'withdraw_collateral', wp.signers, wp.relay);
    }
  }

  function keypairSigner(kp) { return { publicKey: kp.publicKey, async signTransaction(tx) { if (VersionedTransaction && tx instanceof VersionedTransaction) tx.sign([kp]); else tx.partialSign(kp); return tx; } }; }
  function phantomSigner(provider, publicKey) { return { publicKey, async signTransaction(tx) { return provider.signTransaction(tx); } }; }

  return { MAINNET_POOL_ENABLED, GENESIS, TOKEN_PROGRAM_ID, ATA_PROGRAM_ID, CLOCK_SYSVAR, U64_MAX, BPS, SCALE, YEAR, MAX_PRICE, IX, ACC, ERRORS,
    Buf, u64le, b58encode, b58decode, ceilDiv, debtOf, projectPool, aprBps, collValue, isHealthy, maxBorrow, usdPerBorrowToken, priceFromUsd, health,
    liquidationPriceUsd, liquidationPriceScaled, poolAddresses, ata, createAtaIdempotentIx, tokenTransferIx, ixDepositCollateral, ixBorrow, ixRepay,
    ixWithdrawCollateral, ixLiquidate, ixUpdatePrice, ixAccrueInterest, ixInitializePool, ixFundLiquidity, decodePool, decodePosition, decodePrice,
    decodeMint, decodeTokenAmount, decodeClock, parseError, verifyNetwork, assertRpcAllowed, testDeskAdapter, jupiterAdapter, verifyDeskTx,
    PoolSession, keypairSigner, phantomSigner,
    // v2
    PYTH_RECEIVER_ID, ORACLE_MANUAL, ORACLE_PYTH, u128le, convertFeedPrice, pythPoolPrices, decodePriceUpdateV2, encOracle, encConfig,
    ixSetPriceAuthority, ixSetOracle, ixSetBorrowCaps, ixUpdateConfig, mockPythAdapter, accountPythAdapter,
    // v2.1
    PAUSE_BORROW, WITHDRAW_LIQUIDITY, WITHDRAW_RESERVES, POOL_LEN_V20, POOL_LEN_V21, MAX_SLIPPAGE_BPS, RELAY_PLACEHOLDERS,
    stableFactor, applyStable, encStable, ixRefreshPrice, ixSetPause, ixCancelWithdrawal, ixSetGuardian, ixSetWithdrawDelay, ixRequestWithdrawal,
    ixSetStableOracle, ixMigratePool, relayPythAdapter, HINTS,
    // v2.1.2
    DEFAULT_LIQ_MAX_CONF_BPS, ixProposeAdmin, ixAcceptAdmin, ixCancelAdminChange, ixApplyGuardian, ixCancelGuardianChange, ixSetLiquidationConfCap,
    // v2.1.3
    PC_PRICE_AUTHORITY, PC_ORACLE, PC_LIQ_CONF_CAP, PC_STABLE_ORACLE, PC_PRICE_AGES, PC_ALL, pendingPriceAddress,
    ixProposePriceAuthority, ixProposeOracle, ixProposeLiquidationConfCap, ixProposeStableOracle, ixProposePriceAges, ixApplyPriceChange, ixCancelPriceChange,
    // v2.1.4
    GV_ADMIN, GV_GUARDIAN, GV_WITHDRAW };
});
