# T-bill lending on Stellar

Borrow dollars against a tokenized money-market fund on [Blend v2](https://blend.capital),
without breaking the rules of the fund's issuer.

Tokenized funds such as Franklin Templeton's BENJI are permissioned Stellar assets: the
issuer approves every holder (`AUTH_REQUIRED`), can freeze a holder (`REVOCABLE`) and can
take tokens back (`CLAWBACK`). A lending pool has to respect that, or it quietly breaks.
This project is the layer that makes Blend safe for such collateral: a NAV oracle that
cannot be pushed around, a redemption desk, a liquidator the issuer approves, and the
keeper that runs them, all deployed and exercised on testnet.

## Security first

Two failures shaped the design.

**Prices from the wrong place.** In February 2026, YieldBlox lost about $10M when an RWA
token was priced off a DEX. A fund has one true price, its NAV, published by the fund. Our
oracle takes only that NAV, from a dedicated publisher key, and bounds what any key can do:

- at most +0.10% / -1% per update, and at most one update per 12 hours;
- a hard band (today $0.90–$1.10) that even the admin cannot leave;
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
- One key (`deployer`) administers the oracle, desk and liquidator; in production these
  would be the issuer's and the operator's separate multisigs, with a timelock on oracle
  changes.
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
