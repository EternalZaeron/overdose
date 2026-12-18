// Blend writes 7-decimal fractions as 0_8000000; its generated clients take many args.
#![allow(clippy::zero_prefixed_literal, clippy::too_many_arguments)]
//! Integration tests: our liquidator, NAV oracle and redemption desk against the real
//! Blend v2 pool, backstop and pool factory (testnet wasm, see testdata/blend/README.md).
//!
//! Scenario, as on testnet: TBILL is a permissioned fund (AUTH_REQUIRED, REVOCABLE,
//! CLAWBACK). Alice borrows tUSD against TBILL, the NAV is written down, her position
//! becomes liquidatable and a liquidation auction starts.

extern crate std;

use super::*;
use nav_oracle::{FeedKind, NavConfig, NavOracle, NavOracleClient};
use redemption_desk::{DeskConfig, RedemptionDesk, RedemptionDeskClient};
use soroban_sdk::{
    testutils::{
        Address as _, BytesN as _, EnvTestConfig, IssuerFlags, Ledger, MockAuth, MockAuthInvoke,
    },
    token::StellarAssetClient,
    BytesN, String,
};
use std::vec::Vec as StdVec;

mod blend {
    pub mod pool {
        soroban_sdk::contractimport!(file = "testdata/blend/pool.wasm");
    }
    pub mod backstop {
        soroban_sdk::contractimport!(file = "testdata/blend/backstop.wasm");
    }
    pub mod factory {
        soroban_sdk::contractimport!(file = "testdata/blend/pool_factory.wasm");
    }
    pub mod comet {
        soroban_sdk::contractimport!(file = "testdata/blend/comet.wasm");
    }
    pub mod emitter {
        soroban_sdk::contractimport!(file = "testdata/blend/emitter.wasm");
    }
}
use blend::pool::{Client as BlendPool, Request as BlendRequest, ReserveConfig};

const ONE: i128 = 1_0000000;
const HOUR: u64 = 3_600;
const DAY: u64 = 24 * HOUR;
const START: u64 = 1_797_609_600; // Friday 2026-12-18 16:00 UTC
const NAV_START: i128 = ONE; // $1.00
const NAV_WRITTEN_DOWN: i128 = ONE * 90 / 100; // $0.90, the oracle's lower bound

// ----- deployment configs (deploy/*.json): the tests run the exact values we deploy -----

fn json(text: &str) -> serde_json::Value {
    serde_json::from_str(text).unwrap()
}
fn i(v: &serde_json::Value) -> i128 {
    v.as_str().expect("i128 as string").parse().unwrap()
}
fn u(v: &serde_json::Value) -> u32 {
    v.as_u64().unwrap() as u32
}

fn feed_cfg(text: &str) -> NavConfig {
    let j = json(text);
    NavConfig {
        kind: if j["kind"] == "Fixed" {
            FeedKind::Fixed
        } else {
            FeedKind::Nav
        },
        min_price: i(&j["min_price"]),
        max_price: i(&j["max_price"]),
        up_cap_bps: i(&j["up_cap_bps"]),
        down_cap_bps: i(&j["down_cap_bps"]),
        min_interval: j["min_interval"].as_u64().unwrap(),
        max_age: j["max_age"].as_u64().unwrap(),
        fixed_price: i(&j["fixed_price"]),
    }
}
fn tbill_feed() -> NavConfig {
    feed_cfg(include_str!("../../../deploy/tbill-feed.json"))
}
fn usd_feed() -> NavConfig {
    feed_cfg(include_str!("../../../deploy/usd-feed.json"))
}
fn pool_json() -> serde_json::Value {
    json(include_str!("../../../deploy/pool.json"))
}
fn reserve_cfg(asset: &str) -> ReserveConfig {
    let p = pool_json();
    let r = p["reserves"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["asset"] == asset)
        .unwrap();
    ReserveConfig {
        index: u(&r["index"]),
        decimals: u(&r["decimals"]),
        c_factor: u(&r["c_factor"]),
        l_factor: u(&r["l_factor"]),
        util: u(&r["util"]),
        max_util: u(&r["max_util"]),
        r_base: u(&r["r_base"]),
        r_one: u(&r["r_one"]),
        r_two: u(&r["r_two"]),
        r_three: u(&r["r_three"]),
        reactivity: u(&r["reactivity"]),
        supply_cap: i(&r["supply_cap"]),
        enabled: r["enabled"].as_bool().unwrap(),
    }
}
fn desk_cfg() -> DeskConfig {
    let j = json(include_str!("../../../deploy/desk.json"));
    DeskConfig {
        fee_bps: u(&j["fee_bps"]),
        window: j["window"].as_u64().unwrap(),
        window_cap: i(&j["window_cap"]),
        liquidator_cap: i(&j["liquidator_cap"]),
    }
}
fn min_profit_bps() -> u32 {
    u(&json(include_str!("../../../deploy/liquidator.json"))["min_profit_bps"])
}

/// What the scenario puts in place before the NAV write-down.
#[derive(Clone)]
struct Scenario {
    nav: i128,
    nav_after: i128,
    collateral: i128,
    borrow: i128,
    lender_supply: i128,
    desk_liquidity: i128,
    liquidator_inventory: i128,
    /// tUSD Alice also posts as collateral (c_factor 0: it adds no borrowing power).
    alice_usd_collateral: i128,
}

impl Default for Scenario {
    fn default() -> Self {
        Scenario {
            nav: NAV_START,
            nav_after: NAV_WRITTEN_DOWN,
            collateral: 10_000 * ONE,
            borrow: 8_400 * ONE,
            lender_supply: 100_000 * ONE,
            desk_liquidity: 100_000 * ONE,
            liquidator_inventory: 20_000 * ONE,
            alice_usd_collateral: 0,
        }
    }
}

struct T {
    e: Env,
    pool: BlendPool<'static>,
    oracle: NavOracleClient<'static>,
    desk: RedemptionDeskClient<'static>,
    liq: LiquidatorClient<'static>,
    tbill: TokenClient<'static>,
    tbill_admin: StellarAssetClient<'static>,
    usd: TokenClient<'static>,
    owner: Address,
    operator: Address,
    alice: Address,
    /// Percent of Alice's position the auction covers.
    auction_pct: u32,
}

/// Everything up to an open liquidation auction on Alice, started at the current ledger.
fn setup() -> T {
    setup_with(Scenario::default())
}

fn setup_with(sc: Scenario) -> T {
    try_setup_with(sc).expect("Blend accepts an auction")
}

/// `setup_with`, or None when Blend accepts no auction on Alice.
fn try_setup_with(sc: Scenario) -> Option<T> {
    // No JSON snapshots: each would hold the whole Blend deployment (~10k lines).
    let e = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.cost_estimate().budget().reset_unlimited();
    e.mock_all_auths();
    e.ledger().with_mut(|l| {
        l.timestamp = START;
        l.sequence_number = 1_000;
        l.min_persistent_entry_ttl = 500_000;
        l.min_temp_entry_ttl = 500_000;
        l.max_entry_ttl = 9_999_999;
    });
    let admin = Address::generate(&e);
    let whale = Address::generate(&e);

    // --- Blend infrastructure: BLND, USDC, comet LP, emitter, backstop, factory ---
    let blnd = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let usdc = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let blnd_sac = StellarAssetClient::new(&e, &blnd);
    let usdc_sac = StellarAssetClient::new(&e, &usdc);

    let comet_id = e.register(blend::comet::WASM, ());
    let comet = blend::comet::Client::new(&e, &comet_id);
    blnd_sac.mint(&admin, &(1_000 * ONE));
    usdc_sac.mint(&admin, &(25 * ONE));
    comet.init(
        &admin,
        &vec![&e, blnd.clone(), usdc.clone()],
        &vec![&e, 0_8000000, 0_2000000],
        &vec![&e, 1_000 * ONE, 25 * ONE],
        &0_0030000,
    );

    let backstop_id = Address::generate(&e);
    let factory_id = Address::generate(&e);
    let emitter_id = e.register(blend::emitter::WASM, ());
    blnd_sac.set_admin(&emitter_id);
    blend::emitter::Client::new(&e, &emitter_id).initialize(&blnd, &backstop_id, &comet_id);
    e.register_at(
        &backstop_id,
        blend::backstop::WASM,
        (
            comet_id.clone(),
            emitter_id,
            blnd.clone(),
            usdc.clone(),
            factory_id.clone(),
            soroban_sdk::Vec::<(Address, i128)>::new(&e),
        ),
    );
    let backstop = blend::backstop::Client::new(&e, &backstop_id);
    let pool_hash = e.deployer().upload_contract_wasm(blend::pool::WASM);
    e.register_at(
        &factory_id,
        blend::factory::WASM,
        (blend::factory::PoolInitMeta {
            backstop: backstop_id.clone(),
            pool_hash,
            blnd_id: blnd.clone(),
        },),
    );

    // --- our assets: permissioned TBILL and a plain test dollar ---
    let tbill_sac = e.register_stellar_asset_contract_v2(Address::generate(&e));
    let issuer = tbill_sac.issuer();
    issuer.set_flag(IssuerFlags::RequiredFlag);
    issuer.set_flag(IssuerFlags::RevocableFlag);
    issuer.set_flag(IssuerFlags::ClawbackEnabledFlag);
    let tbill = tbill_sac.address();
    let usd = e
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    let usd_sac = StellarAssetClient::new(&e, &usd);
    let tbill_admin = StellarAssetClient::new(&e, &tbill);

    // --- our NAV oracle is the pool's oracle ---
    let oracle_id = e.register(
        NavOracle,
        (
            admin.clone(),
            Address::generate(&e),
            nav_oracle::Asset::Stellar(usd.clone()),
            7u32,
            300u32,
        ),
    );
    let oracle = NavOracleClient::new(&e, &oracle_id);
    oracle.set_feed(&tbill, &tbill_feed());
    oracle.set_feed(&usd, &usd_feed());
    oracle.admin_set_nav(&tbill, &sc.nav);

    // --- the pool, configured from deploy/pool.json ---
    let pj = pool_json();
    let pool_id = blend::factory::Client::new(&e, &factory_id).deploy(
        &admin,
        &String::from_str(&e, pj["name"].as_str().unwrap()),
        &BytesN::<32>::random(&e),
        &oracle_id,
        &u(&pj["backstop_take_rate"]),
        &u(&pj["max_positions"]),
        &i(&pj["min_collateral"]),
    );
    let pool = BlendPool::new(&e, &pool_id);
    pool.queue_set_reserve(&tbill, &reserve_cfg("TBILL"));
    pool.set_reserve(&tbill);
    pool.queue_set_reserve(&usd, &reserve_cfg("TUSD"));
    pool.set_reserve(&usd);
    tbill_admin.set_authorized(&pool_id, &true);

    // Backstop deposit so the pool can go active.
    blnd_sac.mint(&whale, &(110_000_000 * ONE));
    usdc_sac.mint(&whale, &(2_600_000 * ONE));
    comet.join_pool(
        &(10_000_000 * ONE),
        &vec![&e, 110_000_000 * ONE, 2_600_000 * ONE],
        &whale,
    );
    backstop.deposit(&whale, &pool_id, &(50_000 * ONE));
    pool.set_status(&3);
    pool.update_status();

    // Lender supplies tUSD; Alice borrows tUSD against TBILL.
    let lender = Address::generate(&e);
    usd_sac.mint(&lender, &sc.lender_supply);
    pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&e, breq(0, &usd, sc.lender_supply)],
    );
    let alice = Address::generate(&e);
    tbill_admin.set_authorized(&alice, &true);
    tbill_admin.mint(&alice, &sc.collateral);
    pool.submit(
        &alice,
        &alice,
        &alice,
        &vec![&e, breq(2, &tbill, sc.collateral), breq(4, &usd, sc.borrow)],
    );
    if sc.alice_usd_collateral > 0 {
        usd_sac.mint(&alice, &sc.alice_usd_collateral);
        pool.submit(
            &alice,
            &alice,
            &alice,
            &vec![&e, breq(2, &usd, sc.alice_usd_collateral)],
        );
    }

    // --- redemption desk and liquidator, both authorized by the issuer ---
    let desk_id = e.register(
        RedemptionDesk,
        (
            admin.clone(),
            tbill.clone(),
            usd.clone(),
            oracle_id,
            desk_cfg(),
        ),
    );
    tbill_admin.set_authorized(&desk_id, &true);
    usd_sac.mint(&desk_id, &sc.desk_liquidity);

    let owner = Address::generate(&e);
    let operator = Address::generate(&e);
    let liq_id = e.register(
        Liquidator,
        (
            owner.clone(),
            operator.clone(),
            pool_id.clone(),
            tbill.clone(),
            usd.clone(),
            desk_id.clone(),
            min_profit_bps(),
        ),
    );
    tbill_admin.set_authorized(&liq_id, &true);
    usd_sac.mint(&liq_id, &sc.liquidator_inventory);
    RedemptionDeskClient::new(&e, &desk_id).set_liquidator(&liq_id);

    // --- NAV write-down: Alice is now under water and gets an auction ---
    // The lot holds every collateral Alice has: TBILL, plus tUSD if she posted some.
    let mut lot = vec![&e, tbill.clone()];
    if sc.alice_usd_collateral > 0 {
        lot.push_back(usd.clone());
    }
    oracle.admin_set_nav(&tbill, &sc.nav_after);
    let auction_pct = [100u32, 90, 80, 70, 60, 50, 40, 30]
        .into_iter()
        .find(|pct| {
            pool.try_new_auction(
                &0,
                &alice,
                &vec![&e, usd.clone()],
                &lot,
                pct,
            )
            .is_ok()
        })
?;

    Some(T {
        pool,
        oracle,
        desk: RedemptionDeskClient::new(&e, &desk_id),
        liq: LiquidatorClient::new(&e, &liq_id),
        tbill: TokenClient::new(&e, &tbill),
        tbill_admin,
        usd: TokenClient::new(&e, &usd),
        owner,
        operator,
        alice,
        auction_pct,
        e,
    })
}

fn breq(request_type: u32, address: &Address, amount: i128) -> BlendRequest {
    BlendRequest {
        request_type,
        address: address.clone(),
        amount,
    }
}

/// Everything a failed liquidation must leave untouched.
#[derive(Debug, PartialEq)]
struct Snapshot {
    liq_usd: i128,
    liq_tbill: i128,
    desk_usd: i128,
    desk_tbill: i128,
    auction: Option<AuctionData>,
    liq_has_positions: bool,
    alice_collateral: i128,
}

impl T {
    /// Advance `blocks` ledgers (5 s each), as an auction ages.
    fn blocks(&self, blocks: u32) {
        self.e.ledger().with_mut(|l| {
            l.sequence_number += blocks;
            l.timestamp += 5 * blocks as u64;
        });
    }

    fn auction(&self) -> Option<AuctionData> {
        let a = self.pool.try_get_auction(&0, &self.alice).ok()?.ok()?;
        Some(AuctionData {
            bid: a.bid,
            lot: a.lot,
            block: a.block,
        })
    }

    fn snapshot(&self) -> Snapshot {
        let lp = self.pool.get_positions(&self.liq.address);
        Snapshot {
            liq_usd: self.usd.balance(&self.liq.address),
            liq_tbill: self.tbill.balance(&self.liq.address),
            desk_usd: self.usd.balance(&self.desk.address),
            desk_tbill: self.tbill.balance(&self.desk.address),
            auction: self.auction(),
            liq_has_positions: !(lp.liabilities.is_empty()
                && lp.collateral.is_empty()
                && lp.supply.is_empty()),
            alice_collateral: self
                .pool
                .get_positions(&self.alice)
                .collateral
                .get(0)
                .unwrap_or(0),
        }
    }

    fn liquidate(&self, pct: u32, max_spend: i128) -> Result<Liquidation, LiquidatorError> {
        match self.liq.try_liquidate(&self.alice, &pct, &max_spend, &0) {
            Ok(Ok(r)) => Ok(r),
            Err(Ok(err)) => Err(LiquidatorError::try_from(err)
                .unwrap_or_else(|_| panic!("not a liquidator error: {err:?}"))),
            other => panic!("unexpected: {other:?}"),
        }
    }

    /// A successful liquidation: profit as promised, nothing left behind.
    fn assert_clean_success(&self, before: &Snapshot, r: &Liquidation) {
        let after = self.snapshot();
        assert!(r.seized > 0 && r.spent > 0);
        assert_eq!(r.profit, r.redeemed - r.spent);
        assert!(r.profit * BPS >= r.spent * min_profit_bps() as i128);
        assert_eq!(after.liq_usd, before.liq_usd + r.profit);
        assert_eq!(after.liq_tbill, before.liq_tbill, "no TBILL left behind");
        assert_eq!(after.desk_tbill, before.desk_tbill + r.seized);
        assert!(!after.liq_has_positions, "no position left in the pool");
        // The single-ledger allowance was cleared.
        assert_eq!(self.usd.allowance(&self.liq.address, &self.pool.address), 0);
    }
}

// ----- the problem this contract solves -----

#[test]
fn unauthorized_filler_is_stranded() {
    let t = setup();
    t.blocks(250);
    let bob = Address::generate(&t.e);
    StellarAssetClient::new(&t.e, &t.usd.address).mint(&bob, &(20_000 * ONE));
    let pool = &t.pool;
    let fill = |extra: &[BlendRequest]| {
        let mut reqs = vec![
            &t.e,
            breq(6, &t.alice, 100),
            breq(5, &t.usd.address, 20_000 * ONE),
        ];
        for r in extra {
            reqs.push_back(r.clone());
        }
        pool.try_submit(&bob, &bob, &bob, &reqs)
    };
    // Bob, not authorized by the issuer, cannot take the collateral out ...
    assert!(fill(&[breq(3, &t.tbill.address, WITHDRAW_ALL)]).is_err());
    // ... but Blend lets him fill and pay: the collateral is then stuck in the pool.
    fill(&[]).unwrap().unwrap();
    let stuck = pool.get_positions(&bob).collateral.get(0).unwrap();
    assert!(stuck > 0);
    assert_eq!(t.tbill.balance(&bob), 0);
    assert!(pool
        .try_submit(
            &bob,
            &bob,
            &bob,
            &vec![&t.e, breq(3, &t.tbill.address, stuck)]
        )
        .is_err());
}

// ----- profitability over the auction's life (SECURITY-NOTES.md item 10) -----

#[test]
fn liquidates_only_when_profitable_across_the_auction() {
    // Blend: the lot grows 0 -> 100% over 200 blocks, then the bid decays 100% -> 0
    // over the next 200. Too early the seized TBILL is worth less than the debt.
    let mut rows = StdVec::new();
    for blocks in [0u32, 150, 200, 300, 399] {
        let t = setup();
        t.blocks(blocks);
        let before = t.snapshot();
        match t.liquidate(100, 20_000 * ONE) {
            Ok(r) => {
                t.assert_clean_success(&before, &r);
                assert!(t.auction().is_none(), "fully filled");
                rows.push((blocks, Some(r.profit)));
            }
            Err(err) => {
                // Block 0: Blend refuses a fill in the ledger the auction started.
                let expected = if blocks == 0 {
                    LiquidatorError::FillFailed
                } else {
                    LiquidatorError::NotProfitable
                };
                assert_eq!(err, expected, "block {blocks}");
                assert_eq!(t.snapshot(), before, "a refused fill changes nothing");
                rows.push((blocks, None));
            }
        }
    }
    std::println!(
        "auction pct {}: (block, profit) {rows:?}",
        setup().auction_pct
    );
    let profit = |b| rows.iter().find(|r| r.0 == b).unwrap().1;
    assert_eq!(profit(0), None, "block 0: no fill possible");
    assert_eq!(
        profit(150),
        None,
        "block 150: 75% of the lot is worth less than the debt"
    );
    assert!(profit(300).is_some() && profit(399).is_some());
    // Later is never worse for the filler.
    let ok: StdVec<i128> = rows.iter().filter_map(|r| r.1).collect();
    assert!(ok.windows(2).all(|w| w[0] <= w[1]), "{rows:?}");
}

#[test]
fn keeper_profit_floor_is_enforced() {
    let t = setup();
    t.blocks(300);
    let before = t.snapshot();
    let r = t
        .liq
        .try_liquidate(&t.alice, &100, &(20_000 * ONE), &(1_000_000 * ONE));
    assert_eq!(r, Err(Ok(LiquidatorError::NotProfitable.into())));
    assert_eq!(t.snapshot(), before);
}

#[test]
fn spend_is_capped_by_max_spend() {
    let t = setup();
    t.blocks(300);
    let before = t.snapshot();
    // Far too little to repay the filled debt: Blend's health check fails, all reverts.
    assert_eq!(t.liquidate(100, ONE), Err(LiquidatorError::FillFailed));
    assert_eq!(t.snapshot(), before);
    assert_eq!(t.usd.allowance(&t.liq.address, &t.pool.address), 0);
}

// ----- auction states (item 11) -----

#[test]
fn partially_filled_auction() {
    let t = setup();
    t.blocks(300);
    let before = t.snapshot();
    let first = t.liquidate(50, 20_000 * ONE).unwrap();
    t.assert_clean_success(&before, &first);
    assert!(t.auction().is_some(), "half of the auction remains");
    let mid = t.snapshot();
    let second = t.liquidate(100, 20_000 * ONE).unwrap();
    t.assert_clean_success(&mid, &second);
    assert!(t.auction().is_none());
}

#[test]
fn already_filled_auction_is_no_auction() {
    let t = setup();
    t.blocks(300);
    t.liquidate(100, 20_000 * ONE).unwrap();
    let before = t.snapshot();
    assert_eq!(
        t.liquidate(100, 20_000 * ONE),
        Err(LiquidatorError::NoAuction)
    );
    assert_eq!(t.snapshot(), before);
}

#[test]
fn deleted_auction_is_no_auction() {
    let t = setup();
    // NAV recovers (admin path), Alice is healthy again and the auction is deleted.
    t.oracle.admin_set_nav(&t.tbill.address, &NAV_START);
    t.pool.submit(
        &t.alice,
        &t.alice,
        &t.alice,
        &vec![&t.e, breq(9, &t.alice, 0)],
    );
    assert!(t.auction().is_none());
    t.blocks(300);
    assert_eq!(
        t.liquidate(100, 20_000 * ONE),
        Err(LiquidatorError::NoAuction)
    );
}

#[test]
fn bad_arguments_refused() {
    let t = setup();
    for (pct, spend) in [(0u32, ONE), (101, ONE), (100, 0), (100, -ONE)] {
        assert_eq!(t.liquidate(pct, spend), Err(LiquidatorError::BadArgs));
    }
}

// ----- issuer actions mid-flow (items 8 and 9) -----

fn assert_reverts_cleanly(t: &T, expected: LiquidatorError) {
    let before = t.snapshot();
    assert_eq!(t.liquidate(100, 20_000 * ONE), Err(expected));
    assert_eq!(t.snapshot(), before);
}

#[test]
fn issuer_freezes_the_liquidator() {
    let t = setup();
    t.blocks(300);
    t.tbill_admin.set_authorized(&t.liq.address, &false);
    assert_reverts_cleanly(&t, LiquidatorError::FillFailed);
}

#[test]
fn issuer_freezes_the_pool() {
    let t = setup();
    t.blocks(300);
    t.tbill_admin.set_authorized(&t.pool.address, &false);
    assert_reverts_cleanly(&t, LiquidatorError::FillFailed);
}

#[test]
fn issuer_claws_back_from_the_pool() {
    let t = setup();
    t.blocks(300);
    let held = t.tbill.balance(&t.pool.address);
    t.tbill_admin.clawback(&t.pool.address, &held);
    assert_reverts_cleanly(&t, LiquidatorError::FillFailed);
}

#[test]
fn desk_frozen_means_no_liquidation() {
    let t = setup();
    t.blocks(300);
    t.tbill_admin.set_authorized(&t.desk.address, &false);
    assert_reverts_cleanly(&t, LiquidatorError::RedeemFailed);
}

#[test]
fn stale_nav_means_no_liquidation() {
    let t = setup();
    t.blocks(300);
    t.e.ledger().with_mut(|l| l.timestamp += DAY);
    // Blend fills a liquidation without reading the price; the desk is what refuses.
    assert_reverts_cleanly(&t, LiquidatorError::RedeemFailed);
}

// ----- permissions -----

#[test]
fn real_auth_operator_signature_is_enough() {
    // Only the operator's signature is mocked: the contract's own approvals, the pool's
    // spender check and the desk's pull of TBILL must all be satisfied by the contract.
    let t = setup();
    t.blocks(300);
    let before = t.snapshot();
    let args = (t.alice.clone(), 100u32, 20_000 * ONE, 0i128).into_val(&t.e);
    t.e.mock_auths(&[MockAuth {
        address: &t.operator,
        invoke: &MockAuthInvoke {
            contract: &t.liq.address,
            fn_name: "liquidate",
            args,
            sub_invokes: &[],
        },
    }]);
    let r = t.liq.liquidate(&t.alice, &100, &(20_000 * ONE), &0);
    t.e.mock_all_auths();
    t.assert_clean_success(&before, &r);
}

#[test]
fn stranger_cannot_liquidate() {
    let t = setup();
    t.blocks(300);
    let eve = Address::generate(&t.e);
    let args = (t.alice.clone(), 100u32, 20_000 * ONE, 0i128).into_val(&t.e);
    t.e.mock_auths(&[MockAuth {
        address: &eve,
        invoke: &MockAuthInvoke {
            contract: &t.liq.address,
            fn_name: "liquidate",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(t
        .liq
        .try_liquidate(&t.alice, &100, &(20_000 * ONE), &0)
        .is_err());
}

#[test]
fn withdrawals_go_to_the_owner_only() {
    let t = setup();
    let operator_usd = t.usd.balance(&t.operator);
    t.liq.withdraw(&t.usd.address, &(1_000 * ONE));
    assert_eq!(t.e.auths()[0].0, t.owner);
    assert_eq!(t.usd.balance(&t.owner), 1_000 * ONE);
    assert_eq!(t.usd.balance(&t.operator), operator_usd);

    // The operator key cannot pull funds out.
    let args = (t.usd.address.clone(), ONE).into_val(&t.e);
    t.e.mock_auths(&[MockAuth {
        address: &t.operator,
        invoke: &MockAuthInvoke {
            contract: &t.liq.address,
            fn_name: "withdraw",
            args,
            sub_invokes: &[],
        },
    }]);
    assert!(t.liq.try_withdraw(&t.usd.address, &ONE).is_err());
}

#[test]
fn owner_settings() {
    let t = setup();
    assert_eq!(
        t.liq.try_set_min_profit_bps(&(MAX_MIN_PROFIT_BPS + 1)),
        Err(Ok(LiquidatorError::BadConfig.into()))
    );
    t.liq.set_min_profit_bps(&100);
    assert_eq!(t.liq.min_profit_bps(), 100);
    let new_op = Address::generate(&t.e);
    t.liq.set_operator(&new_op);
    assert_eq!(t.e.auths()[0].0, t.owner);
    assert_eq!(t.liq.operator(), new_op);
}

// ----- late auctions (review: no fill after 400 blocks meant bad debt) -----

#[test]
fn late_auction_is_still_cleared() {
    // Past 400 blocks Blend's bid is zero: nothing to repay, the whole lot is free.
    // Repaying zero is an error in Blend, so the liquidator must not ask for it.
    // Counted the way Blend counts: from the auction's `block` (creation ledger + 1).
    for blocks in [400u32, 450, 500, 900] {
        let t = setup();
        let target = t.auction().unwrap().block + blocks;
        t.blocks(target - t.e.ledger().sequence());
        let before = t.snapshot();
        let r = t
            .liquidate(100, 20_000 * ONE)
            .unwrap_or_else(|e| panic!("block {blocks}: {e:?}"));
        let after = t.snapshot();
        assert_eq!(r.spent, 0, "block {blocks}: no debt taken on");
        assert_eq!(r.seized, 10_000 * ONE, "block {blocks}: the whole lot");
        assert_eq!(r.profit, r.redeemed);
        assert_eq!(after.liq_usd, before.liq_usd + r.redeemed);
        assert_eq!(after.liq_tbill, before.liq_tbill);
        assert!(!after.liq_has_positions);
        assert!(t.auction().is_none());
        assert_eq!(t.usd.allowance(&t.liq.address, &t.pool.address), 0);
    }
}

#[test]
fn late_partial_fill_then_rest() {
    let t = setup();
    t.blocks(451);
    let a = t.liquidate(40, 20_000 * ONE).unwrap();
    assert!(t.auction().is_some());
    let b = t.liquidate(100, 20_000 * ONE).unwrap();
    assert!(t.auction().is_none());
    assert_eq!(a.seized + b.seized, 10_000 * ONE);
}

// ----- lot with dollars (review: self-opened auction locks out a fund-only filler) -----

fn mixed_lot() -> T {
    setup_with(Scenario {
        alice_usd_collateral: 100 * ONE,
        ..Scenario::default()
    })
}

#[test]
fn lot_with_dollars_is_taken_whole() {
    let t = mixed_lot();
    let lot = t.auction().unwrap().lot;
    assert_eq!(lot.len(), 2, "TBILL and tUSD in the lot");
    t.blocks(300);
    let before = t.snapshot();
    let r = t.liquidate(100, 20_000 * ONE).unwrap();
    t.assert_clean_success(&before, &r);
    assert!(t.auction().is_none());
    // Alice keeps neither collateral.
    assert!(t.pool.get_positions(&t.alice).collateral.is_empty());
}

#[test]
fn lot_with_dollars_late() {
    let t = mixed_lot();
    t.blocks(450);
    let before = t.snapshot();
    let r = t.liquidate(100, 20_000 * ONE).unwrap();
    // The seized dollars come back as a negative spend.
    assert!(r.spent < 0);
    assert_eq!(r.seized, 10_000 * ONE);
    let after = t.snapshot();
    assert_eq!(after.liq_usd, before.liq_usd + r.profit);
    assert!(!after.liq_has_positions);
}

// ----- desk quota (review: holders draining the desk) -----

#[test]
fn holders_draining_the_desk_do_not_block_liquidation() {
    // The desk is funded for both: the holders' window plus the liquidator's quota.
    let t = setup_with(Scenario {
        desk_liquidity: desk_cfg().window_cap + desk_cfg().liquidator_cap,
        ..Scenario::default()
    });
    t.blocks(300);
    // Bob, authorized, redeems as much as the shared window allows.
    let bob = Address::generate(&t.e);
    t.tbill_admin.set_authorized(&bob, &true);
    t.tbill_admin.mint(&bob, &(1_000_000 * ONE));
    let mut chunk = 10_000 * ONE;
    while chunk >= ONE {
        if t.desk.try_redeem(&bob, &chunk, &0).is_err() {
            chunk /= 2;
        }
    }
    assert!(t.desk.window_remaining() < 2 * ONE);
    let before = t.snapshot();
    let r = t.liquidate(100, 20_000 * ONE).unwrap();
    t.assert_clean_success(&before, &r);
}

// ----- limits line up (pool supply cap vs desk quota) -----

/// The most the desk can ever owe for one pool's worth of TBILL: every TBILL the pool can
/// hold, at the highest NAV the oracle accepts, minus the desk fee.
fn max_desk_payout() -> i128 {
    let cap = reserve_cfg("TBILL").supply_cap;
    let fee = desk_cfg().fee_bps as i128;
    cap * tbill_feed().max_price / ONE * (BPS - fee) / BPS
}

#[test]
fn supply_cap_fits_the_liquidator_quota() {
    // TBILL cannot be borrowed (l_factor 0), so its b-rate never grows and the pool never
    // holds more TBILL than the supply cap: no liquidation can seize more than that.
    let tbill = reserve_cfg("TBILL");
    assert_eq!(tbill.l_factor, 0, "TBILL must not be borrowable");
    assert!(
        max_desk_payout() <= desk_cfg().liquidator_cap,
        "supply cap {} TBILL at NAV {} pays {} > liquidator quota {}",
        tbill.supply_cap,
        tbill_feed().max_price,
        max_desk_payout(),
        desk_cfg().liquidator_cap
    );
}

#[test]
fn supply_cap_is_enforced_by_the_pool() {
    let t = setup();
    let cap = reserve_cfg("TBILL").supply_cap;
    let bob = Address::generate(&t.e);
    t.tbill_admin.set_authorized(&bob, &true);
    t.tbill_admin.mint(&bob, &cap);
    // Alice already supplied some TBILL: a full cap on top goes over.
    let r = t.pool.try_submit(
        &bob,
        &bob,
        &bob,
        &vec![&t.e, breq(2, &t.tbill.address, cap)],
    );
    assert!(r.is_err());
}

#[test]
fn largest_possible_liquidation_clears_the_desk() {
    // Alice fills the whole TBILL supply cap at the top NAV, borrows close to the limit,
    // then the NAV drops 10%: the biggest liquidation this pool can produce.
    let cap = reserve_cfg("TBILL").supply_cap;
    let nav = tbill_feed().max_price;
    let nav_after = nav * 90 / 100;
    let max_borrow = cap * nav / ONE * reserve_cfg("TBILL").c_factor as i128 / ONE
        * reserve_cfg("TUSD").l_factor as i128
        / ONE;
    let borrow = max_borrow * 99 / 100;
    let quota = desk_cfg().liquidator_cap;
    let t = setup_with(Scenario {
        nav,
        nav_after,
        collateral: cap,
        borrow,
        lender_supply: borrow * 2,
        desk_liquidity: quota,
        liquidator_inventory: borrow * 2,
        alice_usd_collateral: 0,
    });
    assert_eq!(t.auction_pct, 100);
    t.blocks(399);
    let before = t.snapshot();
    let r = t.liquidate(100, borrow * 2).unwrap();
    t.assert_clean_success(&before, &r);
    assert_eq!(r.seized, cap, "the whole supply cap went through the desk");
    assert!(r.redeemed <= quota);
    assert_eq!(t.desk.liquidator_remaining(), quota - r.redeemed);
    std::println!(
        "largest liquidation: seized {} TBILL, desk paid {} of {} liquidator quota",
        r.seized,
        r.redeemed,
        quota
    );
}

mod blend_dust;
mod mainnet_replay;
mod fuzz;
