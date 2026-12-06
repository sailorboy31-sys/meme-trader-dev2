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
- The app finds the Worker through `site/pool-config.json` → `devnet.servicesUrl` (or `?services=<url>` for testing).

## Keys
The Worker signs with three devnet-only keys (price authority, faucet, desk). None of them is the pool admin.
They live **only** in Cloudflare Worker secrets — never in this repo. `.gitignore` is an allowlist, and every push is
scanned for key material. See `worker/README.md`.
