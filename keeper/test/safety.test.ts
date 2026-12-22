import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

describe('devnet safety', () => {
  it('keeps MAINNET_POOL_ENABLED false', () => {
    const src = fs.readFileSync(new URL('../../site/synthetic-short-client.js', import.meta.url), 'utf8');
    assert.match(src, /const MAINNET_POOL_ENABLED = false;/);
    assert.match(src, /synthetic-short vault transactions are disabled on mainnet/);
  });

  it('does not ship a keeper secret in the repo tree', () => {
    const txt = fs.readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.equal(/\[\s*\d+\s*(,\s*\d+\s*){63}\]/.test(txt), false);
    assert.match(txt, /DRY_RUN/);
  });
});
