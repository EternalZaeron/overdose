# Services: NAV publisher, liquidation keeper, faucet, testnet deploy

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
npm run faucet      # approves addresses for TBILL and sends test funds (port 8790)
npm run e2e         # records the before/after liquidation and the freeze on testnet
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

## Faucet (`src/faucet.js`)

Plays the fund's issuer for testnet users: `POST /api/faucet {"address": "G…"}` approves the
address for TBILL (`set_authorized`) and mints test TBILL and tUSD to it. The browser only
sends its address; the issuer keys stay in this server's `stellar` CLI store. The address
must already hold both trustlines (the app adds them with the user's wallet).

Limits: one claim per address per 24 h, 200 claims per UTC day in total, one claim at a
time (the issuer account signs everything, so parallel claims would collide on its sequence
number). `GET /api/faucet/status` reports them. State in `services/.state/faucet.json`.

| env | default |
|---|---|
| `FAUCET_PORT` | `8790` |
| `FAUCET_TBILL` / `FAUCET_TUSD` | `100000000000` / `20000000000` (10,000 TBILL / 2,000 tUSD) |
| `FAUCET_ADDRESS_COOLDOWN` | `86400` s |
| `FAUCET_DAILY_CAP` | `200` |
| `FAUCET_CORS_ORIGIN` | `*` |

## End-to-end run (`scripts/e2e.js`)

`npm run e2e` runs three scenarios on testnet and writes every transaction hash and the
final balances to `deploy/e2e-run.md` (and `.json`, which the app's stress-test screen reads):

- **after**: a borrower goes under after `admin_set_nav`; the keeper (started as a child
  process) opens the auction and liquidates through our liquidator.
- **before**: a second borrower goes under; an outsider the issuer never approved fills the
  auction directly on Blend and is left with collateral it cannot withdraw.
- **freeze**: the issuer revokes the pool's TBILL authorization, a borrower tries each
  action, the issuer restores it.

`npm run e2e freeze` (or `after`, `before`) re-runs one scenario and keeps the others.

## Running 24/7 (`ops/`)

The publisher has to run around the clock: once the NAV is 24 h old the oracle stops
answering, Blend refuses new loans and the redemption desk refuses to buy TBILL, so our
liquidator stops too. `ops/` has systemd units for a Linux server:

| unit | what |
|---|---|
| `tbill-publisher.service` | NAV publisher, restarted 10 s after any exit, forever |
| `tbill-keeper.service` | liquidation keeper, same restart policy |
| `tbill-faucet.service` | faucet, same restart policy |
| `tbill-nav-check.timer` | every 15 min runs `scripts/health.js`: fails when the on-chain NAV is older than `NAV_MAX_AGE` (22 h) |
| `tbill-alert@.service` | runs on that failure: logs at priority `alert` and POSTs to `ALERT_WEBHOOK_URL` if set |

```sh
# on the server, from the repo checkout, as root:
sudo services/ops/install.sh <service-user>
journalctl -u tbill-publisher -f            # logs (JSON lines)
journalctl -p alert -t tbill-alert          # alerts
```

The service user needs the publisher, keeper and both issuer identities in its own
`~/.config/stellar` (`stellar keys add <name> --secret-key`, typed on the server). Settings
go in `/etc/tbill-lending.env` (template: `ops/tbill-lending.env.example`; no secrets in it).
