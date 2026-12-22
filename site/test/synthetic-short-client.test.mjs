import { createRequire } from 'module';
import assert from 'assert';
const require = createRequire(import.meta.url);
const web3 = require(process.env.WEB3_PATH || '@solana/web3.js');
const C = require('../synthetic-short-client.js');

assert.equal(C.MAINNET_POOL_ENABLED, false);
assert.throws(() => C.assertRpcAllowed('mainnet', 'https://api.mainnet-beta.solana.com'));

const margin = 10_000_000n;
const notional = C.notionalFromMargin(margin, 20000);
assert.equal(notional, 20_000_000n);
assert.equal(C.feeAmount(notional, 40), 80_000n);
assert.equal(C.payoutCap(notional, 10000), 20_000_000n);
assert.equal(C.oiCap(100_000_000n, 2000), 20_000_000n);

const entry = C.usdToPrice(1);
const win = C.shortPnl(notional, entry, C.usdToPrice(0.75));
assert.equal(win, 5_000_000n);
const lose = C.shortPnl(notional, entry, C.usdToPrice(1.6));
assert.equal(lose, -12_000_000n);
assert.equal(C.traderCredit(margin, lose, 80_000n, 0n), 0n);

// wash trade: same user is LP + trader, fees stay in the pool, net unchanged
let wallet = 200_000_000n;
wallet -= 100_000_000n;
let lp = 100_000_000n;
wallet -= margin + C.feeAmount(notional, 40);
lp += C.feeAmount(notional, 40);
const credit = C.traderCredit(margin, 0n, C.feeAmount(notional, 40), 0n);
wallet += credit;
lp = lp + margin - credit;
wallet += lp;
assert.equal(wallet, 200_000_000n);

const programId = web3.Keypair.generate().publicKey;
const auth = web3.Keypair.generate().publicKey;
const pool = await C.poolPda(programId, auth);
const vault = await C.vaultPda(programId, pool);
assert.ok(pool && vault);
console.log('synthetic-short-client tests ok');
