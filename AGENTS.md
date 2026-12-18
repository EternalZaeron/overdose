# Agent instructions

Overdose: lending against a permissioned tokenized fund (TBILL: AUTH_REQUIRED, REVOCABLE, CLAWBACK) on
Blend v2, Stellar testnet. Start with `README.md`; `services/README.md` covers deploy, the
services and operations.

## Layout

- `contracts/nav-oracle` — SEP-40 NAV oracle Blend reads (`lastprice`); caps, band, staleness.
- `contracts/redemption-desk` — buys TBILL at NAV minus a fee; separate liquidator quota.
- `contracts/liquidator` — fills a Blend auction and redeems the lot in one transaction.
  Its tests run against Blend's real wasm in `contracts/liquidator/testdata/blend`.
- `services/` — Node 22: `src/publisher.js`, `src/keeper.js`, `src/faucet.js`,
  `scripts/deploy.js` (reconciles testnet), `scripts/e2e.js` (records `deploy/e2e-run.*`),
  `ops/` (systemd units, install script, Caddy example).
- `app/` — React + Vite front end; reads `deploy/testnet.json` and `deploy/e2e-run.json`.
- `deploy/` — pool, feed and desk parameters (tests read the same files) and testnet addresses.

## How to run

Live app: https://overdose.pw (testnet). Locally, against the deployed contracts:

```sh
cd app && npm ci && npm run dev   # http://localhost:5173; /api goes to the faucet at overdose.pw
```

Set `FAUCET_URL=http://localhost:8790` to use a faucet you run yourself (`cd services && npm run faucet`,
needs the TBILL and tUSD issuer keys in your Stellar CLI).

## Build and test

```sh
stellar contract build            # not plain cargo build: it sets the flags the network expects
cargo test                        # all contracts
cd services && npm ci && npm test
cd app && npm ci && npm run build
```

`stellar contract build` needs the `wasm32v1-none` target (Rust 1.84+).

## Rules

- Keys live only in the `stellar` CLI store (`~/.config/stellar`); never write a secret into
  the repository, a log or `deploy/*.json`.
- Changing a parameter in `deploy/*.json` changes the tests and the next `npm run deploy`;
  the deploy refuses limits where the largest liquidation would not fit the desk's quota.
- A contract change needs `npm run deploy` (it redeploys what differs and retires the old
  desk or liquidator) and a fresh `npm run e2e`.
- `npm run e2e` writes the NAV down to $0.90 on the shared testnet pool and restores $1 at
  the end; positions near the limit get liquidated.
