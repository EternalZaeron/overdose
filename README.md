# Overdose

[![ci](https://github.com/EternalZaeron/overdose/actions/workflows/ci.yml/badge.svg?event=push)](https://github.com/EternalZaeron/overdose/actions/workflows/ci.yml) [![hourly testnet liquidation](https://img.shields.io/endpoint?url=https%3A%2F%2Foverdose.pw%2Fproof%2Fbadge.json&cacheSeconds=600)](https://overdose.pw/proof/)

**Borrow dollars against a tokenized T‑bill fund on Stellar, inside the issuer's rules.**

On testnet, an outsider who liquidated a loan against a permissioned fund paid off the debt
and was left with **750 TBILL it can never withdraw**. Our issuer‑approved liquidator cleared
the same kind of position in one transaction: **+107.25 tUSD profit, no bad debt**.

[Live app on testnet: overdose.pw](https://overdose.pw) · [Demo video](https://youtu.be/GuvhUxZBxXc) · [Technical walkthrough](https://youtu.be/sP6B-XkoBHY) · [For judges: check it in 5 minutes](JUDGES.md) · [Hourly liquidation proof](https://overdose.pw/proof/) · [Recorded end-to-end run](deploy/e2e-run.md) · [Contracts](#deployed-on-testnet)

![Overdose borrower screen](docs/borrow.png)

Tokenized funds such as Franklin Templeton's BENJI are permissioned Stellar assets: the
issuer approves every holder (`AUTH_REQUIRED`), can freeze a holder (`REVOCABLE`) and can
take tokens back (`CLAWBACK`). Lending against such a token breaks at one specific point:
**liquidation**. Blend lets anyone fill a liquidation auction, but the fund token only moves
to accounts the issuer approved. An unapproved liquidator pays the debt and then cannot take
the collateral out, so in a NAV drop positions pile up that nobody can clear. We reproduced
this on testnet.

Overdose makes the liquidation path of [Blend v2](https://blend.capital) work for
permissioned collateral:

- a **liquidator of last resort that the issuer approves**: in one transaction it fills the
  auction, repays the debt, withdraws the seized fund and sells it back at NAV, and reverts
  unless that pays; the collateral never lands with an unapproved account;
- a **redemption desk** that buys the fund back at NAV minus a fee, standing in for the
  issuer's redemption window, with a quota reserved for liquidations;
- a **keeper** that runs 24/7: finds positions, opens the smallest auction Blend accepts,
  liquidates when the simulation passes, and puts the pool on ice when the issuer freezes it;
- a **bounded NAV oracle** that the whole path depends on: it takes only the fund's own NAV
  and caps what any key can do to it.

Everything is deployed and exercised on Stellar testnet, against Blend's official v2 factory.

## Who it is for

- **Fund holders** (borrowers) who need dollars without redeeming: deposit TBILL, borrow tUSD
  against up to 90% of its NAV, keep the fund position, and exit in one transaction.
- **Dollar holders who cannot hold the fund** (lenders): they earn the borrowers' interest
  without ever holding the permissioned asset themselves.
- **Fund issuers**: they get a pool they can approve with confidence, because every account
  that can end up holding their token is one they approved, and a freeze stops the pool.
- **Liquidators**: one approved contract does the whole liquidation atomically and reverts if
  it is not profitable.

## How to run

The fastest way is the live app: **[overdose.pw](https://overdose.pw)**. Press **Run the
demo**: with a throwaway test key (or Freighter on Testnet) it has the faucet approve your
address as the issuer would, deposits 1,000 TBILL and borrows 500 tUSD, four real
transactions in about 40 seconds. "Get test funds" does the faucet step on its own.

To run the app yourself, against the same deployed contracts (Node 22.12+, see `.nvmrc`):

```sh
cd app && npm ci && npm run dev          # http://localhost:5173
```

That is the one command for the demo. The dev server forwards `/api` to the public faucet
at overdose.pw, because only the TBILL issuer's keys can approve a holder and those keys stay
on our server. Without the faucet everything else still works: the pool, the issuer view and
the recorded stress test.

| Variable | Where | Default | Meaning |
|---|---|---|---|
| `FAUCET_URL` | `app/` dev server | `https://overdose.pw` | where `/api` goes; `http://localhost:8790` for your own faucet |
| `VITE_FAUCET_URL` | `app/` build | empty (same origin) | faucet base URL baked into a production build |

Tests and builds (Rust with the `wasm32v1-none` target and the
[Stellar CLI](https://developers.stellar.org/docs/tools/cli)):

```sh
cargo test                               # 101 contract tests, including Blend's real pool wasm
stellar contract build                   # the three contracts
cd services && npm ci && npm test        # keeper, publisher and faucet logic
```

`services/README.md` covers deploying your own copy (`npm run deploy` creates the keys it
needs in your Stellar CLI config and reconciles testnet), re-recording the end-to-end run
(`npm run e2e`), and running the services 24/7 with systemd. No secrets are in the repo;
every key lives in `~/.config/stellar`.

## Deployed on testnet

| Contract | Address |
|---|---|
| Blend v2 pool | [`CCABJ4CB…U2OJ`](https://stellar.expert/explorer/testnet/contract/CCABJ4CBJD7V5XHYVYWATH5LBR7VSI2RPCUWF5CXKXUDM5YXMEFTU2OJ) `CCABJ4CBJD7V5XHYVYWATH5LBR7VSI2RPCUWF5CXKXUDM5YXMEFTU2OJ` |
| NAV oracle | [`CDP74WDX…5VNE`](https://stellar.expert/explorer/testnet/contract/CDP74WDX22RWC2SLWBACGG5ZRU6K6MWG4RCC25S3LITVPJKJYMT75VNE) `CDP74WDX22RWC2SLWBACGG5ZRU6K6MWG4RCC25S3LITVPJKJYMT75VNE` |
| Redemption desk | [`CC4LYUCS…FQZY`](https://stellar.expert/explorer/testnet/contract/CC4LYUCSYSHADMJQJCSYLZ4AOYAQZKW36NM5DAZIFZSU6NCR5A46FQZY) `CC4LYUCSYSHADMJQJCSYLZ4AOYAQZKW36NM5DAZIFZSU6NCR5A46FQZY` |
| Liquidator | [`CDBARHC2…PWZA`](https://stellar.expert/explorer/testnet/contract/CDBARHC2K4HTPLSVOO3WVJ47XFNFTMRYBJK67WMWILIV4YFAT73CPWZA) `CDBARHC2K4HTPLSVOO3WVJ47XFNFTMRYBJK67WMWILIV4YFAT73CPWZA` |
| TBILL (test fund token, SAC) | [`CAW6DKGM…CMCI`](https://stellar.expert/explorer/testnet/contract/CAW6DKGMGPP3WGOPNOF7GZLACHQGQTWQOBZE3FNUOMRI6QK3EQ2XCMCI) `CAW6DKGMGPP3WGOPNOF7GZLACHQGQTWQOBZE3FNUOMRI6QK3EQ2XCMCI` |
| tUSD (test dollar, SAC) | [`CB2LB7JV…76NJ`](https://stellar.expert/explorer/testnet/contract/CB2LB7JVV67TNQUTZCQUZMCMRDYUUA3HBCRRU4TULM7XLFAEVH6W76NJ) `CB2LB7JVV67TNQUTZCQUZMCMRDYUUA3HBCRRU4TULM7XLFAEVH6W76NJ` |

All addresses are in [`deploy/testnet.json`](deploy/testnet.json). The pool was created by
Blend's official v2 testnet factory; the deploy script checks that its code hash equals the
Blend build our integration tests run against (`contracts/liquidator/testdata/blend`).

**The three contracts running on testnet are this repository's code, byte for byte.**
[`scripts/verify-deployed.sh`](scripts/verify-deployed.sh) builds each one from the commit
it was deployed from ([`deploy/deployed-from.json`](deploy/deployed-from.json)), fetches the
wasm at its address and compares SHA-256. [CI](.github/workflows/ci.yml) runs it on every
push and once a day, next to the contract tests, the service tests and the app build.

| Contract | Built from | SHA-256 of the wasm on testnet |
|---|---|---|
| NAV oracle | current code | `da92f2a2fb6356a077650ef5729aec85f958e9e746aa7e065a1ad2dfafd16c73` |
| Liquidator | current code | `e3cd8d44b5de7bc714e10488e3e1c8b63a6f3a053e7b2e25d0af1d90f1f7c138` |
| Redemption desk | `b78ee7c`, before the exact 256-bit quote ([why it was not redeployed](#security-testing)) | `8cb195af9de57834e61573298773ed05979ad5500f6f6a282f33bbf49eacd696` |

The compiler is pinned in `rust-toolchain.toml`. Build on Apple silicon to get the same
bytes: Cargo folds the host platform into each crate's hash, and that hash decides the
order of functions in the wasm.

A few transactions from the [last end-to-end run](deploy/e2e-run.md), which used the keeper
running on our server:

| What happened | Transaction |
|---|---|
| Borrower supplies 10,000 TBILL and borrows 8,400 tUSD | [`93e240ad…3d6c`](https://stellar.expert/explorer/testnet/tx/93e240ad17baeab7be3d5dbefd3b26a8c71b272c725625278007a7e09ba03d6c) |
| Oracle admin writes the NAV down to $0.90 | [`036bda61…e653`](https://stellar.expert/explorer/testnet/tx/036bda61d1839b1951757541232b17e734376d6f963b35e7d7abbd3d197ee653) |
| Keeper opens the liquidation auction | [`14c12e68…7383`](https://stellar.expert/explorer/testnet/tx/14c12e68dfadebfd2892451f4d0be37e56229f50cff84a38a7ac4ebcb5b77383) |
| Our liquidator fills, repays, withdraws and redeems in one transaction (+107.25 tUSD) | [`34688292…4ec9`](https://stellar.expert/explorer/testnet/tx/34688292bbf31144b4273bb85d6364aa42bdb596cd3ea4769e02257b32b24ec9) |
| An unapproved outsider fills the same kind of auction: Blend accepts, the TBILL stays stuck | [`c3489abb…9931`](https://stellar.expert/explorer/testnet/tx/c3489abb19ce7af7fc9ee1d440f8304a7a30d453705daf88c68473926ac99931) |

![Stress test screen: the same NAV drop with and without issuer approval](docs/stress.png)

### Hourly proof

Every hour our server runs that same liquidation again and publishes it at
[overdose.pw/proof](https://overdose.pw/proof/): a fresh borrower posts 2,000 TBILL and
borrows 1,680 tUSD, the oracle admin writes the NAV down to $0.90, the keeper opens the
auction, and the liquidator fills, repays, withdraws and redeems in one transaction. Then
the NAV goes back to $1. The page lists every run with its transactions and the result
(also as [JSON](https://overdose.pw/proof/index.json)).

It runs on a **separate proof pool**: the same contracts deployed a second time with
[`services/scripts/deploy.js`](services/scripts/deploy.js), with their own oracle, Blend
pool, desk, liquidator, TBILL issuer and keys
([`deploy/proof-testnet.json`](deploy/proof-testnet.json)). Writing the NAV down every hour
on the app's pool would liquidate people trying the app. Runner:
[`services/scripts/proof.js`](services/scripts/proof.js); systemd units:
[`services/ops/tbill-proof.service`](services/ops/tbill-proof.service) and
[`.timer`](services/ops/tbill-proof.timer).

## What is real and what is mocked

| Real | Mocked or simplified |
|---|---|
| Blend v2 pool from the official testnet factory, audited pool code (hash-checked) | TBILL is our test asset with BENJI's flags, not a real fund share |
| Our three Soroban contracts, deployed and wired | tUSD is a test dollar, not USDC |
| Keeper, NAV publisher, TTL guard and faucet running 24/7 on a server | The NAV is a 4.5% business-day accrual, standing in for a fund administrator's feed |
| Liquidations, auctions, the issuer freeze: real testnet transactions | The redemption desk stands in for the issuer's redemption window |
| Backstop funded with real Blend testnet BLND/USDC (Blend's faucet) | One admin key; see [Centralization](#centralization) |

**Testnet rent.** In December 2026 testnet state sits close to its target size and rent
is near its peak: one day of rent for a contract's code costs more than a transaction may pay
at all (~429 XLM). A contract that extends its own storage then cannot be called. The TTL
guard (`services/src/ttl-guard.js`) keeps the shared storage of the pool and our contracts
above each contract's threshold, extending in steps under the fee cap, so no borrower or
liquidation pays that day of rent. A new borrower's first deposit still pays for their own
Blend position, about 180 test XLM today, which friendbot covers. Mainnet rent is at its floor.

## The problem: liquidating a permissioned fund

Blend lets anyone fill a liquidation auction. We reproduced on testnet what happens with a
permissioned fund ([deploy/e2e-run.md](deploy/e2e-run.md), "Before"): an outsider the issuer never approved
pays the borrower's debt and receives the TBILL collateral, and that collateral can never
leave the pool, because the token refuses to move to an unapproved holder. The outsider
can still borrow against it, so it ends up holding an economic position in a fund the
issuer never approved it for. And because approved liquidators are few, a NAV drop leaves
the pool full of positions nobody can clear: bad debt for lenders.

Our answer is a liquidator of last resort that the issuer approves. In one transaction it
fills the auction, repays the debt, withdraws the collateral and sells it back to the
redemption desk at NAV minus a fee, and it reverts unless the desk's payment covers what it
spent plus a profit floor. The same run ("After") shows it end to end: the keeper on our
server opened the auction and liquidated on its own.

Blend fills a liquidation without reading the price, so on this path the desk's refusal of
a stale NAV is the only freshness check, and the liquidator inherits it: no fresh NAV, no
redemption, no fill.

### Prices from the right place

A bounded RWA oracle is a known pattern, not our contribution. We need one because the
liquidation path is priced at the NAV: Blend sizes the auction with it and the desk pays by
it. In February 2026, YieldBlox lost about $10M when an RWA token was priced off a DEX. A
fund has one true price, its NAV, published by the fund. Our oracle takes only that NAV,
from a dedicated publisher key, and bounds what any key can do:

- at most +0.10% / -1% per update, and at most one update per 12 hours;
- a hard band (today $0.90–$1.10) that even an admin write-down cannot leave (the admin
  key can still change the band itself: see [Centralization](#centralization));
- a price older than 24 hours is not served at all, so Blend stops lending instead of
  lending on a stale NAV.

A stolen publisher key moves the price by at most +0.2% or -2% a day; a bigger move, such
as a genuine write-down, needs the admin key and stays inside the band.

## Will the issuer agree?

The product bypasses nothing. Every holder, every pool, the desk and the liquidator are
approved by the issuer through the token's own flags, and every issuer action still works:

- **Freeze the pool**: the keeper notices and puts the pool on ice (no new borrowing;
  repaying still works) and reactivates it when the issuer lifts the freeze. Recorded in
  [deploy/e2e-run.md](deploy/e2e-run.md), "Issuer freezes the pool".
- **Freeze a single borrower**: the borrower can no longer withdraw TBILL, but Blend still
  lets that borrower borrow and repay, and our liquidator can still liquidate the
  position. Honest caveat: freezing one holder does not stop that holder's borrowing.
- **Claw back**: the issuer can claw back from the pool's address, not from a single
  position inside it. Tokens clawed back from the pool leave a shortfall that falls on
  whoever withdraws TBILL last. Clawback should therefore be a coordinated action (freeze
  the pool, liquidate or unwind the position, then claw back), not a routine tool.

What the issuer gets is a pool it can approve without worrying about unapproved holders
ending up with its fund, prices it publishes itself, and a redemption path it controls.

## Security testing

Our testing targets what is new here: Blend's auction and liquidation logic and the path
that seizes permissioned collateral and redeems it, not oracle pricing. The differential
stands run the implementation against an exact reference and classify every divergence:
for the liquidator, a probe that sends Blend's real wasm the same requests; for the desk,
big-integer maths; for real auctions, the events of the mainnet chain itself. The oracle's
limits are checked by ordinary unit tests (last two rows). Every claim below has a test
that reproduces it; a hypothesis without one does not count as a finding. All of them run
with `cargo test --release` (`FUZZ_SEED` and `FUZZ_CASES` change the random runs).

Each failure is classified as one of three, and they are never mixed:

- **Theft of funds**: money ends up where it should not, such as a liquidator paid for an
  unprofitable fill, a desk paying more than NAV, or a lender getting back less than it put
  in beyond one unit of rounding.
- **Transaction reverts** (liveness): nothing moves, but something that should go through
  does not, such as a profitable liquidation refused or an honest deposit rejected. Funds
  are safe; the cost is delay and, in a liquidation, possible bad debt.
- **Griefing**: a revert that happens only because a third party acted first.

| Stand | What it does | Result |
|---|---|---|
| Liquidator differential fuzz (`liquidator/src/test/fuzz.rs`) | Each point builds the same world twice: an approved probe sends Blend the liquidator's own requests to measure the true spend and seizure, then the liquidator runs. A third of the points put the profit floor at the true profit ±2 units; others let a third party act first (dollars or fund donated to the liquidator, a competing partial fill, a holder draining the desk) | No theft, no wrongly refused fill, no griefing in 800 points (160 in the default run). Mutants that drop the profit floor or round it down are caught. |
| Real mainnet auctions (`liquidator/src/test/mainnet_replay.rs`) | A fork of Blend's FixedV2 pool at ledger 65827839, mid XLM liquidation cascade (2026-12-04). The 12 fills of auctions open then are applied in chain order, at their real ledgers, by their real fillers; then our liquidator takes each auction in place of the real filler | The fork reproduces every real fill to the unit. Our liquidator fills the 5 USDC/XLM auctions with exactly the spend and seizure the events imply, at a profit; it refuses the 7 with a EURC debt (`UnsupportedAuction`: transaction reverts, as designed for a one-dollar-token desk). |
| Desk differential fuzz (`redemption-desk/src/fuzz.rs`) | 600 random token, oracle and dollar decimals (0–18), NAVs, fees and amounts against exact big-integer maths | **Found and fixed: transaction reverts.** The i128 intermediate overflowed long before the payout: with an 18-decimal token and a 14-decimal oracle (Reflector's) the desk refused anything above ~1.7e-16 tokens. Now exact in 256 bits; it refuses only payouts that do not fit in an i128. Never theft: every quote that went through was the exact floor. The deployed desk (7/7/7 decimals) refused only above 1.7e13 TBILL, so it was never affected and was not redeployed. |
| Blend near-zero supply (`liquidator/src/test/blend_dust.rs`) | The Hundred / Sonne / empty-market class on a fresh, empty reserve: one-unit first deposit plus a 100k donation, a donation before the first deposit, borrowing against the donated share, 120 random dust loops with the share price first raised ~4x by years of interest | No theft. Blend's `gulp` books a donation as backstop credit, so the share price never moves; the victim loses at most one unit, the attacker never ends ahead, every lender can leave. |
| Oracle key limits (`nav-oracle/src/test.rs`) | A stolen publisher key, walking the price for a day; a stolen admin key | Publisher key: at most +0.2% / -2% a day. **Admin key: theft-capable, open**: `set_feed` widens the band and `admin_set_nav` then marks any NAV (`tbill_admin_key_can_move_the_band_and_then_the_price`). See [Centralization](#centralization). |
| Stale but re-signed NAV (`nav-oracle`, `services/test/logic.test.js`) | Friday's NAV re-signed over the weekend while the fund's value moved | Accepted by the oracle, which cannot know; that is an assumption, below. The Monday catch-up is capped at -1%, and a publisher whose source shows a larger move halts instead of re-signing. |

The liquidator's reverts by design: an auction with assets other than TBILL and the
dollar token (`UnsupportedAuction`), a fill the desk would not pay for with profit
(`NotProfitable`), a desk that is paused or out of quota (`RedeemFailed`), a stale NAV.
None of them moves money; each leaves the auction to someone else and to the keeper's
next try, and the keeper alerts on the ones that need a person.

### Assumption: NAV is flat between strikes

A money-market fund strikes its NAV once per business day. On weekends and holidays the
publisher re-signs the last NAV so the price stays fresh, and the oracle treats the fund
as worth exactly that until the next strike. If the fund's real value moved in between,
for example a holding defaulted on Saturday, the pool keeps lending at Friday's NAV until
Monday. What bounds this: a re-signed price still expires 24 hours after it was signed;
the publisher halts instead of re-signing if its source shows a move beyond the caps; and
on Monday the publisher can move the price by at most -1%, so a larger loss needs the
admin's write-down. For a T-bill fund at 4.5% a weekend is worth about 2.5 bps of accrual.

### Centralization

On testnet one key, `deployer`, is the admin of the NAV oracle, the desk and the Blend
pool, and the owner of the liquidator. That key alone can:

- reprice any asset at once (`set_feed` to move the band, then `admin_set_nav`), and with
  it let a borrower take out far more than the collateral is worth;
- withdraw the desk's dollars and the liquidator's inventory;
- change the pool's status and parameters (Blend queues reserve changes for a week, but
  `update_pool` and `set_status` take effect at once).

The publisher, keeper and pool-guard keys on the server cannot do any of this. For
production we propose:

- **Separate holders**: the issuer administers the oracle and the desk, the operator owns
  the liquidator, the pool admin is a third party.
- **Multisig**: each admin a Stellar account with several signers and a threshold above
  one (`set-options`), which needs no contract change.
- **Timelock** on `set_feed` and on upward `admin_set_nav` moves (queue, wait 48 hours,
  execute, visible on chain), while downward write-downs stay immediate: a delay there
  would leave lenders exposed to a loss everyone already knows about.

## Market

- About $4–5B of tokenized funds live on Stellar (Token Terminal, December 2026). BENJI on
  Stellar alone is about $1.16B, and today no BENJI sits in any Soroban contract.
- The pattern already works on Ethereum: Flux Finance (Ondo; only approved liquidators;
  about $35M in loans) and Aave Horizon (about $117M in loans). We bring it to Stellar, for
  tokens with freeze and clawback.
- On Stellar, Templar lends against open (unpermissioned) RWA tokens; BENJI support is
  only planned there.
- Who lends: at our parameters lenders earn about 4.3% at the target 80% utilization and
  less below it, against the fund's ~4.5%. That is no better than holding the fund, so the
  pool is for dollar holders who cannot or may not hold the fund themselves. Borrowers pay
  about 6% at the target utilization, more than the fund yields: the pool is for liquidity
  against a fund position, not for a yield carry trade.

## How it works

```
              NAV publisher (fund) ──set_nav──▶ NAV oracle (SEP-40) ◀── price ── Blend v2 pool
                                                      │                         ▲    │
                                                      │ NAV                     │    │ auction
  borrower ── TBILL collateral, tUSD loans ───────────┼─────────────────────────┘    │
                                                      ▼                              ▼
                     redemption desk ◀── TBILL ── liquidator of last resort ◀── keeper bot
                     (pays NAV − fee)  ── tUSD ──▶ (approved by the issuer)     (opens auctions,
                                                                                 liquidates,
                                                                                 ices the pool
                                                                                 on a freeze)
```

| Part | Where | What it guarantees |
|---|---|---|
| NAV oracle | `contracts/nav-oracle` | SEP-40 as Blend reads it; per-update caps, update interval, absolute band, 24 h staleness; separate publisher and admin keys |
| Redemption desk | `contracts/redemption-desk` | stands in for the issuer's redemption window: pays NAV × (1 − fee), rounding for the desk; refuses without a fresh NAV; payout limits per window, with a separate quota for the liquidator so holders cannot drain the desk and block liquidations |
| Liquidator | `contracts/liquidator` | fills + repays + withdraws + redeems in one transaction; profit measured from real balance changes, reverts otherwise; fixed pool, tokens and desk; also clears auctions after Blend's bid has decayed to zero (400+ blocks) and lots that include dollar collateral |
| Keeper | `services/src/keeper.js` | finds every borrower (pages the RPC's event windows), opens the smallest auction Blend accepts, liquidates when the simulation passes, deletes and reopens stuck auctions, ices the pool on an issuer freeze, alerts |
| Publisher | `services/src/publisher.js` | publishes the NAV within the caps and re-attests it every 12 h; on a move beyond the caps it stops and alerts instead of clamping |
| Faucet | `services/src/faucet.js` | testnet only: plays the issuer, approves an address and sends 1,000 TBILL and 2,000 tUSD; per-address, per-IP and daily limits; never re-approves an address the issuer revoked |
| App | `app/` | borrower, lender, issuer and stress-test screens; Freighter or a throwaway test key |

Pool parameters (`deploy/pool.json`): TBILL is collateral only (collateral factor 0.9,
cannot be borrowed); tUSD is borrowed (liability factor 0.95). A position is liquidated at
85.5% loan-to-value, and the NAV must fall a further 14.5% before it is insolvent.

## Limits and what is not done

- Testnet only. TBILL and tUSD are test tokens; the NAV source is a 4.5% business-day
  accrual standing in for a fund administrator's NAV.
- The redemption desk stands in for the issuer's real redemption window.
- One key (`deployer`) administers the oracle, desk, pool and liquidator; see
  [Centralization](#centralization) for what it can do and the proposed fix.
- Real BENJI pays its yield as new shares. Shares credited to the pool's address would go
  to Blend's backstop (`gulp`), not to borrowers; a production version needs the issuer to
  credit them to the depositors.

## Repository

```
contracts/   nav-oracle, redemption-desk, liquidator (Soroban, soroban-sdk 30)
services/    publisher, keeper, faucet, deploy and e2e scripts, systemd units
app/         React + Vite front end
deploy/      pool, feed and desk parameters; testnet addresses; the recorded e2e run
docs/        screenshots
AGENTS.md    layout, build and test commands for coding agents
```

## License

MIT, see [LICENSE](LICENSE). Blend's contracts in `contracts/liquidator/testdata/blend` are
MIT as well and are used only in tests; sources and hashes are listed in that folder.
