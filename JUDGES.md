# For judges

Overdose lets you borrow dollars against a tokenized T‑bill fund on Stellar through Blend v2,
without breaking the issuer's rules. The new part is the **liquidation path**. Blend lets
anyone fill a liquidation, but a fund token like BENJI only moves to accounts the issuer
approved. We reproduced on testnet an outsider repaying a loan and ending up with **750 TBILL
it can never withdraw**. Our issuer‑approved liquidator clears the same kind of position in
one transaction, and on testnet it did so at **+107.25 tUSD profit with no bad debt**.

Videos: [demo, 2 min](https://youtu.be/GuvhUxZBxXc) · [technical walkthrough, 3 min](https://youtu.be/sP6B-XkoBHY).

This page is the short way through. Every claim links to a transaction, a test or a line of
code. Where something is weak or mocked, it says so.

## Where to look, by criterion

| Criterion | Look at |
|---|---|
| **Working product (30)** | [overdose.pw](https://overdose.pw), **Run the demo**: a loan in four real transactions, no wallet needed. [overdose.pw/proof](https://overdose.pw/proof/): every hour our server runs one full liquidation on testnet (borrow, NAV down, keeper auction, liquidate + redeem in one transaction) and lists every transaction. |
| **Innovation (25)** | The issuer‑approved liquidator of last resort ([`contracts/liquidator`](contracts/liquidator/src/lib.rs)) and the before/after on testnet: an outsider stuck with 750 TBILL vs. our one‑transaction clear ([e2e run](deploy/e2e-run.md)). |
| **Market fit (25)** | [Self‑assessment](#selfassessment-against-the-criteria) and [README, Market](README.md#market): $4–5B of tokenized funds on Stellar, none of it in a Soroban lending pool. |
| **Code quality (20)** | 101 contract tests against Blend's real pool wasm, differential fuzzing, a replay of real mainnet auctions ([README, Security testing](README.md#security-testing)); CI checks that the testnet contracts are this code. |

## Check it in 5 minutes

1. **Use it (1 min).** Open [overdose.pw](https://overdose.pw) and press **Run the demo**.
   With a throwaway test key (or your Freighter on Testnet) it adds the trustlines, has the
   faucet approve you as the issuer would and send 1,000 TBILL, deposits it and borrows
   500 tUSD: four real transactions, each linked as it lands, in about 40 seconds. Below
   it you see your health, your liquidation price and a one‑transaction exit, and a
   **Running now** strip: the NAV's age on chain and the last heartbeat of the publisher,
   the keeper and the storage guard on our server.
   Your first deposit pays about 180 test XLM of rent for your own Blend position, because
   testnet rent is near its peak (see [README, testnet rent](README.md#what-is-real-and-what-is-mocked)).
   The test key is funded by friendbot with 10,000 XLM.
2. **See the problem and the fix (1 min).** On **Stress test**, the same NAV drop is shown
   twice with real transactions: an unapproved outsider gets stuck, and our liquidator
   clears it. Each hash opens on stellar.expert.
3. **Confirm the system is live yourself (1 min).** The NAV is re‑signed every 12 hours by
   our publisher, and Blend refuses a price older than 24 hours, so a fresh price means the
   publisher is running (the heartbeats are also at
   [overdose.pw/api/health](https://overdose.pw/api/health)):

   ```sh
   stellar keys generate judge --network testnet --fund
   stellar contract invoke --network testnet --source-account judge --send=no \
     --id CDP74WDX22RWC2SLWBACGG5ZRU6K6MWG4RCC25S3LITVPJKJYMT75VNE \
     -- lastprice --asset '{"Stellar":"CAW6DKGMGPP3WGOPNOF7GZLACHQGQTWQOBZE3FNUOMRI6QK3EQ2XCMCI"}'
   # {"price":"10004931","timestamp":...}  <- 7 decimals, timestamp within the last 24 h
   ```
4. **Run the tests (1 min to start).** `cargo test` (101 contract tests, against Blend's
   real pool wasm) and `cd services && npm ci && npm test` (34 tests). The same runs in
   [CI](https://github.com/EternalZaeron/overdose/actions/workflows/ci.yml) on every push.

## Claims and evidence

| Claim | Evidence |
|---|---|
| An unapproved liquidator repays the debt and cannot take the collateral out | Testnet fill [`c3489abb…9931`](https://stellar.expert/explorer/testnet/tx/c3489abb19ce7af7fc9ee1d440f8304a7a30d453705daf88c68473926ac99931); its withdrawal refused with `BalanceDeauthorizedError` ([e2e run, "Before"](deploy/e2e-run.md#before-an-outsider-without-the-issuers-authorization)) |
| Our liquidator fills, repays, withdraws and redeems in one transaction, and reverts unless it profits | Testnet [`34688292…4ec9`](https://stellar.expert/explorer/testnet/tx/34688292bbf31144b4273bb85d6364aa42bdb596cd3ea4769e02257b32b24ec9): spent 8,400.00 tUSD, seized 9,500 TBILL, desk paid 8,507.25. Profit is measured from real balance changes: [`liquidator/src/lib.rs:234-289`](contracts/liquidator/src/lib.rs#L234-L289) |
| The keeper on our server opened and liquidated that auction by itself | Auction [`14c12e68…7383`](https://stellar.expert/explorer/testnet/tx/14c12e68dfadebfd2892451f4d0be37e56229f50cff84a38a7ac4ebcb5b77383) sent by the keeper's operator key; [`services/src/keeper.js`](services/src/keeper.js) |
| No theft, no wrongly refused fill, no griefing on the liquidation path | Differential fuzz against Blend's real wasm, 800 points: [`liquidator/src/test/fuzz.rs`](contracts/liquidator/src/test/fuzz.rs) |
| It works on real Blend auctions, not only on ours | Fork of mainnet FixedV2 mid cascade (2026‑12‑04): 12 real fills reproduced to the unit, then our liquidator takes the 5 USDC/XLM auctions: [`liquidator/src/test/mainnet_replay.rs`](contracts/liquidator/src/test/mainnet_replay.rs) |
| The desk refuses to pay without a fresh NAV, which makes it the freshness check on the liquidation path (Blend fills without reading a price) | [`redemption-desk/src/lib.rs:357-359`](contracts/redemption-desk/src/lib.rs#L357-L359) (`NoPrice`) |
| Holders cannot drain the desk and block liquidations | Separate liquidator quota: [`redemption-desk/src/lib.rs:332`](contracts/redemption-desk/src/lib.rs#L332) |
| A stolen publisher key moves the NAV by at most +0.2% / −2% a day | [`nav-oracle/src/test.rs`](contracts/nav-oracle/src/test.rs) `walk_speed_is_bounded`; caps validated at [`nav-oracle/src/lib.rs:401-407`](contracts/nav-oracle/src/lib.rs#L401-L407) |
| An issuer freeze of the pool stops borrowing, and repaying still works | Freeze [`b559b586…`](https://stellar.expert/explorer/testnet/tx/b559b5864fb7e566879f769a24c0def2909e152c499c1e257a96fee1b7682be1) → keeper ices the pool [`24ba4373…`](https://stellar.expert/explorer/testnet/tx/24ba43734205572c6b6c08c619aef77bd6c78f7542e904bb97fe65fb6c5fc570) → repay while frozen [`bd934a98…`](https://stellar.expert/explorer/testnet/tx/bd934a98833d7dd98623092f6431dcdb83474e60d2da6951635a4a6561dcb1d0) |
| A near‑empty Blend reserve cannot be inflated by a donation | [`liquidator/src/test/blend_dust.rs`](contracts/liquidator/src/test/blend_dust.rs) |
| The contracts on testnet are the code in this repository | `scripts/verify-deployed.sh` builds each one and compares its SHA-256 with the wasm at its testnet address; CI runs it daily on a macOS runner, the host the deployed wasm was built on, and on demand ([hashes in the README](README.md#deployed-on-testnet)) |
| The pool is Blend's audited code, not a fork | Created by Blend's official v2 testnet factory; the deploy script checks its code hash against the tested build ([`deploy/testnet.json`](deploy/testnet.json), `poolWasmSha256`) |

## Self‑assessment against the criteria

**Working product (30).** Live on testnet with three contracts and a Blend pool from the
official factory. Four services run 24/7 under systemd with alerts: NAV publisher, keeper,
TTL guard and faucet. A judge goes from nothing to a loan with one click and no wallet, in under a minute.
The full borrower, lender, issuer and stress‑test flows are in the app.
*Weak spots:* testnet only, TBILL and tUSD are test tokens, and the redemption desk stands in
for the issuer's real redemption window.

**Innovation (25).** No permissioned‑collateral liquidation exists on Stellar today. An
issuer‑approved liquidator of last resort does fill, repay, withdraw and redeem atomically
with a measured profit floor, and the keeper finds the smallest auction Blend accepts. That
combination is ours, and so is the finding that the desk is the only price check on Blend's
liquidation path.
*Not ours:* the bounded NAV oracle is a known pattern. We built it because the liquidation
path needs it, and we do not present it as the contribution.

**Market fit (25).** About $4–5B of tokenized funds live on Stellar, BENJI alone about
$1.16B, and none of it sits in a Soroban lending contract. The design already works on
Ethereum (Flux Finance, Aave Horizon). The product is built for the issuer to approve: every
holder is one it approved, and a freeze stops the pool.
*Open:* an issuer still has to approve a pool, and lenders earn about the fund's yield, so
the lenders are dollar holders who cannot hold the fund themselves.

**Code quality (20).** 101 contract tests and 34 service tests. Differential fuzzing of the
liquidator against Blend's real wasm and of the desk against exact big‑integer maths. A
replay of real mainnet auctions. Every security result is classified as theft, revert or
griefing, never mixed ([README, security testing](README.md#security-testing)). One bug was
found and fixed (desk overflow, revert only).
*Open, and disclosed:* one admin key administers the oracle, desk, pool and liquidator.
The README's [Centralization](README.md#centralization) section says what it can do and
proposes a multisig and timelock.

## What runs where

| Part | Code | Live |
|---|---|---|
| NAV oracle, redemption desk, liquidator | [`contracts/`](contracts) | testnet, addresses in [`deploy/testnet.json`](deploy/testnet.json) |
| Keeper, publisher, TTL guard, faucet | [`services/src`](services/src) | systemd on our server ([`services/ops`](services/ops)) |
| App | [`app/`](app) | [overdose.pw](https://overdose.pw) |
| Recorded end‑to‑end run | [`deploy/e2e-run.md`](deploy/e2e-run.md) | every transaction linked |
