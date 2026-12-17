# Services: NAV publisher, liquidation keeper, testnet deploy

Node 20+, `@stellar/stellar-sdk` 17.4.0. Keys are never stored in this repository: every
key is a `stellar` CLI identity in `~/.config/stellar`. The deploy script signs through the
CLI; the two services load their one key into memory with `stellar keys secret <name>`.

```sh
cd services
npm install
npm test            # pure logic: publisher decisions, NAV calendar, keeper, backstop maths
npm run deploy      # testnet: assets, oracle, Blend pool, desk, liquidator, backstop
npm run publisher   # keeps the TBILL NAV fresh
npm run keeper      # opens auctions and liquidates when profitable
```

`npm run deploy` writes every address to `deploy/testnet.json` and resumes from the last
finished step if it is run again.

## Deploy (`scripts/deploy.js`)

1. Checks the limits: the TBILL supply cap at the oracle's top NAV, minus the desk fee,
   must fit in one desk window (`deploy/pool.json`, `tbill-feed.json`, `desk.json`).
2. Identities `deployer` (admin), `rwaiss` (TBILL issuer), `tusdiss` (test dollar issuer),
   `navpub` (publisher), `keeper` (operator); missing ones are generated and funded.
3. TBILL with AUTH_REQUIRED + REVOCABLE + CLAWBACK, and tUSD; their Stellar Asset Contracts.
4. NAV oracle with the TBILL and fixed-dollar feeds and the first NAV.
5. A pool from the official Blend v2 testnet factory, priced by our oracle; its wasm hash
   is checked against the hash our integration tests run.
6. Reserves from `deploy/pool.json`: TBILL collateral only (not borrowable), tUSD to borrow.
7. Redemption desk and liquidator; the TBILL issuer authorizes pool, desk and liquidator.
8. Dollar liquidity for the desk (one window) and the liquidator.
9. Backstop: claims BLND+USDC from Blend's testnet faucet with throwaway identities
   `blend-faucet-N` until the admin can mint the comet LP the threshold needs, joins comet,
   deposits, and sets the pool active.

## Publisher (`src/publisher.js`)

Every minute: reads the stored NAV and the feed config, asks the NAV source for the
target, then publishes a new NAV within the caps, re-attests an unchanged one 20 h after
the last update (inside the oracle's 12-24 h window, weekends included), or does nothing.
A move beyond the caps is never published or clamped: the publisher stops, logs
`publisher.HALT`, and the feed goes stale until the admin confirms it with `admin_set_nav`.

The NAV source (`src/nav-source.js`) is a demo: a business-day accrual at 4.5% APY. A real
issuer replaces it with the fund administrator's NAV.

| env | default |
|---|---|
| `PUBLISHER_IDENTITY` | `navpub` (from `deploy/testnet.json`) |
| `HEARTBEAT_AFTER` | `72000` s (20 h) |
| `NAV_APY_BPS` | `450` |
| `POLL_MS` | `60000` |

## Keeper (`src/keeper.js`)

Finds borrowers from the pool's `borrow` and `new_auction` events (state in
`services/.state/`). About once a minute it simulates `new_auction` for each borrower and
sends the first one Blend accepts. Every ledger it simulates `liquidator.liquidate` for
each open auction and sends it as soon as the simulation passes: the contract reverts
unless the desk pays the spend plus the profit floor, so a passing simulation is the
profitability check.

| env | default |
|---|---|
| `KEEPER_IDENTITY` | `keeper` (from `deploy/testnet.json`) |
| `MIN_PROFIT` | `0` (tUSD units; the contract's `min_profit_bps` applies anyway) |
| `HEALTH_EVERY` | `12` ledgers |
| `RPC_URL` | `https://soroban-testnet.stellar.org` |
