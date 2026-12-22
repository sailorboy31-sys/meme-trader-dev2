import { decodeBondingCurve, bondingCurvePriceSol } from '../src/synthetic-price.js';

let n = 0;
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } n++; };

const data = new Uint8Array(49);
const put = (o, v) => { let x = BigInt(v); for (let i = 0; i < 8; i++) { data[o + i] = Number(x & 255n); x >>= 8n; } };
put(8, 1_073_000_000_000_000n);
put(16, 30_000_000_000n);
data[48] = 0;
const c = decodeBondingCurve(data);
ok(c.complete === false, 'curve open');
ok(Math.abs(bondingCurvePriceSol(c) - 30 / 1_073_000_000) < 1e-18, 'genesis price');
console.log('synthetic-price tests', n, 'ok');
