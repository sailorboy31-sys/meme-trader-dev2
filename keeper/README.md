# Synthetic-short keeper (devnet)

Reads **live public** pump.fun bonding-curve and PumpSwap pool prices, computes a short TWAP, posts those marks to the **devnet** vault, and liquidates shorts that hit stop / take-profit / maintenance / max hold.

This process never sends a mainnet transaction. Mainnet RPC is used only for read-only account and HTTP price data.

## Safety

- `MAINNET_POOL_ENABLED` stays `false` in the site client.
- `DEVNET_RPC` must be a devnet URL. The keeper checks the genesis hash and refuses mainnet.
- Keeper secret stays in a local file (`KEEPER_KEYPAIR`). Never commit it.
- `DRY_RUN=1` simulates every transaction and sends nothing.

## Setup

```bash
cd keeper
npm install
```

Create a **devnet-only** keeper keypair outside the repo and airdrop devnet SOL to it. The pool authority must `set_keeper` to that pubkey (done at `initialize_pool`).

## Dry run

```bash
DRY_RUN=1 \
DEVNET_RPC=https://api.devnet.solana.com \
PROGRAM_ID=<deployed program id> \
POOL=<pool pda> \
WATCH_MINTS=<pump.fun mint> \
ONCE=1 \
npm run dry-run
```

## Live devnet loop

```bash
DEVNET_RPC=https://api.devnet.solana.com \
PROGRAM_ID=<deployed program id> \
POOL=<pool pda> \
KEEPER_KEYPAIR=$HOME/.config/solana/synthetic-short-keeper.json \
WATCH_MINTS=<pump.fun mint> \
npm start
```

The UI reads the same live prices through the Worker `GET /synthetic/price?mint=`.

## Tests

```bash
npm test
```
