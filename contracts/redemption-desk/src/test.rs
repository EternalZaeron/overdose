//! Desk tests against the real nav-oracle contract and a TBILL Stellar asset that has the
//! issuer flags of the testnet fund: AUTH_REQUIRED, REVOCABLE, CLAWBACK_ENABLED.

extern crate std;

use super::*;
use nav_oracle::{FeedKind, NavConfig, NavOracle, NavOracleClient};
use soroban_sdk::{
    testutils::{Address as _, IssuerFlags, Ledger, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    IntoVal, Val, Vec,
};

const ONE: i128 = 1_0000000;
const HOUR: u64 = 3_600;
const DAY: u64 = 24 * HOUR;
const START: u64 = 1_797_609_600; // Friday 2026-12-18 16:00 UTC

struct T {
    e: Env,
    desk: RedemptionDeskClient<'static>,
    oracle: NavOracleClient<'static>,
    tbill: TokenClient<'static>,
    tbill_admin: StellarAssetClient<'static>,
    usd: TokenClient<'static>,
    admin: Address,
    alice: Address,
}

fn desk_cfg() -> DeskConfig {
    DeskConfig {
        fee_bps: 50, // 0.5%
        window: DAY,
        window_cap: 10_000 * ONE,
        liquidator_cap: 20_000 * ONE,
    }
}

fn setup() -> T {
    let e = Env::default();
    e.ledger().set_timestamp(START);
    e.mock_all_auths();
    let admin = Address::generate(&e);
    let publisher = Address::generate(&e);
    let alice = Address::generate(&e);

    // TBILL: permissioned, as on testnet. USD: plain test dollar.
    let tbill_sac = e.register_stellar_asset_contract_v2(Address::generate(&e));
    let issuer = tbill_sac.issuer();
    issuer.set_flag(IssuerFlags::RequiredFlag);
    issuer.set_flag(IssuerFlags::RevocableFlag);
    issuer.set_flag(IssuerFlags::ClawbackEnabledFlag);
    let usd_sac = e.register_stellar_asset_contract_v2(Address::generate(&e));
    let tbill = tbill_sac.address();
    let usd = usd_sac.address();

    let oracle_id = e.register(
        NavOracle,
        (
            admin.clone(),
            publisher,
            nav_oracle::Asset::Stellar(usd.clone()),
            7u32,
            300u32,
        ),
    );
    let oracle = NavOracleClient::new(&e, &oracle_id);
    oracle.set_feed(
        &tbill,
        &NavConfig {
            kind: FeedKind::Nav,
            min_price: ONE / 2,
            max_price: 2 * ONE,
            up_cap_bps: 25,
            down_cap_bps: 1_000,
            min_interval: 12 * HOUR,
            max_age: DAY,
            fixed_price: 0,
        },
    );
    oracle.admin_set_nav(&tbill, &(ONE * 102 / 100)); // NAV $1.02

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
    let desk = RedemptionDeskClient::new(&e, &desk_id);

    let tbill_admin = StellarAssetClient::new(&e, &tbill);
    tbill_admin.set_authorized(&desk_id, &true);
    tbill_admin.set_authorized(&alice, &true);
    tbill_admin.mint(&alice, &(50_000 * ONE));
    StellarAssetClient::new(&e, &usd).mint(&desk_id, &(100_000 * ONE));

    T {
        desk,
        oracle,
        tbill: TokenClient::new(&e, &tbill),
        tbill_admin,
        usd: TokenClient::new(&e, &usd),
        admin,
        alice,
        e,
    }
}

impl T {
    fn redeem(&self, amount: i128, min_out: i128) -> Result<i128, DeskError> {
        match self.desk.try_redeem(&self.alice, &amount, &min_out) {
            Ok(Ok(v)) => Ok(v),
            Err(Ok(err)) => Err(DeskError::try_from(err).expect("a desk error")),
            other => panic!("unexpected: {other:?}"),
        }
    }
    fn balances(&self) -> (i128, i128, i128, i128) {
        let d = &self.desk.address;
        (
            self.tbill.balance(&self.alice),
            self.usd.balance(&self.alice),
            self.tbill.balance(d),
            self.usd.balance(d),
        )
    }
    fn sign_as(&self, who: &Address, fn_name: &'static str, args: Vec<Val>) {
        self.e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &self.desk.address,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    }
}

/// Exact value the desk may pay at most, as a rational: num / den.
fn exact(fund_in: i128, nav: i128, fee_bps: u32) -> (i128, i128) {
    (
        fund_in * nav * (BPS - fee_bps as i128),
        ONE * BPS, // price and both tokens have 7 decimals
    )
}

// ----- pricing -----

#[test]
fn pays_nav_minus_fee() {
    let t = setup();
    // 100 TBILL x $1.02 x (1 - 0.5%) = $101.49
    let out = t.redeem(100 * ONE, 0).unwrap();
    assert_eq!(out, 101_4900000);
    assert_eq!(
        t.balances(),
        (49_900 * ONE, out, 100 * ONE, 100_000 * ONE - out)
    );
    assert_eq!(t.desk.quote(&(100 * ONE)), out);
}

#[test]
fn rounding_always_favours_the_desk() {
    let t = setup();
    t.oracle.admin_set_nav(&t.tbill.address, &1_0234567);
    for amount in [1, 3, 7, 199, 1_0000001, 12_3456789, 987_6543210] {
        let out = t.desk.quote(&amount);
        let (num, den) = exact(amount, 1_0234567, 50);
        // Floor: never above the exact value, and less than one unit below it.
        assert!(out * den <= num, "{amount}: overpays");
        assert!(
            (out + 1) * den > num,
            "{amount}: rounds down by a whole unit"
        );
    }
}

#[test]
fn dust_that_rounds_to_zero_is_refused() {
    let t = setup();
    assert_eq!(t.redeem(0, 0), Err(DeskError::BadAmount));
    assert_eq!(t.redeem(-5, 0), Err(DeskError::BadAmount));
    assert_eq!(t.desk.quote(&1), 1); // 1.0149 units -> 1
    t.oracle.admin_set_nav(&t.tbill.address, &(ONE / 2));
    // 1 unit x 0.5 x 0.995 = 0.4975 -> 0: the holder would give tokens for nothing.
    assert_eq!(t.redeem(1, 0), Err(DeskError::BadAmount));
}

#[test]
fn slippage_guard() {
    let t = setup();
    let q = t.desk.quote(&(10 * ONE));
    assert_eq!(t.redeem(10 * ONE, q + 1), Err(DeskError::Slippage));
    assert_eq!(t.redeem(10 * ONE, q), Ok(q));
}

#[test]
fn nav_move_changes_payout() {
    let t = setup();
    let before = t.desk.quote(&(1_000 * ONE));
    t.oracle.admin_set_nav(&t.tbill.address, &(ONE * 80 / 100)); // write-down
    let after = t.desk.quote(&(1_000 * ONE));
    assert_eq!(before, 1_014 * ONE + 9_000_000);
    assert_eq!(after, 796_0000000);
}

// ----- fails closed without a usable NAV -----

#[test]
fn stale_nav_stops_redemptions() {
    let t = setup();
    t.e.ledger().set_timestamp(START + DAY + 1);
    let before = t.balances();
    assert_eq!(t.redeem(10 * ONE, 0), Err(DeskError::NoPrice));
    assert_eq!(t.balances(), before);
}

#[test]
fn missing_feed_stops_redemptions() {
    let t = setup();
    let mut fixed = t.oracle.feed(&t.tbill.address).unwrap();
    // Switching the feed to Fixed drops the NAV; then make it a NAV feed with no baseline.
    fixed.kind = FeedKind::Fixed;
    fixed.fixed_price = ONE;
    t.oracle.set_feed(&t.tbill.address, &fixed);
    fixed.kind = FeedKind::Nav;
    t.oracle.set_feed(&t.tbill.address, &fixed);
    assert_eq!(t.redeem(10 * ONE, 0), Err(DeskError::NoPrice));
}

// ----- window cap and liquidity -----

#[test]
fn window_cap_limits_payouts() {
    let t = setup();
    let cap = desk_cfg().window_cap;
    // $10,000 cap: 9,000 TBILL pays $9,134.10, the next 1,000 would pay $1,014.90.
    t.redeem(9_000 * ONE, 0).unwrap();
    let left = t.desk.window_remaining();
    assert_eq!(left, cap - (9_134 * ONE + 1_000_000));
    assert_eq!(t.redeem(1_000 * ONE, 0), Err(DeskError::WindowLimit));
    // What still fits goes through.
    t.redeem(800 * ONE, 0).unwrap();
    // A new window starts a full day after the first payout of the previous one.
    t.e.ledger().set_timestamp(START + DAY - 1);
    assert_eq!(t.redeem(1_000 * ONE, 0), Err(DeskError::WindowLimit));
    t.e.ledger().set_timestamp(START + DAY);
    t.oracle.admin_set_nav(&t.tbill.address, &(ONE * 102 / 100)); // keep NAV fresh
    assert_eq!(t.desk.window_remaining(), cap);
    t.redeem(1_000 * ONE, 0).unwrap();
}

#[test]
fn window_remaining_never_goes_negative() {
    let t = setup();
    t.redeem(9_000 * ONE, 0).unwrap();
    // The admin lowers the cap below what this window already paid.
    t.desk.set_config(&DeskConfig {
        window_cap: 1_000 * ONE,
        ..desk_cfg()
    });
    assert_eq!(t.desk.window_remaining(), 0);
    assert_eq!(t.redeem(ONE, 0), Err(DeskError::WindowLimit));
}

// ----- liquidator quota (review: holders draining the desk block liquidations) -----

/// A liquidator address the issuer has authorized, holding TBILL to redeem.
fn with_liquidator(t: &T) -> Address {
    let liq = Address::generate(&t.e);
    t.tbill_admin.set_authorized(&liq, &true);
    t.tbill_admin.mint(&liq, &(50_000 * ONE));
    t.desk.set_liquidator(&liq);
    assert_eq!(t.desk.liquidator(), Some(liq.clone()));
    liq
}

#[test]
fn liquidator_has_its_own_quota() {
    let t = setup();
    let liq = with_liquidator(&t);
    // Alice uses up the shared window...
    t.redeem(9_800 * ONE, 0).unwrap();
    assert_eq!(t.redeem(200 * ONE, 0), Err(DeskError::WindowLimit));
    // ...and the liquidator still redeems, against its own cap.
    let paid = t.desk.redeem(&liq, &(15_000 * ONE), &0);
    assert_eq!(t.desk.liquidator_remaining(), desk_cfg().liquidator_cap - paid);
    // Its own cap holds: 5,000 more TBILL would pay > the 4,775 left.
    assert_eq!(
        t.desk.try_redeem(&liq, &(5_000 * ONE), &0),
        Err(Ok(DeskError::WindowLimit.into()))
    );
    // A day later both windows are fresh.
    t.e.ledger().set_timestamp(START + DAY);
    t.oracle.admin_set_nav(&t.tbill.address, &(ONE * 102 / 100));
    assert_eq!(t.desk.liquidator_remaining(), desk_cfg().liquidator_cap);
    assert_eq!(t.desk.window_remaining(), desk_cfg().window_cap);
}

#[test]
fn holders_cannot_take_the_liquidators_dollars() {
    let t = setup();
    let liq = with_liquidator(&t);
    // Desk holds $25,000; $20,000 of it is held back for the liquidator.
    t.desk.withdraw(&t.usd.address, &t.admin, &(75_000 * ONE));
    // $9,134 would leave $15,866 < $20,000: refused, nothing moves.
    let before = t.balances();
    assert_eq!(t.redeem(9_000 * ONE, 0), Err(DeskError::NoLiquidity));
    assert_eq!(t.balances(), before);
    // What leaves the reserve whole goes through.
    t.redeem(4_000 * ONE, 0).unwrap();
    assert!(t.usd.balance(&t.desk.address) >= desk_cfg().liquidator_cap);
    // The liquidator can take its full quota.
    let paid = t.desk.redeem(&liq, &(19_000 * ONE), &0);
    assert!(paid > 19_000 * ONE);
    // With the quota used, the reserve is released to other holders.
    assert_eq!(t.desk.liquidator_remaining(), desk_cfg().liquidator_cap - paid);
}

#[test]
fn no_reserve_before_a_liquidator_is_named() {
    let t = setup();
    t.desk.withdraw(&t.usd.address, &t.admin, &(91_000 * ONE));
    assert_eq!(t.desk.liquidator_remaining(), 0);
    t.redeem(8_000 * ONE, 0).unwrap();
}

#[test]
fn empty_desk_refuses_cleanly() {
    let t = setup();
    t.desk.withdraw(&t.usd.address, &t.admin, &(99_990 * ONE));
    let before = t.balances();
    assert_eq!(t.redeem(100 * ONE, 0), Err(DeskError::NoLiquidity));
    assert_eq!(t.balances(), before);
}

// ----- issuer rules (SECURITY-NOTES.md items 8 and 9) -----

#[test]
fn frozen_holder_cannot_redeem() {
    let t = setup();
    t.tbill_admin.set_authorized(&t.alice, &false);
    let before = t.balances();
    assert!(t.desk.try_redeem(&t.alice, &(10 * ONE), &0).is_err());
    assert_eq!(t.balances(), before);
    assert_eq!(t.desk.window_remaining(), desk_cfg().window_cap);
}

#[test]
fn frozen_desk_cannot_take_fund() {
    let t = setup();
    t.tbill_admin.set_authorized(&t.desk.address, &false);
    let before = t.balances();
    assert!(t.desk.try_redeem(&t.alice, &(10 * ONE), &0).is_err());
    assert_eq!(t.balances(), before);
}

#[test]
fn clawed_back_holder_has_nothing_to_redeem() {
    let t = setup();
    t.tbill_admin.clawback(&t.alice, &(50_000 * ONE));
    let before = t.balances();
    assert!(t.desk.try_redeem(&t.alice, &(10 * ONE), &0).is_err());
    assert_eq!(t.balances(), before);
}

// ----- who may call what -----

#[test]
fn holder_must_sign() {
    let t = setup();
    let bob = Address::generate(&t.e);
    let args = (t.alice.clone(), 10 * ONE, 0i128).into_val(&t.e);
    t.sign_as(&bob, "redeem", args);
    assert!(t.desk.try_redeem(&t.alice, &(10 * ONE), &0).is_err());
    // Control: with the holder's signature (and the token sub-call it covers) it passes.
    t.e.mock_all_auths();
    t.desk.redeem(&t.alice, &(10 * ONE), &0);
}

#[test]
fn admin_only_paths() {
    let t = setup();
    let eve = Address::generate(&t.e);

    let mut loose = desk_cfg();
    loose.window_cap = i128::MAX;
    let args = (loose.clone(),).into_val(&t.e);
    t.sign_as(&eve, "set_config", args);
    assert!(t.desk.try_set_config(&loose).is_err());

    let args = (eve.clone(),).into_val(&t.e);
    t.sign_as(&eve, "set_liquidator", args);
    assert!(t.desk.try_set_liquidator(&eve).is_err());
    assert_eq!(t.desk.liquidator(), None);

    let args = (true,).into_val(&t.e);
    t.sign_as(&eve, "set_paused", args);
    assert!(t.desk.try_set_paused(&true).is_err());

    let args = (t.usd.address.clone(), eve.clone(), ONE).into_val(&t.e);
    t.sign_as(&eve, "withdraw", args);
    assert!(t.desk.try_withdraw(&t.usd.address, &eve, &ONE).is_err());

    assert_eq!(t.desk.config(), desk_cfg());
    assert!(!t.desk.paused());
    assert_eq!(t.usd.balance(&eve), 0);

    // Control: the admin can.
    t.e.mock_all_auths();
    t.desk.set_paused(&true);
    assert!(t.e.auths()[0].0 == t.admin);
}

#[test]
fn pause_stops_redemptions() {
    let t = setup();
    t.desk.set_paused(&true);
    assert_eq!(t.redeem(10 * ONE, 0), Err(DeskError::Paused));
    t.desk.set_paused(&false);
    t.redeem(10 * ONE, 0).unwrap();
}

#[test]
fn config_limits() {
    let t = setup();
    for bad in [
        DeskConfig {
            fee_bps: MAX_FEE_BPS + 1,
            ..desk_cfg()
        },
        DeskConfig {
            window: 0,
            ..desk_cfg()
        },
        DeskConfig {
            window_cap: 0,
            ..desk_cfg()
        },
        DeskConfig {
            liquidator_cap: -1,
            ..desk_cfg()
        },
    ] {
        let r = t.desk.try_set_config(&bad);
        assert_eq!(r, Err(Ok(DeskError::BadConfig.into())), "{bad:?}");
    }
    t.desk.set_config(&DeskConfig {
        fee_bps: MAX_FEE_BPS,
        ..desk_cfg()
    });
}

/// A huge amount is priced exactly as long as the payout fits in an i128 (the arithmetic
/// is 256-bit); only a payout beyond i128 is refused, cleanly.
#[test]
fn absurd_amount_is_exact_or_refused_cleanly() {
    use num_bigint::BigInt;
    let t = setup();
    let fee = t.desk.config().fee_bps as i64;
    let exact = |fund_in: i128| {
        BigInt::from(fund_in) * BigInt::from(ONE * 102 / 100) * BigInt::from(10_000 - fee)
            / (BigInt::from(ONE) * BigInt::from(10_000))
    };
    let half = i128::MAX / 2;
    assert_eq!(BigInt::from(t.desk.quote(&half)), exact(half));
    // NAV $1.02 x (1 - fee) > 1: the payout for i128::MAX does not fit.
    assert_eq!(
        t.desk.try_quote(&i128::MAX),
        Err(Ok(DeskError::Overflow.into()))
    );
}
