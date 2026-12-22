# meme-trader-devnet Worker (Cloudflare Workers Free plan, devnet only)

## Open-short count (2026-12-06)
`GET /test/track-token` used to report `openPositions: 0` while a short was open. Cause: status cached an empty `getProgramAccounts` result for 15 s (that RPC can return an empty set under load), and a new short was not in `lastOpens` yet so the PDA fallback had nothing to check. The coin-switch lock busted that cache, so it could see the short when status did not.
Fix: status now uses the same PDA `getMultipleAccounts` check as the lock, against a watch list (wallets from the desk/faucet, last known opens, and `KNOWN_OWNERS`). Empty GPA results never wipe the watch list. GPA is only a discovery fallback (on a coin switch, or at most once a minute if the watch list is empty). Status also returns `openOwners`.
## Design
- `src/index.js` — Worker entry: CORS, `/rpc` proxy, a once-a-minute cron watchdog; everything else goes to one
  Durable Object (`Keeper`, SQLite-backed, the only kind the Free plan allows).
- The Durable Object's **alarm** runs every `TICK_MS` (5 s): live-coin check, price post when the target moved
  > 0.25% (max ±5% per post), heartbeat post every `HEARTBEAT_MS` (15 s), open-position check every 30 s.
- `src/solana-lite.js` — small hand-written Solana helpers (base58, PDAs, legacy messages, Ed25519 signing with
  WebCrypto). No `@solana/web3.js` in the Worker, so each call stays far under the Free plan's 10 ms CPU limit
  (measured: ATA derivation ≈ 0.7 ms, swap tx build + sign ≈ 0.4 ms).
- `src/track-core.js` — the same tracking rules as the box version.

Endpoints: `GET /health /status /pyth/status /test/price /test/track-token /synthetic/price`, `POST /price/refresh /test/price /test/track-token
/faucet /desk/swap /rpc`.

`GET /synthetic/price?mint=` is a **read-only** pump.fun bonding-curve / PumpSwap (then DexScreener/Jupiter) quote for the Synthetic Short Pool UI. It never sends a mainnet transaction and does not change the existing desk, faucet, or MEME keeper.

## Devnet RPC (important)
`api.devnet.solana.com` refuses requests from Cloudflare Workers (HTTP 403 "Your IP or provider is blocked").
Set `RPC_URL` to your own free devnet RPC URL (Helius or Alchemy free plan) as a **secret**. Keep calls modest: a price post is about 3-4 RPC calls (blockhash, send, 1-2 status polls); `getProgramAccounts` (open-position check) runs only on demand, cached 15 s.

`GET /test/feed-debug?mint=<mint>` shows what each price source answers right now.
Without it the Worker falls back to OnFinality's keyless public devnet endpoint, which rate-limits quickly.

## Free-plan budget (per day, resets 00:00 UTC)
| | used | free limit |
|---|---|---|
| DO alarms (5 s) | 17,280 | 100,000 DO requests |
| app polling (one open tab, 4 s) | ≤ 21,600 | (same) |
| DO duration | ≈ 2,000–4,500 GB-s | 13,000 GB-s |
| SQLite rows written | ≈ 30,000 | 100,000 |
| Worker requests | ≈ 25,000 | 100,000 |

Deployed at https://meme-trader-devnet.sailorboy-memetrader.workers.dev (account: workers.dev subdomain `sailorboy-memetrader`).

Live prices come from DexScreener, then Jupiter (lite), Raydium, DexScreener (latest API) and GeckoTerminal (DexScreener currently answers 429 to Cloudflare's shared IPs, Jupiter carries most coins); Cloudflare's shared IPs get 429s from any single source, so a source that answers 429 is skipped for 45 s. The tracker keeps using the source its anchor came from and rebases the anchor when it has to switch (no false jump).

Note: after `wrangler deploy` the already-running Durable Object picks up new code after a short delay (seconds to a few minutes).

## Deploy (one time)
```
cd worker && npm ci
export CLOUDFLARE_API_TOKEN=...   # "Edit Cloudflare Workers" token; never commit it
export CLOUDFLARE_ACCOUNT_ID=...
npx wrangler secret put PRICE_AUTHORITY_KEY   # paste the 64-number JSON array
npx wrangler secret put FAUCET_KEY
npx wrangler secret put DESK_KEY
npx wrangler secret put RPC_URL               # https://devnet.helius-rpc.com/?api-key=...  (pipe it from a file; never echo it)
npx wrangler deploy
```
The Worker checks that each key matches the expected public address and that the RPC is devnet (genesis hash).
Then set `devnet.servicesUrl` in `site/pool-config.json` to the `*.workers.dev` URL and push.

**Only one keeper may run.** Stop the old box keeper before deploying (two keepers would post different prices).

## Local test
`.dev.vars` (git-ignored) holds the secrets plus `DRYRUN_NO_POST=1`: price posts and faucet sends are only
*simulated* on devnet (`simulateTransaction` with signature checks), nothing is sent. `npx wrangler dev`.
`node test/solana-lite.test.mjs` compares the helpers against `@solana/web3.js` (`WEB3_PATH=...`).
