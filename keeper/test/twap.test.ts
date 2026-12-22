import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeTwap } from '../src/prices.ts';
import { TwapBook } from '../src/twap.ts';

describe('TWAP', () => {
  it('is time-weighted, not a last-tick print', () => {
    const now = 10_000;
    const twap = computeTwap([
      { t: 0, usd: 1 },
      { t: 5_000, usd: 3 },
    ], now, 20_000);
    // 1.0 for 5s, then 3.0 for 5s -> 2.0
    assert.ok(twap != null && Math.abs(twap - 2) < 1e-9);
  });

  it('book ignores samples outside the window', () => {
    const book = new TwapBook(5_000);
    book.push('m', 1, 0);
    book.push('m', 10, 9_000);
    const t = book.twap('m', 10_000);
    assert.ok(t != null && t > 9);
  });
});
