// Minimal Solana helpers for a Cloudflare Worker (no @solana/web3.js: keeps CPU per call well under the
// Free plan's 10 ms). base58, PDAs, legacy-message compile, Ed25519 signing with WebCrypto, JSON-RPC.
// DEVNET TEST TOOL. Never logs secret keys.
const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const AMAP = Object.fromEntries([...ALPHA].map((c, i) => [c, BigInt(i)]));
export function b58encode(bytes) {
  let n = 0n; for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = ''; while (n > 0n) { s = ALPHA[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = '1' + s; }
  return s;
}
export function b58decode(str) {
  let n = 0n; for (const c of str) { const v = AMAP[c]; if (v === undefined) throw Error('bad base58'); n = n * 58n + v; }
  const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of str) { if (c !== '1') break; out.unshift(0); }
  return Uint8Array.from(out);
}
export function pk(s) { if (s instanceof Uint8Array) return s; const b = b58decode(s); if (b.length !== 32) throw Error('bad public key'); return b; }
export const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
export const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
export const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const cat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
export const concat = cat;
export function u64le(v) { v = BigInt(v); const b = new Uint8Array(8); for (let i = 0; i < 8; i++) { b[i] = Number(v & 255n); v >>= 8n; } return b; }
export function u128le(v) { v = BigInt(v); if (v < 0n || v >= 1n << 128n) throw Error('u128 out of range'); const b = new Uint8Array(16); for (let i = 0; i < 16; i++) { b[i] = Number(v & 255n); v >>= 8n; } return b; }
export function rdU(d, o, n) { let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(d[o + i]); return v; }
export function rdI64(d, o) { const v = rdU(d, o, 8); return v >= 1n << 63n ? v - (1n << 64n) : v; }

// ---- ed25519 "is on curve" (point decompression check), needed to derive PDAs -------------------
const P = (1n << 255n) - 19n;
const mod = a => { const r = a % P; return r >= 0n ? r : r + P; };
function pow(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; }
const D = mod(-121665n * pow(121666n, P - 2n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);
export function isOnCurve(bytes) {
  const y = rdU(bytes, 0, 32) & ((1n << 255n) - 1n);
  const y2 = y * y % P, u = mod(y2 - 1n), v = mod(D * y2 + 1n);
  const v3 = v * v % P * v % P, v7 = v3 * v3 % P * v % P;
  let x = u * v3 % P * pow(u * v7, (P - 5n) / 8n) % P;
  const vx2 = v * x % P * x % P;
  if (vx2 === u) return true;
  if (vx2 === mod(-u)) return true;
  return false;
}
const sha256 = async u8 => new Uint8Array(await crypto.subtle.digest('SHA-256', u8));
const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');
export async function findPda(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    const h = await sha256(cat(...seeds, Uint8Array.of(bump), pk(programId), PDA_MARKER));
    if (!isOnCurve(h)) return h;
  }
  throw Error('no PDA');
}
export const TOKEN_PROGRAM = pk('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ATA_PROGRAM = pk('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const SYSTEM_PROGRAM = pk('11111111111111111111111111111111');
export const CLOCK_SYSVAR = pk('SysvarC1ock11111111111111111111111111111111');
export const ata = (owner, mint) => findPda([pk(owner), TOKEN_PROGRAM, pk(mint)], ATA_PROGRAM);

// ---- instructions ----------------------------------------------------------------------------
const meta = (pubkey, isWritable, isSigner) => ({ pubkey: pk(pubkey), isWritable: !!isWritable, isSigner: !!isSigner });
export async function createAtaIdempotentIx(payer, owner, mint) {
  return { programId: ATA_PROGRAM, data: Uint8Array.of(1), keys: [meta(payer, 1, 1), meta(await ata(owner, mint), 1), meta(owner), meta(mint), meta(SYSTEM_PROGRAM), meta(TOKEN_PROGRAM)] };
}
export function tokenTransferIx(src, dst, authority, amount) {
  return { programId: TOKEN_PROGRAM, data: cat(Uint8Array.of(3), u64le(amount)), keys: [meta(src, 1), meta(dst, 1), meta(authority, 0, 1)] };
}
const UPDATE_PRICE = Uint8Array.from([61, 34, 117, 155, 75, 34, 123, 208]);
// v2.1.4 devnet: permissionless refresh_price for a Pyth-mode pool (pool w, price w, PriceUpdateV2 account ro).
const REFRESH_PRICE = Uint8Array.from([253, 61, 142, 248, 9, 32, 158, 32]);
export function refreshPriceIx(programId, pool, priceAcc, priceUpdate) {
  return { programId: pk(programId), data: REFRESH_PRICE.slice(), keys: [meta(pool, 1), meta(priceAcc, 1), meta(priceUpdate)] };
}
// Pyth receiver PriceUpdateV2: 8 disc + 32 write authority + verification (tag 0 Partial{u8} = 2 bytes, 1 Full = 1 byte)
// + feed id 32 + price i64 + conf u64 + expo i32 + publish_time i64.
export function decodePriceUpdateV2(d) {
  let o = 8 + 32; const tag = d[o]; o += tag === 0 ? 2 : 1;
  let feedId = ''; for (let i = 0; i < 32; i++) feedId += d[o + i].toString(16).padStart(2, '0'); o += 32;
  const price = rdI64(d, o); o += 8; const conf = rdU(d, o, 8); o += 8;
  const e = Number(rdU(d, o, 4)); const expo = e >= 2 ** 31 ? e - 2 ** 32 : e; o += 4;
  return { full: tag === 1, feedId, price, conf, expo, publishTime: rdI64(d, o) };
}
export function updatePriceIx(programId, pool, priceAcc, priceAuthority, price) {
  return { programId: pk(programId), data: cat(UPDATE_PRICE, u128le(price)), keys: [meta(priceAuthority, 0, 1), meta(pool), meta(priceAcc, 1)] };
}

// ---- legacy message (same account order as @solana/web3.js 1.x compileMessage) -----------------
const cmpB58 = (a, b) => a.localeCompare(b, 'en', { localeMatcher: 'best fit', usage: 'sort', sensitivity: 'variant', ignorePunctuation: false, numeric: false, caseFirst: 'lower' });
function shortvec(n) { const out = []; for (;;) { let e = n & 0x7f; n >>= 7; if (n === 0) { out.push(e); break; } out.push(e | 0x80); } return Uint8Array.from(out); }
export function compileMessage(feePayer, instructions, recentBlockhash) {
  const metas = [];
  for (const ix of instructions) { for (const k of ix.keys) metas.push({ ...k }); metas.push({ pubkey: pk(ix.programId), isSigner: false, isWritable: false }); }
  const uniq = [];
  for (const m of metas) {
    const s = b58encode(m.pubkey); const u = uniq.find(x => x.s === s);
    if (u) { u.isWritable = u.isWritable || m.isWritable; u.isSigner = u.isSigner || m.isSigner; } else uniq.push({ ...m, s });
  }
  uniq.sort((x, y) => x.isSigner !== y.isSigner ? (x.isSigner ? -1 : 1) : x.isWritable !== y.isWritable ? (x.isWritable ? -1 : 1) : cmpB58(x.s, y.s));
  const fp = b58encode(pk(feePayer)); const i = uniq.findIndex(x => x.s === fp);
  if (i > -1) { const [p] = uniq.splice(i, 1); p.isSigner = true; p.isWritable = true; uniq.unshift(p); } else uniq.unshift({ pubkey: pk(feePayer), s: fp, isSigner: true, isWritable: true });
  const signed = uniq.filter(x => x.isSigner), unsigned = uniq.filter(x => !x.isSigner);
  const header = Uint8Array.of(signed.length, signed.filter(x => !x.isWritable).length, unsigned.filter(x => !x.isWritable).length);
  const keys = [...signed, ...unsigned]; const idx = s => keys.findIndex(k => k.s === s);
  const ixBytes = instructions.map(ix => { const accs = ix.keys.map(k => idx(b58encode(k.pubkey))); return cat(Uint8Array.of(idx(b58encode(pk(ix.programId)))), shortvec(accs.length), Uint8Array.from(accs), shortvec(ix.data.length), ix.data); });
  const message = cat(header, shortvec(keys.length), ...keys.map(k => k.pubkey), pk(recentBlockhash), shortvec(instructions.length), ...ixBytes);
  return { message, signers: signed.map(k => k.s) };
}

// ---- keys + signing (WebCrypto Ed25519) --------------------------------------------------------
const PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
export async function loadKey(secretJson, label) {
  let arr; try { arr = Uint8Array.from(JSON.parse(secretJson)); } catch (e) { throw Error(label + ': secret must be the 64-number JSON array'); }
  if (arr.length !== 64) throw Error(label + ': secret must be 64 bytes');
  const key = await crypto.subtle.importKey('pkcs8', cat(PKCS8_PREFIX, arr.slice(0, 32)), { name: 'Ed25519' }, false, ['sign']);
  const pub = arr.slice(32); arr.fill(0);
  const k = { key, publicKey: pub, address: b58encode(pub) };
  const test = await sign(k, Uint8Array.of(1, 2, 3));
  const vk = await crypto.subtle.importKey('raw', pub, { name: 'Ed25519' }, false, ['verify']);
  if (!(await crypto.subtle.verify({ name: 'Ed25519' }, vk, test, Uint8Array.of(1, 2, 3)))) throw Error(label + ': secret and public half do not match');
  return k;
}
export async function sign(k, msg) { return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, k.key, msg)); }
// Build a transaction; `keys` sign now, any other required signer slot stays zero (partial sign).
export async function buildTx(feePayer, instructions, blockhash, keys) {
  const { message, signers } = compileMessage(feePayer, instructions, blockhash);
  const sigs = [];
  for (const s of signers) { const k = keys.find(x => x.address === s); sigs.push(k ? await sign(k, message) : new Uint8Array(64)); }
  return { bytes: cat(shortvec(sigs.length), ...sigs, message), signature: sigs[0].some(x => x) ? b58encode(sigs[0]) : null };
}

// ---- JSON-RPC with fallback ------------------------------------------------------------------
export function rpcClient(urls) {
  urls = urls.filter(Boolean);
  for (const u of urls) if (/mainnet/i.test(u)) throw Error('refusing a mainnet RPC');
  let id = 0;
  return async function call(method, params = []) {
    let lastErr;
    for (const url of urls) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
          if (r.status === 429 || r.status >= 500) { lastErr = Error(method + ': RPC HTTP ' + r.status); await new Promise(k => setTimeout(k, 250 * (attempt + 1))); continue; }
          if (r.status === 401 || r.status === 403) { lastErr = Error(method + ': RPC HTTP ' + r.status); break; }
          const j = await r.json();
          if (j.error) {
            const e = Error(method + ': ' + (j.error.message || JSON.stringify(j.error))); e.rpc = j.error;
            if (j.error.code === -32029 || j.error.code === 429 || j.error.code === 403 || /too many requests|rate limit|blocked/i.test(j.error.message || '')) { lastErr = e; break; } // try the next RPC
            throw e;
          }
          return j.result;
        } catch (e) { if (e.rpc) throw e; lastErr = e; }
      }
    }
    throw lastErr || Error('RPC failed');
  };
}
