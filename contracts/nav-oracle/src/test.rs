//! One test (or a small group) per oracle rule. Prices use 7 decimals: 1_0000000 == $1.00.

extern crate std;

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, Ledger, MockAuth, MockAuthInvoke,
    },
    IntoVal, Val,
};

const ONE: i128 = 1_0000000;
const HOUR: u64 = 3_600;
const DAY: u64 = 24 * HOUR;
/// Friday 2026-12-18 16:00 UTC.
const FRIDAY_4PM: u64 = 1_797_609_600;

struct T {
    e: Env,
    id: Address,
    c: NavOracleClient<'static>,
    admin: Address,
    publisher: Address,
    fund: Address,
    usd: Address,
}

fn nav_cfg() -> NavConfig {
    NavConfig {
        kind: FeedKind::Nav,
        min_price: ONE / 10, // $0.10
        max_price: 2 * ONE,  // $2.00
        up_cap_bps: 100,     // +1% per update
        down_cap_bps: 1_000, // -10% per update
        min_interval: HOUR,
        max_age: DAY,
        fixed_price: 0,
    }
}

fn usd_cfg() -> NavConfig {
    NavConfig {
        kind: FeedKind::Fixed,
        min_price: ONE * 99 / 100,
        max_price: ONE * 101 / 100,
        up_cap_bps: 0,
        down_cap_bps: 0,
        min_interval: 0,
        max_age: 0,
        fixed_price: ONE,
    }
}

/// Oracle with a fund NAV feed (baseline $1.00 set by the admin at FRIDAY_4PM) and a
/// fixed USD feed. Auth is mocked for setup only; each test chooses its own auth mode.
fn setup() -> T {
    let e = Env::default();
    e.ledger().set_timestamp(FRIDAY_4PM);
    let admin = Address::generate(&e);
    let publisher = Address::generate(&e);
    let fund = Address::generate(&e);
    let usd = Address::generate(&e);
    let id = e.register(
        NavOracle,
        (
            admin.clone(),
            publisher.clone(),
            Asset::Stellar(usd.clone()),
            7u32,
            300u32,
        ),
    );
    let c = NavOracleClient::new(&e, &id);
    e.mock_all_auths();
    c.set_feed(&fund, &nav_cfg());
    c.set_feed(&usd, &usd_cfg());
    c.admin_set_nav(&fund, &ONE);
    T {
        e,
        id,
        c,
        admin,
        publisher,
        fund,
        usd,
    }
}

impl T {
    fn at(&self, ts: u64) {
        self.e.ledger().set_timestamp(ts);
    }
    fn after(&self, secs: u64) {
        let now = self.e.ledger().timestamp();
        self.at(now + secs);
    }
    fn last(&self) -> Option<PriceData> {
        self.c.lastprice(&Asset::Stellar(self.fund.clone()))
    }
    fn last_price(&self) -> i128 {
        self.last().expect("price available").price
    }
    fn publish(&self, nav: i128) -> Result<(), OracleError> {
        flatten(self.c.try_set_nav(&self.fund, &nav))
    }
    fn admin_publish(&self, nav: i128) -> Result<(), OracleError> {
        flatten(self.c.try_admin_set_nav(&self.fund, &nav))
    }
    /// Authorize exactly one call of `fn_name(args)` on the oracle, signed by `who`.
    fn sign_as(&self, who: &Address, fn_name: &'static str, args: soroban_sdk::Vec<Val>) {
        self.e.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &self.id,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    }
}

/// Contract errors as `Err(e)`; a missing signature (host auth failure) panics the test,
/// except in the auth tests, which match on the raw result.
fn flatten<E: core::fmt::Debug>(
    r: Result<Result<(), E>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) -> Result<(), OracleError> {
    match r {
        Ok(_) => Ok(()),
        Err(Ok(err)) => {
            Err(OracleError::try_from(err)
                .unwrap_or_else(|_| panic!("not an oracle error: {err:?}")))
        }
        Err(Err(other)) => panic!("not a contract error: {other:?}"),
    }
}

/// The host refused the call for a missing or wrong signature. A failed `require_auth` is a
/// host error, not a contract error, so a `try_` call sees it as (Context, InvalidAction).
/// Each auth test also re-runs the same call with the right signer to show it then passes.
fn assert_denied<T: core::fmt::Debug, E: core::fmt::Debug>(
    r: Result<Result<T, E>, Result<soroban_sdk::Error, soroban_sdk::InvokeError>>,
) {
    let denied = soroban_sdk::Error::from_type_and_code(
        soroban_sdk::xdr::ScErrorType::Context,
        soroban_sdk::xdr::ScErrorCode::InvalidAction,
    );
    match r {
        Err(Ok(err)) if err == denied => {}
        other => panic!("expected an auth failure, got {other:?}"),
    }
}

// ----- rule 1: price must be > 0 and inside inclusive bounds -----

#[test]
fn zero_and_negative_nav_refused() {
    let t = setup();
    t.after(HOUR);
    assert_eq!(t.publish(0), Err(OracleError::NonPositivePrice));
    assert_eq!(t.publish(-ONE), Err(OracleError::NonPositivePrice));
    assert_eq!(t.admin_publish(0), Err(OracleError::NonPositivePrice));
    assert_eq!(t.admin_publish(-1), Err(OracleError::NonPositivePrice));
    assert_eq!(t.last_price(), ONE);
}

#[test]
fn nav_outside_bounds_refused_even_for_admin() {
    let t = setup();
    let cfg = nav_cfg();
    assert_eq!(
        t.admin_publish(cfg.min_price - 1),
        Err(OracleError::OutOfBounds)
    );
    assert_eq!(
        t.admin_publish(cfg.max_price + 1),
        Err(OracleError::OutOfBounds)
    );
    // YieldBlox: $1.06 -> $106.7 is outside the bounds before any cap is consulted.
    t.after(HOUR);
    assert_eq!(t.publish(ONE * 100), Err(OracleError::OutOfBounds));
    assert_eq!(t.last_price(), ONE);
}

#[test]
fn bounds_are_inclusive() {
    let t = setup();
    let cfg = nav_cfg();
    t.admin_publish(cfg.min_price).unwrap();
    assert_eq!(t.last_price(), cfg.min_price);
    t.admin_publish(cfg.max_price).unwrap();
    assert_eq!(t.last_price(), cfg.max_price);
}

#[test]
fn stored_nav_outside_tightened_bounds_is_not_served() {
    let t = setup();
    let mut cfg = nav_cfg();
    cfg.min_price = ONE + 1;
    t.c.set_feed(&t.fund, &cfg);
    assert_eq!(t.last(), None);
    assert_eq!(t.c.last_nav(&t.fund).unwrap().price, ONE);
}

// ----- rule 2: asymmetric per-update caps, refused not clamped -----

#[test]
fn up_cap_is_exact() {
    let t = setup();
    t.after(HOUR);
    // +1.00001% is over a 1% cap. Truncating division would have rounded it to 100 bps.
    assert_eq!(
        t.publish(ONE + ONE / 100 + 1),
        Err(OracleError::MoveTooLarge)
    );
    t.publish(ONE + ONE / 100).unwrap(); // exactly +1%
    assert_eq!(t.last_price(), ONE + ONE / 100);
}

#[test]
fn down_cap_is_exact() {
    let t = setup();
    t.after(HOUR);
    assert_eq!(
        t.publish(ONE - ONE / 10 - 1),
        Err(OracleError::MoveTooLarge)
    );
    t.publish(ONE - ONE / 10).unwrap(); // exactly -10%
    assert_eq!(t.last_price(), ONE - ONE / 10);
}

#[test]
fn caps_are_asymmetric() {
    let t = setup();
    t.after(HOUR);
    // The same 5% move: refused upward, accepted downward.
    assert_eq!(t.publish(ONE * 105 / 100), Err(OracleError::MoveTooLarge));
    t.publish(ONE * 95 / 100).unwrap();
    assert_eq!(t.last_price(), ONE * 95 / 100);
}

#[test]
fn refused_move_is_not_clamped() {
    let t = setup();
    t.after(HOUR);
    assert_eq!(t.publish(ONE * 3 / 2), Err(OracleError::MoveTooLarge));
    // The feed still reports the old price, not a price nudged toward the request.
    assert_eq!(t.last_price(), ONE);
    assert_eq!(t.c.last_nav(&t.fund).unwrap().timestamp, FRIDAY_4PM);
}

#[test]
fn caps_measure_from_previous_price() {
    let t = setup();
    // Walk down 10% twice: each step is legal against the price before it.
    t.after(HOUR);
    t.publish(ONE * 90 / 100).unwrap();
    t.after(HOUR);
    t.publish(ONE * 81 / 100).unwrap();
    // +1% of 0.81 is 0.8181; 0.82 would be +1.23%.
    t.after(HOUR);
    assert_eq!(t.publish(ONE * 82 / 100), Err(OracleError::MoveTooLarge));
    t.publish(ONE * 8181 / 10000).unwrap();
}

// ----- rule 3: large move only through admin_set_nav -----

#[test]
fn large_writedown_needs_admin() {
    let t = setup();
    t.after(HOUR);
    // Stream/Elixir-style -80% NAV event: the publisher alone cannot push it ...
    assert_eq!(t.publish(ONE / 5), Err(OracleError::MoveTooLarge));
    // ... the admin key can, with no interval and no cap ...
    t.admin_publish(ONE / 5).unwrap();
    assert_eq!(t.last_price(), ONE / 5);
    // ... and later publisher moves are capped against the new level.
    t.after(HOUR);
    assert_eq!(t.publish(ONE), Err(OracleError::MoveTooLarge));
    t.publish(ONE / 5 * 101 / 100).unwrap();
}

#[test]
fn admin_set_nav_ignores_interval() {
    let t = setup();
    t.admin_publish(ONE / 2).unwrap();
    t.admin_publish(ONE * 3 / 2).unwrap();
    assert_eq!(t.last_price(), ONE * 3 / 2);
}

#[test]
fn publisher_cannot_set_baseline() {
    let t = setup();
    let other = Address::generate(&t.e);
    t.c.set_feed(&other, &nav_cfg());
    assert_eq!(
        flatten(t.c.try_set_nav(&other, &ONE)),
        Err(OracleError::NoBaseline)
    );
    t.c.admin_set_nav(&other, &ONE);
    t.after(HOUR);
    t.c.set_nav(&other, &(ONE * 101 / 100));
}

#[test]
fn switching_feed_to_fixed_drops_old_nav() {
    let t = setup();
    let mut fixed = usd_cfg();
    fixed.min_price = ONE / 10;
    fixed.max_price = 2 * ONE;
    t.c.set_feed(&t.fund, &fixed);
    assert_eq!(t.c.last_nav(&t.fund), None);
    t.c.set_feed(&t.fund, &nav_cfg());
    assert_eq!(t.last(), None);
    t.after(HOUR);
    assert_eq!(t.publish(ONE), Err(OracleError::NoBaseline));
}

// ----- rule 4: minimum interval between publisher updates -----

#[test]
fn update_sooner_than_interval_refused() {
    let t = setup();
    t.after(HOUR - 1);
    assert_eq!(t.publish(ONE + 1), Err(OracleError::TooSoon));
    t.after(1);
    t.publish(ONE + 1).unwrap();
    // The clock restarts from the accepted update.
    t.after(HOUR - 1);
    assert_eq!(t.publish(ONE + 2), Err(OracleError::TooSoon));
}

#[test]
fn interval_restarts_after_admin_update() {
    let t = setup();
    t.after(2 * HOUR);
    t.admin_publish(ONE / 2).unwrap();
    t.after(HOUR - 1);
    assert_eq!(t.publish(ONE / 2), Err(OracleError::TooSoon));
}

#[test]
fn walk_speed_is_bounded() {
    // A stolen publisher key with a +1% cap and 1h interval needs many hours to inflate
    // the price; in 24h it reaches at most 1.01^24 (~ +27%), not x100.
    let t = setup();
    let mut p = ONE;
    for _ in 0..24 {
        t.after(HOUR);
        p = p * 101 / 100;
        t.publish(p).unwrap();
        assert_eq!(t.publish(p * 101 / 100), Err(OracleError::TooSoon));
    }
    assert!(t.last_price() < ONE * 128 / 100);
}

// ----- rule 5: staleness, including weekends -----

#[test]
fn nav_goes_stale_after_max_age() {
    let t = setup();
    t.at(FRIDAY_4PM + DAY);
    assert_eq!(
        t.last(),
        Some(PriceData {
            price: ONE,
            timestamp: FRIDAY_4PM
        })
    );
    t.at(FRIDAY_4PM + DAY + 1);
    assert_eq!(t.last(), None);
    let a = Asset::Stellar(t.fund.clone());
    assert_eq!(t.c.price(&a, &(FRIDAY_4PM + DAY)), None);
    assert_eq!(t.c.prices(&a, &1), None);
    // The raw NAV is still visible to the bot/UI, with its real age.
    assert_eq!(t.c.last_nav(&t.fund).unwrap().timestamp, FRIDAY_4PM);
}

#[test]
fn weekend_without_heartbeat_fails_closed() {
    let t = setup();
    // Friday 16:00 NAV, nobody re-attests it: by Saturday 16:00 it is unusable,
    // just as Blend v2 would refuse it (24h hard limit).
    t.at(FRIDAY_4PM + DAY + 1);
    assert_eq!(t.last(), None);
    // Monday: still none until a fresh NAV is published.
    t.at(FRIDAY_4PM + 3 * DAY - 7 * HOUR);
    assert_eq!(t.last(), None);
    t.publish(ONE * 101 / 100).unwrap();
    assert_eq!(t.last_price(), ONE * 101 / 100);
}

#[test]
fn weekend_heartbeat_keeps_friday_nav_live() {
    let t = setup();
    // The fund strikes no NAV on Saturday or Sunday; the publisher re-attests Friday's.
    for day in 1..=2 {
        t.at(FRIDAY_4PM + day * DAY);
        t.publish(ONE).unwrap();
        assert_eq!(
            t.last(),
            Some(PriceData {
                price: ONE,
                timestamp: FRIDAY_4PM + day * DAY
            })
        );
    }
    // Monday 09:00: still fresh, and Monday's NAV is capped against Friday's level.
    t.at(FRIDAY_4PM + 3 * DAY - 7 * HOUR);
    assert_eq!(t.last_price(), ONE);
    assert_eq!(t.publish(ONE * 102 / 100), Err(OracleError::MoveTooLarge));
    t.publish(ONE * 1005 / 1000).unwrap();
}

#[test]
fn max_age_cannot_exceed_blend_limit() {
    let t = setup();
    let mut cfg = nav_cfg();
    cfg.max_age = BLEND_MAX_PRICE_AGE + 1; // "weekend-tolerant" 3 days would be ignored by Blend
    assert_eq!(
        flatten(t.c.try_set_feed(&t.fund, &cfg)),
        Err(OracleError::BadConfig)
    );
    cfg.max_age = BLEND_MAX_PRICE_AGE;
    t.c.set_feed(&t.fund, &cfg);
}

// ----- rule 6: fixed dollar price -----

#[test]
fn fixed_usd_price_never_stale() {
    let t = setup();
    let usd = Asset::Stellar(t.usd.clone());
    for ts in [FRIDAY_4PM, FRIDAY_4PM + 7 * DAY, FRIDAY_4PM + 365 * DAY] {
        t.at(ts);
        assert_eq!(
            t.c.lastprice(&usd),
            Some(PriceData {
                price: ONE,
                timestamp: ts
            })
        );
    }
    assert_eq!(
        t.c.price(&usd, &FRIDAY_4PM),
        Some(PriceData {
            price: ONE,
            timestamp: FRIDAY_4PM
        })
    );
}

#[test]
fn fixed_usd_price_cannot_be_published() {
    let t = setup();
    t.after(HOUR);
    assert_eq!(
        flatten(t.c.try_set_nav(&t.usd, &ONE)),
        Err(OracleError::NotNavFeed)
    );
    assert_eq!(
        flatten(t.c.try_admin_set_nav(&t.usd, &(ONE / 2))),
        Err(OracleError::NotNavFeed)
    );
}

#[test]
fn fixed_usd_price_must_sit_inside_bounds() {
    let t = setup();
    let mut cfg = usd_cfg();
    cfg.fixed_price = ONE * 2;
    assert_eq!(
        flatten(t.c.try_set_feed(&t.usd, &cfg)),
        Err(OracleError::BadConfig)
    );
}

// ----- rule 7: who may call what -----

#[test]
fn set_nav_requires_publisher_signature() {
    let t = setup();
    t.after(HOUR);
    t.c.set_nav(&t.fund, &(ONE + 1));
    let auths = t.e.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.publisher);
}

#[test]
fn admin_cannot_use_publisher_path() {
    let t = setup();
    t.after(HOUR);
    let args = (t.fund.clone(), ONE + 1).into_val(&t.e);
    t.sign_as(&t.admin, "set_nav", args);
    assert_denied(t.c.try_set_nav(&t.fund, &(ONE + 1)));
    // Control: the same call signed by the publisher goes through.
    let args = (t.fund.clone(), ONE + 1).into_val(&t.e);
    t.sign_as(&t.publisher, "set_nav", args);
    t.c.set_nav(&t.fund, &(ONE + 1));
}

#[test]
fn stranger_cannot_publish() {
    let t = setup();
    t.after(HOUR);
    let eve = Address::generate(&t.e);
    let args = (t.fund.clone(), ONE + 1).into_val(&t.e);
    t.sign_as(&eve, "set_nav", args);
    assert_denied(t.c.try_set_nav(&t.fund, &(ONE + 1)));
    // Control: the same call signed by the publisher goes through.
    let args = (t.fund.clone(), ONE + 1).into_val(&t.e);
    t.sign_as(&t.publisher, "set_nav", args);
    t.c.set_nav(&t.fund, &(ONE + 1));
}

#[test]
fn publisher_cannot_use_admin_paths() {
    let t = setup();
    let p = &t.publisher;

    let args = (t.fund.clone(), ONE / 5).into_val(&t.e);
    t.sign_as(p, "admin_set_nav", args);
    assert_denied(t.c.try_admin_set_nav(&t.fund, &(ONE / 5)));

    let mut loose = nav_cfg();
    loose.up_cap_bps = MAX_UP_CAP_BPS;
    let args = (t.fund.clone(), loose.clone()).into_val(&t.e);
    t.sign_as(p, "set_feed", args);
    assert_denied(t.c.try_set_feed(&t.fund, &loose));

    let args = (p.clone(),).into_val(&t.e);
    t.sign_as(p, "set_publisher", args);
    assert_denied(t.c.try_set_publisher(p));

    assert_eq!(t.c.feed(&t.fund), Some(nav_cfg()));
    assert_eq!(t.last_price(), ONE);

    // Control: the admin can do the first of these.
    let args = (t.fund.clone(), ONE / 5).into_val(&t.e);
    t.sign_as(&t.admin, "admin_set_nav", args);
    t.c.admin_set_nav(&t.fund, &(ONE / 5));
}

#[test]
fn admin_paths_require_admin_signature() {
    let t = setup();
    t.e.mock_all_auths();
    t.c.admin_set_nav(&t.fund, &(ONE / 2));
    assert_eq!(t.e.auths()[0].0, t.admin);
    t.c.set_feed(&t.fund, &nav_cfg());
    assert_eq!(t.e.auths()[0].0, t.admin);
}

#[test]
fn rotating_publisher_locks_out_old_key() {
    let t = setup();
    let new_pub = Address::generate(&t.e);
    t.c.set_publisher(&new_pub);
    assert_eq!(t.c.publisher(), new_pub);
    t.after(HOUR);

    let args = (t.fund.clone(), ONE + 1).into_val(&t.e);
    t.sign_as(&t.publisher, "set_nav", args);
    assert_denied(t.c.try_set_nav(&t.fund, &(ONE + 1)));

    let args = (t.fund.clone(), ONE + 1).into_val(&t.e);
    t.sign_as(&new_pub, "set_nav", args);
    t.c.set_nav(&t.fund, &(ONE + 1));
    assert_eq!(t.last_price(), ONE + 1);
}

#[test]
fn admin_and_publisher_must_differ() {
    let t = setup();
    assert_eq!(
        flatten(t.c.try_set_publisher(&t.admin)),
        Err(OracleError::BadConfig)
    );
}

#[test]
#[should_panic]
fn constructor_rejects_same_admin_and_publisher() {
    let e = Env::default();
    let k = Address::generate(&e);
    e.register(
        NavOracle,
        (
            k.clone(),
            k,
            Asset::Other(symbol_short!("USD")),
            7u32,
            300u32,
        ),
    );
}

// ----- config validation -----

#[test]
fn bad_configs_refused() {
    let t = setup();
    let base = nav_cfg();
    let mut cases = std::vec::Vec::new();
    let mut c = base.clone();
    c.min_price = 0;
    cases.push(c);
    let mut c = base.clone();
    c.max_price = c.min_price - 1;
    cases.push(c);
    let mut c = base.clone();
    c.max_price = MAX_PRICE_LIMIT + 1;
    cases.push(c);
    let mut c = base.clone();
    c.up_cap_bps = -1;
    cases.push(c);
    let mut c = base.clone();
    c.up_cap_bps = MAX_UP_CAP_BPS + 1;
    cases.push(c);
    let mut c = base.clone();
    c.down_cap_bps = BPS + 1;
    cases.push(c);
    let mut c = base.clone();
    c.max_age = 0;
    cases.push(c);
    let mut c = base.clone();
    c.min_interval = c.max_age; // could never stay fresh
    cases.push(c);
    for cfg in cases {
        assert_eq!(
            flatten(t.c.try_set_feed(&t.fund, &cfg)),
            Err(OracleError::BadConfig),
            "{cfg:?}"
        );
    }
}

// ----- SEP-40 surface -----

#[test]
fn sep40_metadata() {
    let t = setup();
    assert_eq!(t.c.base(), Asset::Stellar(t.usd.clone()));
    assert_eq!(t.c.decimals(), 7);
    assert_eq!(t.c.resolution(), 300);
    assert_eq!(t.c.admin(), t.admin);
    // Reconfiguring an asset does not list it twice.
    t.c.set_feed(&t.fund, &nav_cfg());
    assert_eq!(
        t.c.assets(),
        vec![
            &t.e,
            Asset::Stellar(t.fund.clone()),
            Asset::Stellar(t.usd.clone())
        ]
    );
}

#[test]
fn unknown_assets_have_no_price() {
    let t = setup();
    let stranger = Address::generate(&t.e);
    assert_eq!(t.c.lastprice(&Asset::Stellar(stranger.clone())), None);
    assert_eq!(t.c.lastprice(&Asset::Other(symbol_short!("USD"))), None);
    assert_eq!(
        flatten(t.c.try_set_nav(&stranger, &ONE)),
        Err(OracleError::AssetNotFound)
    );
}

#[test]
fn price_at_timestamp() {
    let t = setup();
    let a = Asset::Stellar(t.fund.clone());
    t.at(FRIDAY_4PM + 2 * HOUR);
    t.publish(ONE + 1).unwrap();
    let now = FRIDAY_4PM + 2 * HOUR;
    let pd = PriceData {
        price: ONE + 1,
        timestamp: now,
    };
    t.after(HOUR);
    // In effect from its publication until now.
    assert_eq!(t.c.price(&a, &now), Some(pd.clone()));
    assert_eq!(t.c.price(&a, &(now + HOUR)), Some(pd));
    // Before it, the oracle no longer knows (only the latest NAV is kept).
    assert_eq!(t.c.price(&a, &(now - 1)), None);
    // The future is unknown.
    assert_eq!(t.c.price(&a, &(now + HOUR + 1)), None);
}

#[test]
fn prices_returns_latest_only() {
    let t = setup();
    let a = Asset::Stellar(t.fund.clone());
    assert_eq!(t.c.prices(&a, &0), None);
    let got = t.c.prices(&a, &5).unwrap();
    assert_eq!(got.len(), 1);
    assert_eq!(got.get(0).unwrap().price, ONE);
}

// ----- storage TTL -----

fn ttl(t: &T, key: &DataKey) -> u32 {
    t.e.as_contract(&t.id, || t.e.storage().persistent().get_ttl(key))
}

fn instance_ttl(t: &T) -> u32 {
    t.e.as_contract(&t.id, || t.e.storage().instance().get_ttl())
}

#[test]
fn reads_keep_entries_alive() {
    let t = setup();
    let cfg_key = DataKey::Config(t.fund.clone());
    let price_key = DataKey::Price(t.fund.clone());
    assert_eq!(ttl(&t, &price_key), TTL_EXTEND_TO);

    // Two days of ledgers later, without any write.
    let seq = t.e.ledger().sequence();
    t.e.ledger().set_sequence_number(seq + 2 * DAY_IN_LEDGERS);
    assert_eq!(ttl(&t, &cfg_key), TTL_EXTEND_TO - 2 * DAY_IN_LEDGERS);

    // A Blend read pushes every entry it touched back to the full TTL.
    t.last();
    assert_eq!(ttl(&t, &cfg_key), TTL_EXTEND_TO);
    assert_eq!(ttl(&t, &price_key), TTL_EXTEND_TO);
    assert_eq!(instance_ttl(&t), TTL_EXTEND_TO);
}

#[test]
fn publishing_keeps_config_alive() {
    let t = setup();
    let cfg_key = DataKey::Config(t.fund.clone());
    let seq = t.e.ledger().sequence();
    t.e.ledger().set_sequence_number(seq + 2 * DAY_IN_LEDGERS);
    t.after(HOUR);
    t.publish(ONE).unwrap();
    assert_eq!(ttl(&t, &cfg_key), TTL_EXTEND_TO);
}

#[test]
fn feed_left_idle_past_ttl_comes_back_stale() {
    let t = setup();
    // Nobody touches the oracle for longer than the TTL (31 days of ledgers and of time).
    // Whether the network refuses the archived entry or restores it, Blend never gets
    // the old NAV as a usable price: a restored entry keeps its old timestamp.
    let seq = t.e.ledger().sequence();
    t.e.ledger().set_sequence_number(seq + TTL_EXTEND_TO + 1);
    t.after(31 * DAY);
    let r = t.c.try_lastprice(&Asset::Stellar(t.fund.clone()));
    assert!(matches!(r, Err(_) | Ok(Ok(None))), "{r:?}");
    // The fixed dollar feed has no age and comes back as before.
    assert_eq!(
        t.c.lastprice(&Asset::Stellar(t.usd.clone())).unwrap().price,
        ONE
    );
}

// ----- deployment config for the TBILL feed (deploy/tbill-feed.json) -----

/// The exact config `set_feed` gets at deploy: 7-decimal prices in [0.90, 1.10] (about
/// +-10% around today's NAV; the admin moves the band with `set_feed` as the fund accrues),
/// +0.10% / -1% per update, one update per 12h at most, stale after 24h.
fn tbill_cfg() -> NavConfig {
    let j: serde_json::Value =
        serde_json::from_str(include_str!("../../../deploy/tbill-feed.json")).unwrap();
    let int = |k: &str| -> i128 { j[k].as_str().unwrap().parse().unwrap() };
    let secs = |k: &str| -> u64 { j[k].as_u64().unwrap() };
    assert_eq!(j["kind"], "Nav");
    NavConfig {
        kind: FeedKind::Nav,
        min_price: int("min_price"),
        max_price: int("max_price"),
        up_cap_bps: int("up_cap_bps"),
        down_cap_bps: int("down_cap_bps"),
        min_interval: secs("min_interval"),
        max_age: secs("max_age"),
        fixed_price: int("fixed_price"),
    }
}

#[test]
fn tbill_config_values() {
    let cfg = tbill_cfg();
    assert_eq!((cfg.min_price, cfg.max_price), (ONE * 9 / 10, ONE * 11 / 10));
    assert_eq!((cfg.up_cap_bps, cfg.down_cap_bps), (10, 100));
    assert_eq!((cfg.min_interval, cfg.max_age), (12 * HOUR, DAY));
    let t = setup();
    t.c.set_feed(&t.fund, &cfg); // passes validation
}

#[test]
fn tbill_stolen_key_moves_price_at_most_a_fifth_of_a_percent_a_day() {
    let t = setup();
    t.c.set_feed(&t.fund, &tbill_cfg());
    // Worst case: the key is stolen at a moment it may publish right away
    // (the last update is already 12h old) and the thief pushes the cap every time.
    let stolen_at = FRIDAY_4PM + 12 * HOUR;
    let mut accepted = 0;
    for minute in (0..24 * 60).step_by(10) {
        t.at(stolen_at + minute * 60);
        let p = t.c.last_nav(&t.fund).unwrap().price;
        // Anything above +0.10% is refused outright ...
        if t.publish(p * 10_011 / 10_000) == Err(OracleError::TooSoon) {
            continue;
        }
        // ... so the thief takes exactly the cap, whenever the 12h interval allows.
        if t.publish(p * 10_010 / 10_000).is_ok() {
            accepted += 1;
        }
    }
    // Two updates fit in 24h (at 0h and 12h): 1.001^2 = +0.2001%.
    assert_eq!(accepted, 2);
    assert!(t.last_price() <= ONE * 1_002_001 / 1_000_000);
    assert!(t.last_price() > ONE * 1_002 / 1_000 - 1);
}

#[test]
fn tbill_stolen_key_cannot_force_liquidations_in_a_day() {
    // Liquidation starts at LTV 85.5%; a borrower at the 2% UI buffer sits ~2% above it.
    // A stolen key gets at most two -1% steps a day: -1.99%, and the next day's
    // heartbeat check (NAV older than 22h alerts) leaves time to rotate the key.
    let t = setup();
    t.c.set_feed(&t.fund, &tbill_cfg());
    let stolen_at = FRIDAY_4PM + 12 * HOUR;
    t.at(stolen_at);
    assert_eq!(t.publish(ONE * 98 / 100), Err(OracleError::MoveTooLarge));
    t.publish(ONE * 99 / 100).unwrap();
    t.after(12 * HOUR);
    t.publish(ONE * 99 * 99 / 10_000).unwrap();
    assert_eq!(t.last_price(), ONE * 9_801 / 10_000);
}

#[test]
fn tbill_admin_cannot_leave_the_band() {
    // admin_set_nav alone stays in the band: a mistyped write-down cannot mark NAV at 2.0.
    // This guards against mistakes, not against a stolen admin key: see the next test.
    let t = setup();
    t.c.set_feed(&t.fund, &tbill_cfg());
    for bad in [ONE * 11 / 10 + 1, ONE * 9 / 10 - 1, 2 * ONE] {
        assert_eq!(t.admin_publish(bad), Err(OracleError::OutOfBounds), "{bad}");
    }
    t.admin_publish(ONE * 11 / 10).unwrap();
    t.admin_publish(ONE * 9 / 10).unwrap();
}

/// Centralization, reproduced: the admin key also owns `set_feed`, so in two calls it
/// widens the band and marks any NAV, immediately. One key therefore decides every price
/// Blend sees, and with the deployed 0.9 collateral factor a 10x NAV lets a borrower take
/// out nine times its collateral. Not fixed on testnet; the README proposes a multisig and
/// a timelock on `set_feed` and on upward `admin_set_nav` moves.
#[test]
fn tbill_admin_key_can_move_the_band_and_then_the_price() {
    let t = setup();
    t.c.set_feed(&t.fund, &tbill_cfg());
    assert_eq!(t.admin_publish(10 * ONE), Err(OracleError::OutOfBounds));
    t.c.set_feed(
        &t.fund,
        &NavConfig {
            max_price: 10 * ONE,
            ..tbill_cfg()
        },
    );
    t.admin_publish(10 * ONE).unwrap();
    assert_eq!(t.last_price(), 10 * ONE);
    // The same key re-prices the dollar feed too.
    t.c.set_feed(
        &t.usd,
        &NavConfig {
            min_price: ONE / 10,
            fixed_price: ONE / 10,
            ..usd_cfg()
        },
    );
    assert_eq!(t.c.lastprice(&Asset::Stellar(t.usd.clone())).unwrap().price, ONE / 10);
}

/// The other side of staleness: the publisher re-signs Friday's NAV over the weekend, and
/// the oracle cannot know whether the fund's real value moved meanwhile. That is an
/// assumption (the NAV is flat between strikes), stated in the README. What bounds it:
/// a re-signed price still expires 24 hours after it was signed, and the catch-up on
/// Monday is capped like any move, so a fund that lost 5% over the weekend shows up as
/// -1% from the publisher and the rest needs the admin's write-down.
#[test]
fn tbill_weekend_resign_is_flat_and_the_catch_up_is_capped() {
    let t = setup();
    t.c.set_feed(&t.fund, &tbill_cfg());
    for day in 1..=2 {
        t.at(FRIDAY_4PM + day * DAY);
        t.publish(ONE).unwrap(); // the oracle accepts Friday's NAV again: it cannot tell
    }
    t.at(FRIDAY_4PM + 3 * DAY);
    let real = ONE * 95 / 100;
    assert_eq!(t.publish(real), Err(OracleError::MoveTooLarge));
    t.publish(ONE * 99 / 100).unwrap();
    t.admin_publish(real).unwrap();
    assert_eq!(t.last_price(), real);
}

#[test]
fn tbill_daily_heartbeat_fits_the_window() {
    // A heartbeat must land 12h..24h after the previous update: a daily cron at a fixed
    // hour does, through the weekend.
    let t = setup();
    t.c.set_feed(&t.fund, &tbill_cfg());
    for day in 1..=3 {
        t.at(FRIDAY_4PM + day * DAY);
        t.publish(ONE).unwrap();
        assert_eq!(t.last_price(), ONE);
    }
    // Too early for a second update the same morning.
    t.after(11 * HOUR);
    assert_eq!(t.publish(ONE), Err(OracleError::TooSoon));
}
