# Services: NAV publisher, liquidation keeper, faucet, testnet deploy

Node 22.12+ (`.nvmrc`), `@stellar/stellar-sdk` 17.4.0. Keys are never stored in this
repository: every key is a `stellar` CLI identity in `~/.config/stellar`. The deploy script
signs through the CLI; the services load their keys into memory with `stellar keys secret`.

```sh
cd services
npm ci
npm test            # publisher decisions, NAV calendar, keeper scan and auction search, faucet, backstop maths
npm run deploy      # testnet: reconcile assets, oracle, Blend pool, desk, liquidator, liquidity, backstop
npm run publisher   # keeps the TBILL NAV fresh
npm run keeper      # opens auctions, liquidates, guards the pool against an issuer freeze
npm run faucet      # approves addresses for TBILL and sends test funds (127.0.0.1:8790)
npm run e2e         # records the before/after liquidation and the freeze on testnet
```

## Deploy (`scripts/deploy.js`)

Reconciles testnet with the repo rather than replaying steps: each run checks what is on
chain and changes only what differs, logging each change as `deploy.change`. The same
command deploys from scratch (also after a testnet reset: addresses in
`deploy/testnet.json` that no longer exist are replaced), upgrades a contract whose code
changed, and does nothing when everything matches.

1. Limits: the TBILL supply cap at the oracle's top NAV, minus the desk fee, must fit the
   desk's liquidator quota (`deploy/pool.json`, `tbill-feed.json`, `desk.json`).
2. Identities `deployer` (admin), `poolguard` (pool admin after deploy), `rwaiss` (TBILL
   issuer), `tusdiss` (test dollar issuer), `navpub` (publisher), `keeper` (operator),
   `lender`; missing keys are generated, missing accounts funded by friendbot.
3. TBILL issuer flags AUTH_REQUIRED + REVOCABLE + CLAWBACK, verified on Horizon after
   `set-options` (a failure stops the deploy); the two Stellar Asset Contracts.
4. NAV oracle (redeployed if its code differs from the build), its feeds as in the JSON
   files, a baseline NAV if none is in the band.
5. The Blend pool from the official v2 testnet factory, priced by our oracle (a new oracle
   means a new pool); its wasm hash must equal the one our integration tests run; reserves.
6. Redemption desk and liquidator: redeployed when their code or wiring differs. The old
   ones are retired: their tokens go back to the issuers and the TBILL issuer revokes them.
   The desk is told which contract is the liquidator (its separate quota).
7. Issuer approval of pool, desk and liquidator; tUSD for the desk (holders' window plus the
   liquidator quota) and the liquidator; 1,000,000 tUSD supplied by `lender`.
8. Backstop: claims BLND+USDC from Blend's testnet faucet with throwaway identities
   `blend-faucet-N` until the admin can mint the comet LP the threshold needs, deposits it.
9. Pool active, then pool admin handed to `poolguard` (`propose_admin` / `accept_admin`).

## Publisher (`src/publisher.js`)

Every minute: reads the stored NAV and the feed config, asks the NAV source for the
target, then publishes a new NAV within the caps (+0.10% / -1% per update), re-attests an
unchanged one 12 h after the last update (the earliest the oracle accepts, leaving 12 h of
slack before the 24 h staleness limit, weekends included), or does nothing. A move beyond
the caps is never published or clamped: the publisher stops, alerts, and the feed goes
stale until the admin confirms the move with `admin_set_nav`.

The NAV source (`src/nav-source.js`) is a demo: a business-day accrual at 4.5% APY. A real
issuer replaces it with the fund administrator's NAV.

| env | default |
|---|---|
| `PUBLISHER_IDENTITY` | `navpub` (from `deploy/testnet.json`) |
| `HEARTBEAT_AFTER` | `43200` s (12 h) |
| `NAV_APY_BPS` | `450` |
| `POLL_MS` | `60000` |

## Keeper (`src/keeper.js`)

- **Borrowers** come from the pool's `borrow` and `new_auction` events. The RPC answers at
  most ~10,000 ledgers per request, so the scan pages until it reaches the latest ledger: a
  cold start or a long outage still finds everyone within the RPC's retention. A saved
  cursor beyond the latest ledger (testnet reset) starts over. Borrowers without debt are
  dropped. State in `services/.state/keeper.json`.
- **Auctions**: about once a minute, for each borrower with debt and no auction, it binary
  searches the smallest percent Blend accepts (Blend wants the health factor after a
  partial liquidation in [1.03, 1.15]) and opens that auction, with every collateral the
  borrower holds in the lot.
- **Liquidation**: every ledger it simulates `liquidator.liquidate` for each open auction
  and sends it as soon as the simulation passes; the contract reverts unless the desk pays
  the spend plus the profit floor. An auction nobody could clear for 500 ledgers is deleted
  and reopened. Refusals that need a person (desk quota, stale NAV, freeze, unsupported
  auction) alert, at most hourly per borrower and cause.
- **Issuer freeze**: if the TBILL issuer revokes the pool, Blend would keep lending against
  collateral nobody can liquidate. The keeper puts the pool on ice (`set_status(2)`: no new
  borrowing; repay and auction fills still work) with the `poolguard` key and reactivates it
  when the issuer lifts the freeze. Without that key it only alerts.
- One borrower's error never stops the pass over the others.

| env | default |
|---|---|
| `KEEPER_IDENTITY` | `keeper` (from `deploy/testnet.json`) |
| `GUARDIAN_IDENTITY` | `poolguard` (pool admin) |
| `MIN_PROFIT` | `0` (tUSD units; the contract's `min_profit_bps` applies anyway) |
| `HEALTH_EVERY` | `12` ledgers |
| `ALERT_WEBHOOK_URL` | unset: alerts go to the journal only |

## Faucet (`src/faucet.js`)

Plays the fund's issuer for testnet users: `POST /api/faucet {"address": "G…"}` approves the
address for TBILL (`set_authorized`) and mints 1,000 TBILL and 2,000 tUSD to it. The browser
only sends its address; the issuer keys stay in the faucet user's `stellar` CLI store. The
address must already hold both trustlines (the app adds them with the user's wallet).

- One claim per address per 24 h, 3 per client IP per UTC day, 200 per UTC day in total,
  one at a time, at most 20 waiting. `GET /api/faucet/status` reports the limits.
- It never re-approves an address it approved before and the issuer has since revoked.
- A claim is written to disk before its first transaction and after each one; a retry after
  a partial failure resumes it (a mint whose tokens already arrived is skipped), so nothing
  is minted twice.
- Listens on 127.0.0.1 only; the reverse proxy is the way in (`ops/Caddyfile.example`).

| env | default |
|---|---|
| `FAUCET_PORT` / `FAUCET_HOST` | `8790` / `127.0.0.1` |
| `FAUCET_TBILL` / `FAUCET_TUSD` | `10000000000` / `20000000000` (1,000 TBILL / 2,000 tUSD) |
| `FAUCET_ADDRESS_COOLDOWN` | `86400` s |
| `FAUCET_IP_DAILY` / `FAUCET_DAILY_CAP` | `3` / `200` |
| `FAUCET_TRUST_PROXY` | unset; `1` behind Caddy (client IP from `X-Forwarded-For`) |
| `FAUCET_STATE_DIR` | `services/.state` |
| `FAUCET_CORS_ORIGIN` | `*` |

## End-to-end run (`scripts/e2e.js`)

`npm run e2e` runs three scenarios on testnet with fresh throwaway accounts, each from NAV
$1, and writes every transaction hash and the final balances to `deploy/e2e-run.md` (and
`.json`, which the app's stress-test screen reads):

- **after**: a borrower goes under after `admin_set_nav` to $0.90; the keeper (started as a
  child process) opens the auction and liquidates through our liquidator.
- **before**: a small second borrower goes under; an outsider the issuer never approved
  fills the auction directly on Blend and is left with collateral it cannot withdraw.
- **freeze**: the issuer revokes the pool; the keeper puts the pool on ice, a borrower tries
  each action, the issuer restores the pool and the keeper reactivates it.

The NAV goes back to $1 at the end even if a scenario fails. If `tbill-keeper` runs as a
systemd unit on the same machine, the run stops it (run with sudo) and starts it again.
`npm run e2e freeze` (or `after`, `before`) re-runs one scenario and keeps the others.

## Running 24/7 (`ops/`)

The publisher has to run around the clock: once the NAV is 24 h old the oracle stops
answering, Blend refuses new loans and the redemption desk refuses to buy TBILL, so our
liquidator stops too.

| unit | what |
|---|---|
| `tbill-publisher.service` | NAV publisher, restarted 10 s after any exit, forever |
| `tbill-keeper.service` | liquidation keeper, same restart policy |
| `tbill-faucet.service` | faucet, same policy, as its own user with its own state directory |
| `tbill-nav-check.timer` | every 15 min runs `scripts/health.js`: fails when the on-chain NAV is older than `NAV_MAX_AGE` (22 h); pings `HEALTHCHECK_URL` when it passes |
| `tbill-alert@.service` | runs on that failure |

Every long-running unit also alerts from `ExecStopPost=` whenever it stops other than
cleanly (with `Restart=always` it never reaches the failed state that `OnFailure=` waits
for); a crash loop alerts at most every 15 minutes. Alerts are logged at priority `alert`
and POSTed to `ALERT_WEBHOOK_URL` if set. Alerts sent from the server cannot report the
server itself going down: set `HEALTHCHECK_URL` to an outside dead-man switch.

```sh
# on the server, from a checkout both users can read (not under /root), as root:
sudo services/ops/install.sh <service-user> <faucet-user>
journalctl -u tbill-publisher -f            # logs (JSON lines)
journalctl -p alert                         # alerts
```

Keys, typed on the server with `stellar keys add <name> --secret-key` as each user:

| user | identities | never |
|---|---|---|
| service user | `navpub`, `keeper`, `poolguard` | issuer keys, `deployer` |
| faucet user | `rwaiss`, `tusdiss` | everything else |

`deployer` (oracle, desk and liquidator admin) stays off the server. `install.sh` finds
node and the stellar CLI (also under nvm or `~/.cargo/bin`), checks node >= 22.12, runs
`npm ci`, makes `services/.state` the service user's (0700), writes
`/etc/tbill-lending.env` as root 0600 from `ops/tbill-lending.env.example`, warns about any
missing or misplaced key, and enables the units. `ops/Caddyfile.example` serves the built
app and proxies `/api` to the faucet.

### If the server is down

- Within 24 h of the last NAV nothing visible changes. After that the oracle refuses the
  price: the app shows that the NAV is stale, Blend refuses new loans and withdrawals that
  need a price, liquidations stop. Repaying still works.
- The faucet: the app says it is not answering and checks again every 30 s; everything
  else works without it.
- The stress-test screen reads the recorded run in `deploy/e2e-run.json`, not the server.
