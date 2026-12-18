//! Differential fuzzing of the desk's arithmetic against exact integer maths.
//!
//! Every point: random fund/dollar/oracle decimals (0..=18), NAV, fee and amount. The
//! reference is `floor(fund_in x nav x 10^usd_dec x (10_000 - fee) / (10^price_dec x
//! 10^fund_dec x 10_000))` in arbitrary precision. Each disagreement is classified:
//!
//! - THEFT_FROM_DESK: the desk pays more than the exact value (it can be drained);
//! - THEFT_FROM_HOLDER: the desk pays less than the exact floor;
//! - LIVENESS: the desk refuses (overflow) although the exact payout fits in an i128;
//! - expected: the exact payout itself does not fit in an i128, and the desk refuses.
//!
//! `FUZZ_SEED` and `FUZZ_CASES` change the run; the default is fixed and reproducible.

extern crate std;

use super::*;
use num_bigint::BigInt;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, EnvTestConfig},
    Env,
};
use std::{format, string::String, vec::Vec};

// ----- test doubles: a token whose decimals we choose, an oracle whose price we choose -----

#[contract]
pub struct DecToken;
#[contractimpl]
impl DecToken {
    pub fn __constructor(e: Env, decimals: u32) {
        e.storage().instance().set(&0u32, &decimals);
    }
    pub fn decimals(e: Env) -> u32 {
        e.storage().instance().get(&0u32).unwrap()
    }
}

#[contract]
pub struct FixedOracle;
#[contractimpl]
impl FixedOracle {
    pub fn __constructor(e: Env, price: i128, decimals: u32) {
        e.storage().instance().set(&0u32, &price);
        e.storage().instance().set(&1u32, &decimals);
    }
    pub fn lastprice(e: Env, _asset: Asset) -> Option<PriceData> {
        Some(PriceData {
            price: e.storage().instance().get(&0u32).unwrap(),
            timestamp: e.ledger().timestamp(),
        })
    }
    pub fn decimals(e: Env) -> u32 {
        e.storage().instance().get(&1u32).unwrap()
    }
}

/// SplitMix64: small, deterministic, good enough to spread test points.
pub struct Rng(u64);
impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed)
    }
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    /// Log-uniform in [1, 2^bits): small and huge values both show up.
    pub fn log_i128(&mut self, max_bits: u32) -> i128 {
        let bits = 1 + self.below(max_bits as u64) as u32;
        let raw = ((self.next() as u128) << 64) | self.next() as u128;
        let v = (raw >> (128 - bits)) as i128;
        v.max(1)
    }
}

pub fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Class {
    Ok,
    Expected,
    TheftFromDesk,
    TheftFromHolder,
    Liveness,
}

struct Point {
    fund_dec: u32,
    usd_dec: u32,
    price_dec: u32,
    nav: i128,
    fee: u32,
    fund_in: i128,
}

fn exact(p: &Point) -> BigInt {
    let ten = BigInt::from(10);
    let num = BigInt::from(p.fund_in)
        * BigInt::from(p.nav)
        * ten.pow(p.usd_dec)
        * BigInt::from(10_000 - p.fee as i64);
    let den = ten.pow(p.price_dec) * ten.pow(p.fund_dec) * BigInt::from(10_000);
    num / den // both positive: truncation is the floor
}

fn run_point(p: &Point) -> (Class, Option<i128>, BigInt) {
    let e = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    let fund = e.register(DecToken, (p.fund_dec,));
    let usd = e.register(DecToken, (p.usd_dec,));
    let oracle = e.register(FixedOracle, (p.nav, p.price_dec));
    let cfg = DeskConfig {
        fee_bps: p.fee,
        window: 86_400,
        window_cap: i128::MAX,
        liquidator_cap: 0,
    };
    let desk = RedemptionDeskClient::new(
        &e,
        &e.register(RedemptionDesk, (Address::generate(&e), fund, usd, oracle, cfg)),
    );
    let want = exact(p);
    let fits = i128::try_from(&want).is_ok();
    match desk.try_quote(&p.fund_in) {
        Ok(Ok(got)) => {
            let g = BigInt::from(got);
            let class = if g == want {
                Class::Ok
            } else if g > want {
                Class::TheftFromDesk
            } else {
                Class::TheftFromHolder
            };
            (class, Some(got), want)
        }
        Err(Ok(err)) if err == DeskError::Overflow.into() => {
            (if fits { Class::Liveness } else { Class::Expected }, None, want)
        }
        other => panic!("unexpected desk result {other:?}"),
    }
}

fn random_point(r: &mut Rng) -> Point {
    let price_dec = r.below(19) as u32;
    // NAV around $0.01..$10_000 in the oracle's decimals, plus raw extremes.
    let nav = match r.below(10) {
        0 => 1,
        1 => r.log_i128(126),
        _ => {
            let unit = 10i128.pow(price_dec);
            (unit / 100).max(1) + (r.next() as i128 % (unit.saturating_mul(10_000))).abs()
        }
    };
    let fee = match r.below(4) {
        0 => 0,
        1 => MAX_FEE_BPS,
        _ => r.below(MAX_FEE_BPS as u64 + 1) as u32,
    };
    Point {
        fund_dec: r.below(19) as u32,
        usd_dec: r.below(19) as u32,
        price_dec,
        nav,
        fee,
        fund_in: r.log_i128(126),
    }
}

/// The largest fund amount, in whole tokens, that never overflows for a given setup:
/// binary search on the desk itself.
fn overflow_threshold_tokens(fund_dec: u32, usd_dec: u32, price_dec: u32, nav_dollars: i128) -> f64 {
    let nav = nav_dollars * 10i128.pow(price_dec);
    let (mut lo, mut hi) = (1i128, i128::MAX / 2);
    while lo < hi {
        let mid = lo + (hi - lo + 1) / 2;
        let p = Point { fund_dec, usd_dec, price_dec, nav, fee: 50, fund_in: mid };
        if run_point(&p).1.is_some() {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    lo as f64 / 10f64.powi(fund_dec as i32)
}

#[test]
fn desk_rounding_matches_exact_maths() {
    let seed = env_u64("FUZZ_SEED", 0x5EED_DE5C);
    let cases = env_u64("FUZZ_CASES", 600);
    let mut r = Rng::new(seed);
    let mut counts = std::collections::BTreeMap::<Class, u32>::new();
    let mut findings: Vec<String> = Vec::new();
    for i in 0..cases {
        let p = random_point(&mut r);
        let (class, got, want) = run_point(&p);
        *counts.entry(class).or_default() += 1;
        if !matches!(class, Class::Ok | Class::Expected) && findings.len() < 12 {
            findings.push(format!(
                "#{i} {class:?}: fund_dec={} usd_dec={} price_dec={} nav={} fee={} fund_in={} desk={got:?} exact={want}",
                p.fund_dec, p.usd_dec, p.price_dec, p.nav, p.fee, p.fund_in
            ));
        }
    }
    std::eprintln!("desk fuzz seed={seed:#x} cases={cases}: {counts:?}");
    for f in &findings {
        std::eprintln!("  {f}");
    }
    assert_eq!(counts.get(&Class::TheftFromDesk), None, "the desk overpaid");
    assert_eq!(counts.get(&Class::TheftFromHolder), None, "the desk underpaid");
    assert_eq!(counts.get(&Class::Liveness), None, "the desk refused a payout that fits");
}

/// Where the desk starts refusing, for the decimals that matter: ours (7/7/7) and a
/// typical 18-decimal token priced by a 14-decimal oracle (Reflector).
#[test]
fn desk_overflow_threshold_is_out_of_reach() {
    let ours = overflow_threshold_tokens(7, 7, 7, 1);
    let wide = overflow_threshold_tokens(18, 18, 14, 1);
    std::eprintln!("desk refuses above {ours:e} TBILL at $1 (7/7/7) and above {wide:e} tokens (18/18/14)");
    // More than every dollar in existence: a revert there is not a reachable state.
    assert!(ours > 1e13, "7-decimal setup overflows at {ours:e} tokens");
    assert!(wide > 1e13, "18-decimal setup overflows at {wide:e} tokens");
}
