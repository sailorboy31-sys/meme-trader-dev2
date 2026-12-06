// Checks solana-lite.js against @solana/web3.js (if available): base58, isOnCurve, PDAs, message bytes, signatures.
// Uses throwaway keys generated here only. Run: node test/solana-lite.test.mjs
import * as S from '../src/solana-lite.js';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
let web3; try { web3 = require(process.env.WEB3_PATH || '@solana/web3.js'); } catch (e) { console.log('skip: @solana/web3.js not installed (set WEB3_PATH)'); process.exit(0); }
const { PublicKey, Keypair, Transaction, TransactionInstruction } = web3;
let n = 0; const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } n++; };
for (let i = 0; i < 300; i++) { const b = crypto.getRandomValues(new Uint8Array(32)); ok(S.isOnCurve(b) === PublicKey.isOnCurve(b), 'isOnCurve ' + i); ok(S.b58encode(b) === new PublicKey(b).toBase58(), 'b58'); ok(S.eq(S.b58decode(new PublicKey(b).toBase58()), b), 'b58 decode'); }
for (let i = 0; i < 20; i++) { const kp = Keypair.generate(); ok(S.isOnCurve(kp.publicKey.toBytes()), 'wallet on curve'); }
const mint = new PublicKey('8L97jbAcXFcYpCP5a4Kc7LeJ4BYhugDLhhHLVRRBc7nT'), prog = new PublicKey('CZBiJXiYudSB4qNzCoRt2Krt65VKKBjQrMMMXKvB2hmP'), pool = new PublicKey('J66xGShEzyQcNFFRwK2yK81db88h6ppJg8wz7BfKQwf1');
for (let i = 0; i < 20; i++) {
  const o = Keypair.generate().publicKey;
  const want = PublicKey.findProgramAddressSync([o.toBuffer(), new PublicKey(S.TOKEN_PROGRAM).toBuffer(), mint.toBuffer()], new PublicKey(S.ATA_PROGRAM))[0];
  ok(S.eq(await S.ata(o.toBase58(), mint.toBase58()), want.toBytes()), 'ata');
}
const wantPrice = PublicKey.findProgramAddressSync([Buffer.from('price'), pool.toBuffer()], prog)[0];
ok(S.b58encode(await S.findPda([new TextEncoder().encode('price'), pool.toBytes()], prog.toBase58())) === wantPrice.toBase58(), 'price pda');
ok(wantPrice.toBase58() === '2WXyARd6wmkeNYtujkFroHzgqmJEkQrduJLKxfBzUvDQ', 'price pda matches pool-config');
// desk-style tx: user fee payer (unsigned slot) + desk partial sign; must equal web3 bytes and verify
const desk = Keypair.generate(), user = Keypair.generate(), meme = new PublicKey('KDuBQenYRt12yu8QL4VXZqXE2Sn1pNxGJxvtqb6HkFh');
const dk = await S.loadKey(JSON.stringify(Array.from(desk.secretKey)), 'desk');
ok(dk.address === desk.publicKey.toBase58(), 'loadKey pub');
const bh = Keypair.generate().publicKey.toBase58();
const ixs = [await S.createAtaIdempotentIx(user.publicKey.toBase58(), user.publicKey.toBase58(), meme.toBase58()),
  S.tokenTransferIx(await S.ata(user.publicKey.toBase58(), mint.toBase58()), await S.ata(desk.publicKey.toBase58(), mint.toBase58()), user.publicKey.toBase58(), 123456n),
  S.tokenTransferIx(await S.ata(desk.publicKey.toBase58(), meme.toBase58()), await S.ata(user.publicKey.toBase58(), meme.toBase58()), desk.publicKey.toBase58(), 999n)];
const lite = await S.buildTx(user.publicKey.toBase58(), ixs, bh, [dk]);
const wtx = new Transaction({ feePayer: user.publicKey, recentBlockhash: bh });
for (const ix of ixs) wtx.add(new TransactionInstruction({ programId: new PublicKey(ix.programId), data: Buffer.from(ix.data), keys: ix.keys.map(k => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })) }));
wtx.partialSign(desk);
ok(Buffer.from(lite.bytes).equals(wtx.serialize({ requireAllSignatures: false })), 'desk tx bytes == web3');
const back = Transaction.from(Buffer.from(lite.bytes)); back.partialSign(user); ok(back.verifySignatures(), 'user can co-sign the desk tx');
// price update tx fully signed
const pa = Keypair.generate(); const pak = await S.loadKey(JSON.stringify(Array.from(pa.secretKey)), 'pa');
const up = S.updatePriceIx(prog.toBase58(), pool.toBase58(), wantPrice.toBytes(), pa.publicKey.toBase58(), 118315624206n);
const t2 = await S.buildTx(pa.publicKey.toBase58(), [up], bh, [pak]);
ok(Transaction.from(Buffer.from(t2.bytes)).verifySignatures(), 'price tx signature verifies');
let bad = false; try { await S.loadKey(JSON.stringify([...pa.secretKey.slice(0, 32), ...desk.publicKey.toBytes()]), 'mix'); } catch (e) { bad = true; } ok(bad, 'mismatched secret rejected');
// timing (rough CPU cost per op on this box)
let t0 = performance.now(); for (let i = 0; i < 50; i++) await S.ata(Keypair.generate().publicKey.toBase58(), mint.toBase58()); const ataMs = (performance.now() - t0) / 50;
t0 = performance.now(); for (let i = 0; i < 50; i++) await S.buildTx(user.publicKey.toBase58(), ixs, bh, [dk]); const txMs = (performance.now() - t0) / 50;
console.log(`ok ${n} checks; ata ${ataMs.toFixed(2)} ms, desk tx build+sign ${txMs.toFixed(2)} ms`);
