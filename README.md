# Meme Trader — DEVNET test app (test tokens only)

A static copy of the Meme Trader app that short-sells a test MEME token against test USDC on the
`solana-lending-pool` v2.1.3 program on **Solana devnet**. Nothing here touches mainnet or real money
(`MAINNET_POOL_ENABLED = false` in `site/pool-client.js`).

| | |
|---|---|
| App (GitHub Pages) | https://sailorboy31-sys.github.io/meme-trader-dev2/ |
| Services (Worker) | https://meme-trader-devnet.sailorboy-memetrader.workers.dev |
| Program | `CZBiJXiYudSB4qNzCoRt2Krt65VKKBjQrMMMXKvB2hmP` (devnet) |
| Pool | `J66xGShEzyQcNFFRwK2yK81db88h6ppJg8wz7BfKQwf1` (price freshness window 30 s) |
| Test USDC | `8L97jbAcXFcYpCP5a4Kc7LeJ4BYhugDLhhHLVRRBc7nT` |
| Test MEME | `KDuBQenYRt12yu8QL4VXZqXE2Sn1pNxGJxvtqb6HkFh` |

## How it fits together
- `site/` — the app. The browser talks to the public devnet RPC (`api.devnet.solana.com`) and to Phantom directly.
  If that RPC fails it retries on the Worker's `/rpc`. Deployed by `.github/workflows/pages.yml` on every push to `main`.
- `worker/` — Cloudflare Worker + one Durable Object (Workers **Free** plan) that runs 24/7:
  - **price keeper**: heartbeat `update_price` every 15 s; when a coin from Top Gainers is picked it follows that
    coin's live % move (DexScreener, GeckoTerminal fallback; checked every 5 s, at most ±5% per post)
  - **test swap desk** at the pool oracle price ±0.30% (a scripted counterparty, not a market)
  - **test USDC faucet**: 1,000 per request, 5 per wallet per day
  - **read-only** `GET /synthetic/price?mint=` for live pump.fun / PumpSwap marks (no mainnet transactions)
- The app finds the Worker through `site/pool-config.json` → `devnet.servicesUrl` (or `?services=<url>` for testing).
- `site/synthetic-short.html` — **Synthetic Short Pool (Devnet)** view. Linked from the existing app header.

## Keys
The Worker signs with three devnet-only keys (price authority, faucet, desk). None of them is the pool admin.
They live **only** in Cloudflare Worker secrets — never in this repo. `.gitignore` is an allowlist, and every push is
scanned for key material. See `worker/README.md`.

## Synthetic Short Pool (Devnet)

A second, separate vault lets you run a **$100 test-USDC pool** and a **$10 short at 2x** priced off live pump.fun / PumpSwap data. Settlement is test USDC on **devnet only**. `MAINNET_POOL_ENABLED` is `false` in the program, the browser client, and the original pool client.

| Piece | Path |
|---|---|
| Anchor program | `programs/synthetic-short-vault/` |
| Keeper (price + liquidation) | `keeper/` |
| UI | `site/synthetic-short.html` |
| Browser/Node client | `site/synthetic-short-client.js` |

Defaults: open/close fee 0.40% each way, funding 0.010%/hr, max leverage 2x, per-coin OI cap 20%, total OI cap 50%, payout cap 1x notional, pause switch, stale-price rejection.

The committed program id `26azoz7mdm5JVRFimUtYvHPWRUZkzVg44UFjEa6vukjg` is a public placeholder. **Generate your own program keypair locally and update the id before deploy. Never commit the keypair.**

### Deploy to devnet and run the $100 / $10 live test

1. Install Solana CLI 2.1+, Anchor 0.31.1, Node 22. Use a **devnet** wallet with test SOL only.

```bash
solana config set --url https://api.devnet.solana.com
solana-keygen new -o ~/.config/solana/devnet-authority.json   # if you do not already have a devnet wallet
solana airdrop 2 --keypair ~/.config/solana/devnet-authority.json
```

2. Generate a program keypair **outside git**, then point the source at its pubkey:

```bash
solana-keygen new -o ~/.config/solana/synthetic-short-vault-program.json
solana-keygen pubkey ~/.config/solana/synthetic-short-vault-program.json
# put that pubkey in:
#   programs/synthetic-short-vault/src/lib.rs  (declare_id!)
#   Anchor.toml
#   site/synthetic-short-config.json
#   keeper env PROGRAM_ID
```

3. Build and deploy to **devnet**:

```bash
anchor build
solana program deploy --url https://api.devnet.solana.com \
  --program-id ~/.config/solana/synthetic-short-vault-program.json \
  target/deploy/synthetic_short_vault.so
```

4. Create a keeper keypair (devnet only), then initialize the pool. Test USDC mint is the existing faucet mint `8L97jbAcXFcYpCP5a4Kc7LeJ4BYhugDLhhHLVRRBc7nT`.

```bash
solana-keygen new -o ~/.config/solana/synthetic-short-keeper.json
# initialize_pool(keeper) with your authority wallet, then write the pool PDA into
# site/synthetic-short-config.json → devnet.pool
```

Pool PDA seeds: `["pool", authority]`. Vault seeds: `["vault", pool]`.

5. Start the keeper (dry-run first):

```bash
cd keeper && npm install
DRY_RUN=1 DEVNET_RPC=https://api.devnet.solana.com PROGRAM_ID=<id> POOL=<pool> WATCH_MINTS=<pump mint> ONCE=1 npm run dry-run
DEVNET_RPC=https://api.devnet.solana.com PROGRAM_ID=<id> POOL=<pool> \
  KEEPER_KEYPAIR=$HOME/.config/solana/synthetic-short-keeper.json WATCH_MINTS=<pump mint> npm start
```

6. Open `site/synthetic-short.html` (or the header link in the existing app). In Phantom: Testnet Mode ON, Solana Devnet. Get 1,000 test USDC from the faucet, deposit **$100**, paste a live pump.fun mint, wait for the keeper to post a fresh TWAP, then open a **$10** short at **2x**. You can be both LP and trader.

7. Close the short from the UI. If the live price dumps, the trader side shows a profit and the pool side shows the opposite. If it pumps through maintenance, the keeper liquidates.

### Tests

```bash
cargo test -p synthetic-short-vault --lib
cd keeper && npm install && npm test
npm install --no-save @solana/web3.js@1.98.4 @solana/spl-token
WEB3_PATH=@solana/web3.js node site/test/synthetic-short-client.test.mjs
node worker/test/synthetic-price.test.mjs
# optional localnet, after anchor build + a local validator on 18899:
# PROGRAM_SO=target/deploy/synthetic_short_vault.so PROGRAM_KEYPAIR=... PAYER_KEYPAIR=... node programs/synthetic-short-vault/tests/localnet.mjs
```
