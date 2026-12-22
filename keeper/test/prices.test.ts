import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { bondingCurvePriceSol, decodeBondingCurve, decodePumpSwapPool, pumpswapPriceSol, usdToScaled, scaledToUsd } from '../src/prices.ts';

function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

describe('bonding curve decode', () => {
  it('reads genesis-like reserves and prices in SOL', () => {
    const data = Buffer.concat([
      Buffer.alloc(8),
      u64(1_073_000_000_000_000n),
      u64(30_000_000_000n),
      u64(793_100_000_000_000n),
      u64(0n),
      u64(1_000_000_000_000_000n),
      Buffer.from([0]),
    ]);
    const c = decodeBondingCurve(data);
    assert.equal(c.complete, false);
    const px = bondingCurvePriceSol(c);
    assert.ok(Math.abs(px - 30 / 1_073_000_000) < 1e-18);
  });
});

describe('pumpswap decode', () => {
  it('prices from vault balances plus virtual quote', () => {
    const usd = pumpswapPriceSol(1_000_000_000_000n, 50_000_000_000n, 0n);
    // 1e6 tokens, 50 SOL -> 0.00005 SOL/token
    assert.ok(Math.abs(usd - 0.00005) < 1e-12);
    const withVirt = pumpswapPriceSol(1_000_000_000_000n, 50_000_000_000n, 10_000_000_000n);
    assert.ok(withVirt > usd);
  });

  it('decodes pool vault addresses', () => {
    const buf = Buffer.alloc(8 + 1 + 2 + 32 * 6 + 8 + 32 + 1 + 1 + 16);
    buf[8] = 254;
    buf.writeUInt16LE(0, 9);
    const pool = decodePumpSwapPool(buf);
    assert.equal(pool.poolBump, 254);
    assert.equal(pool.index, 0);
    assert.equal(pool.virtualQuoteReserves, 0n);
  });
});

describe('price scale', () => {
  it('round-trips usd', () => {
    const s = usdToScaled(0.00001234);
    assert.equal(scaledToUsd(s), 0.00001234);
  });
});
