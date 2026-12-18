# Overdose

Borrow dollars against a tokenized money-market fund on [Blend v2](https://blend.capital),
without breaking the rules of the fund's issuer.

**Live on Stellar testnet: [overdose.pw](https://overdose.pw)**. The faucet there gives you
issuer approval, TBILL and tUSD, so you can borrow within a minute.

Tokenized funds such as Franklin Templeton's BENJI are permissioned Stellar assets: the
issuer approves every holder (`AUTH_REQUIRED`), can freeze a holder (`REVOCABLE`) and can
take tokens back (`CLAWBACK`). A lending pool has to respect that, or it quietly breaks.
Overdose is the layer that makes Blend safe for such collateral: a NAV oracle that
cannot be pushed around, a redemption desk, a liquidator the issuer approves, and the
keeper that runs them, all deployed and exercised on testnet.

## Security first

Two failures shaped the design.

**Prices from the wrong place.** In February 2026, YieldBlox lost about $10M when an RWA
token was priced off a DEX. A fund has one true price, its NAV, published by the fund. Our
oracle takes only that NAV, from a dedicated publisher key, and bounds what any key can do:

- at most +0.10% / -1% per update, and at most one update per 12 hours;
- a hard band (today $0.90–$1.10) that even an admin write-down cannot leave (the admin
  key can still change the band itself: see [Centralization](#centralization));
- a price older than 24 hours is not served at all, so Blend stops lending instead of
  lending on a stale NAV.

A stolen publisher key moves the price by at most +0.2% or -2% a day; a bigger move, such
as a genuine write-down, needs the admin key and stays inside the band.

**The stuck liquidator.** Blend lets anyone fill a liquidation auction. We reproduced on
testnet what happens with a permissioned fund
([deploy/e2e-run.md](deploy/e2e-run.md), "Before"): an outsider the issuer never approved
pays the borrower's debt and receives the TBILL collateral, and that collateral can never
leave the pool, because the token refuses to move to an unapproved holder. The outsider
can still borrow against it, so it ends up holding an economic position in a fund the
issuer never approved it for. And because approved liquidators are few, a NAV drop leaves
the pool full of positions nobody can clear: bad debt for lenders.

Our answer is a liquidator of last resort that the issuer approves. In one transaction it
fills the auction, repays the debt, withdraws the collateral and sells it back to the
redemption desk at NAV minus a fee, and it reverts unless the desk's payment covers what it
spent plus a profit floor. The same run ("After") shows it end to end: the keeper opened
the auction and liquidated on its own.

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

Every claim below has a test that reproduces it on the real Blend wasm; a hypothesis
without one does not count as a finding. All of them run with `cargo test --release`
(`FUZZ_SEED` and `FUZZ_CASES` change the random runs).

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
| Desk differential fuzz (`redemption-desk/src/fuzz.rs`) | 600 random token, oracle and dollar decimals (0–18), NAVs, fees and amounts against exact big-integer maths | **Found and fixed: transaction reverts.** The i128 intermediate overflowed long before the payout: with an 18-decimal token and a 14-decimal oracle (Reflector's) the desk refused anything above ~1.7e-16 tokens. Now exact in 256 bits; it refuses only payouts that do not fit in an i128. Never theft: every quote that went through was the exact floor. The deployed desk (7/7/7 decimals) refused only above 1.7e13 TBILL, so it was never affected and was not redeployed. |
| Liquidator differential fuzz (`liquidator/src/test/fuzz.rs`) | Each point builds the same world twice: an approved probe sends Blend the liquidator's own requests to measure the true spend and seizure, then the liquidator runs. A third of the points put the profit floor at the true profit ±2 units; others let a third party act first (dollars or fund donated to the liquidator, a competing partial fill, a holder draining the desk) | No theft, no wrongly refused fill, no griefing in 800 points (160 in the default run). Mutants that drop the profit floor or round it down are caught. |
| Blend near-zero supply (`liquidator/src/test/blend_dust.rs`) | The Hundred / Sonne / empty-market class on a fresh, empty reserve: one-unit first deposit plus a 100k donation, a donation before the first deposit, borrowing against the donated share, 120 random dust loops with the share price first raised ~4x by years of interest | No theft. Blend's `gulp` books a donation as backstop credit, so the share price never moves; the victim loses at most one unit, the attacker never ends ahead, every lender can leave. |
| Real mainnet auctions (`liquidator/src/test/mainnet_replay.rs`) | A fork of Blend's FixedV2 pool at ledger 65827839, mid XLM liquidation cascade (2026-12-04). The 12 fills of auctions open then are applied in chain order, at their real ledgers, by their real fillers; then our liquidator takes each auction in place of the real filler | The fork reproduces every real fill to the unit. Our liquidator fills the 5 USDC/XLM auctions with exactly the spend and seizure the events imply, at a profit; it refuses the 7 with a EURC debt (`UnsupportedAuction`: transaction reverts, as designed for a one-dollar-token desk). |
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

## Try it

Everything runs against the contracts already deployed on testnet
(`deploy/testnet.json`). Requirements: Node 22.12+ (`.nvmrc`); for the contracts, Rust and
the [Stellar CLI](https://developers.stellar.org/docs/tools/cli).

```sh
cd app && npm ci && npm run dev          # http://localhost:5173
```

Connect Freighter (Testnet) or click "Use a test key". Test TBILL comes from the faucet,
because only the issuer can approve a TBILL holder. The faucet holds the issuer's testnet
keys, so it runs on our server, not on your machine: start the app with
`VITE_FAUCET_URL=<faucet address>` to use it. Without the faucet you can still read the
pool, open the issuer view and replay the recorded stress test.

```sh
cargo test                               # 90 contract tests, including Blend's real wasm
stellar contract build
cd services && npm ci && npm test        # keeper, publisher, faucet logic
```

`services/README.md` covers deploying your own copy (`npm run deploy` creates every key it
needs in your Stellar CLI and reconciles testnet), the end-to-end run, and running the
services 24/7.

## Evidence on testnet

[deploy/e2e-run.md](deploy/e2e-run.md) lists every transaction of the last end-to-end run
with links to stellar.expert: the liquidation by our keeper, the outsider whose collateral
is stuck, and the issuer freeze with the pool on ice. The app's stress-test screen shows
the same run.

| Contract | Address |
|---|---|
| Blend pool | `CCABJ4CBJD7V5XHYVYWATH5LBR7VSI2RPCUWF5CXKXUDM5YXMEFTU2OJ` |
| NAV oracle | `CDP74WDX22RWC2SLWBACGG5ZRU6K6MWG4RCC25S3LITVPJKJYMT75VNE` |
| Redemption desk | `CC4LYUCSYSHADMJQJCSYLZ4AOYAQZKW36NM5DAZIFZSU6NCR5A46FQZY` |
| Liquidator | `CDBARHC2K4HTPLSVOO3WVJ47XFNFTMRYBJK67WMWILIV4YFAT73CPWZA` |

The pool was created by Blend's official v2 testnet factory; the deploy script checks that
its code hash equals the Blend build our integration tests run against
(`contracts/liquidator/testdata/blend`).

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
```

Blend's contracts in `contracts/liquidator/testdata/blend` are used only for tests; their
sources and licenses are listed in that folder's README.
