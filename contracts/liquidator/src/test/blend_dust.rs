//! Blend's b-token / d-token rounding near zero supply, on the real pool wasm.
//!
//! Compound-style pools lost money when an empty or nearly empty market's exchange rate
//! could be pushed up: Hundred Finance (2023), Sonne Finance (2024) and the Venus/Compound
//! "empty market" class. The attacker owns the only share, donates the underlying to raise
//! the share price, then rounding on the next deposit or redemption moves the victim's money
//! to the attacker, or the inflated share is borrowed against.
//!
//! Every stand here adds a fresh, empty reserve to our pool (same parameters as tUSD) and
//! attacks it. Outcomes are classified:
//!
//! - THEFT: the attacker ends with more than it started, or an honest lender gets back less
//!   than its deposit minus rounding (one unit of the underlying per operation);
//! - LIVENESS: an honest lender cannot withdraw at the end, after all debt is repaid;
//! - GRIEFING: an honest operation fails because the attacker acted first.

use super::*;
use std::{collections::BTreeMap, format, string::String};

const SCALAR_12: i128 = 1_000_000_000_000;

struct Dust {
    t: T,
    x: Address,
    x_sac: StellarAssetClient<'static>,
    xt: TokenClient<'static>,
}

/// Our pool with a third, empty reserve X (tUSD's parameters, priced at $1).
fn dust_world() -> Dust {
    let t = setup();
    let e = &t.e;
    let x = e
        .register_stellar_asset_contract_v2(Address::generate(e))
        .address();
    t.oracle.set_feed(&x, &usd_feed());
    let mut cfg = reserve_cfg("TUSD");
    cfg.index = 2;
    t.pool.queue_set_reserve(&x, &cfg);
    // An active pool waits a week before a new reserve: move on and keep the NAV fresh.
    jump(&t, 7 * DAY + 60);
    t.pool.set_reserve(&x);
    Dust {
        x_sac: StellarAssetClient::new(e, &x),
        xt: TokenClient::new(e, &x),
        x,
        t,
    }
}

/// Advance time (5 s per ledger) and re-sign the NAV, which admin may do at any time.
fn jump(t: &T, secs: u64) {
    t.e.ledger().with_mut(|l| {
        l.timestamp += secs;
        l.sequence_number += (secs / 5).max(1) as u32;
    });
    let nav = t
        .oracle
        .lastprice(&nav_oracle::Asset::Stellar(t.tbill.address.clone()))
        .map(|p| p.price)
        .unwrap_or(NAV_WRITTEN_DOWN);
    t.oracle.admin_set_nav(&t.tbill.address, &nav);
}

impl Dust {
    fn actor(&self, x_amount: i128, tbill: i128) -> Address {
        let a = Address::generate(&self.t.e);
        self.x_sac.mint(&a, &x_amount);
        if tbill > 0 {
            self.t.tbill_admin.set_authorized(&a, &true);
            self.t.tbill_admin.mint(&a, &tbill);
            self.submit(&a, &[breq(2, &self.t.tbill.address, tbill)]).unwrap();
        }
        a
    }
    fn submit(&self, who: &Address, reqs: &[BlendRequest]) -> Result<(), ()> {
        let mut v = soroban_sdk::Vec::new(&self.t.e);
        for r in reqs {
            v.push_back(r.clone());
        }
        match self.t.pool.try_submit(who, who, who, &v) {
            Ok(Ok(_)) => Ok(()),
            _ => Err(()),
        }
    }
    fn reserve(&self) -> blend::pool::ReserveData {
        self.t.pool.get_reserve(&self.x).data
    }
    /// b-tokens `who` holds in X, as supply (1) or collateral (2), and its d-tokens.
    fn holdings(&self, who: &Address) -> (i128, i128, i128) {
        let p = self.t.pool.get_positions(who);
        (
            p.supply.get(2).unwrap_or(0),
            p.collateral.get(2).unwrap_or(0),
            p.liabilities.get(2).unwrap_or(0),
        )
    }
    /// Repay every X debt and withdraw every X deposit `who` has.
    fn exit(&self, who: &Address) -> Result<(), ()> {
        let (_, _, d) = self.holdings(who);
        if d > 0 {
            // Repay is capped at the debt; the rest is refunded.
            let bal = self.xt.balance(who);
            self.submit(who, &[breq(5, &self.x, bal)])?;
        }
        let (s, c, _) = self.holdings(who);
        if s > 0 {
            self.submit(who, &[breq(1, &self.x, WITHDRAW_ALL)])?;
        }
        if c > 0 {
            self.submit(who, &[breq(3, &self.x, WITHDRAW_ALL)])?;
        }
        Ok(())
    }
}

/// The Hundred / Sonne move: own the only share, donate, then a victim deposits.
/// In Blend a donation does not raise the share price at all: `gulp` books the surplus as
/// backstop credit, so the victim's shares are priced as before and nothing moves.
#[test]
fn donation_to_an_empty_reserve_does_not_inflate_the_share_price() {
    let d = dust_world();
    let attacker = d.actor(1_000_000 * ONE, 0);
    let victim = d.actor(1_000_000 * ONE, 0);
    let a0 = d.xt.balance(&attacker);
    let v0 = d.xt.balance(&victim);

    // 1. A single unit: the attacker owns the only b-token.
    d.submit(&attacker, &[breq(0, &d.x, 1)]).unwrap();
    jump(&d.t, 30);
    let before = d.reserve();
    assert_eq!(before.b_supply, 1);

    // 2. Donate 100 000 X straight to the pool and have it booked.
    d.xt.transfer(&attacker, &d.t.pool.address, &(100_000 * ONE));
    let gulped = d.t.pool.gulp(&d.x);
    let after = d.reserve();
    assert_eq!(gulped, 100_000 * ONE);
    assert_eq!(after.b_rate, before.b_rate, "the donation moved the share price");
    assert_eq!(after.backstop_credit, before.backstop_credit + gulped);

    // 3. The victim deposits an amount that would round to zero shares at an inflated price.
    let deposit = 42 * ONE;
    d.submit(&victim, &[breq(0, &d.x, deposit)]).unwrap();
    let (vb, _, _) = d.holdings(&victim);
    assert!(vb > 0 && vb * after.b_rate / SCALAR_12 >= deposit - 1, "victim got {vb} b-tokens");

    // 4. The inflated share is worth nothing more as collateral: the attacker borrows
    //    nothing against its one unit (the Sonne finish).
    let borrowed = d.submit(&attacker, &[breq(2, &d.x, 1), breq(4, &d.t.usd.address, 1)]);
    assert!(borrowed.is_err(), "borrowed against a donated share");

    // 5. Both leave. The victim loses at most one unit to rounding; the attacker loses
    //    the donation (it went to the backstop, not to anyone in the reserve).
    d.exit(&victim).unwrap();
    d.exit(&attacker).unwrap();
    let victim_net = d.xt.balance(&victim) - v0;
    let attacker_net = d.xt.balance(&attacker) - a0;
    std::eprintln!("donation stand: victim {victim_net}, attacker {attacker_net} (units of 1e-7)");
    assert!(victim_net >= -1, "victim lost {victim_net}");
    assert!(attacker_net <= -100_000 * ONE, "attacker kept part of the donation: {attacker_net}");
    // The donation is still in the pool, owed to the backstop.
    assert!(d.xt.balance(&d.t.pool.address) >= d.reserve().backstop_credit);
}

/// A donation before anyone has supplied: the first real depositor is not hurt either.
#[test]
fn donation_before_the_first_deposit_is_harmless() {
    let d = dust_world();
    let attacker = d.actor(1_000 * ONE, 0);
    let victim = d.actor(1_000 * ONE, 0);
    d.xt.transfer(&attacker, &d.t.pool.address, &(500 * ONE));
    d.t.pool.gulp(&d.x);
    let rate = d.reserve().b_rate;
    d.submit(&victim, &[breq(0, &d.x, 7)]).unwrap();
    assert_eq!(d.reserve().b_rate, rate);
    let (vb, _, _) = d.holdings(&victim);
    assert_eq!(vb, 7 * SCALAR_12 / rate);
    d.exit(&victim).unwrap();
    assert!(d.xt.balance(&victim) >= 1_000 * ONE - 1);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Outcome {
    Ok,
    Theft,
    Liveness,
    Griefing,
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    /// Mostly dust (1..1000 units), sometimes up to 10^5 tokens.
    fn amount(&mut self) -> i128 {
        if self.below(3) == 0 {
            1 + self.below(100_000 * ONE as u64) as i128
        } else {
            1 + self.below(1_000) as i128
        }
    }
}

/// Random dust in and out of a fresh reserve: an attacker who supplies, borrows, repays,
/// donates and waits for interest, against an honest lender who only supplies and
/// withdraws. Each step checks the reserve is backed; at the end everyone repays and
/// leaves, and the attacker must not be ahead nor the lender behind beyond rounding.
#[test]
fn dust_loops_on_an_empty_reserve_cannot_be_farmed() {
    let seed = std::env::var("FUZZ_SEED").ok().and_then(|v| v.parse().ok()).unwrap_or(0xD057u64);
    let cases = std::env::var("FUZZ_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(120u64);
    let mut r = Rng(seed);
    let mut counts = BTreeMap::<Outcome, u32>::new();
    let mut findings: StdVec<String> = StdVec::new();
    let mut max_b_rate = 0i128;
    for case in 0..cases {
        let d = dust_world();
        let attacker = d.actor(10_000_000 * ONE, 50_000 * ONE);
        let lender = d.actor(10_000_000 * ONE, 0);
        let (a0, l0) = (d.xt.balance(&attacker), d.xt.balance(&lender));
        let mut lender_ops = 0i128;
        let mut donated = false;
        let mut outcome = Outcome::Ok;
        let mut why = String::new();
        // Half the cases first push the share price up with interest: a small market lent
        // out to the hilt for years, so later rounding works on an expensive share.
        if r.below(2) == 0 {
            let s = 1 + r.below(10_000) as i128;
            let _ = d.submit(&attacker, &[breq(0, &d.x, s)]);
            let _ = d.submit(&attacker, &[breq(4, &d.x, s * 94 / 100)]);
            for _ in 0..(1 + r.below(6)) {
                jump(&d.t, 365 * DAY);
                let _ = d.submit(&attacker, &[breq(5, &d.x, 0)]); // touch: accrue
            }
            // Leave dust behind: withdraw most of the supply the interest has grown.
            let _ = d.submit(&attacker, &[breq(5, &d.x, 10_000_000 * ONE)]);
            let _ = d.submit(&attacker, &[breq(1, &d.x, s * (d.reserve().b_rate / SCALAR_12).max(1) - 1)]);
        }
        for step in 0..30 {
            let res = match r.below(9) {
                0 | 1 => d.submit(&attacker, &[breq(if r.below(2) == 0 { 0 } else { 2 }, &d.x, r.amount())]),
                2 => d.submit(&attacker, &[breq(if r.below(2) == 0 { 1 } else { 3 }, &d.x, r.amount())]),
                3 => d.submit(&attacker, &[breq(4, &d.x, r.amount())]),
                4 => d.submit(&attacker, &[breq(5, &d.x, r.amount())]),
                5 => {
                    d.xt.transfer(&attacker, &d.t.pool.address, &r.amount());
                    d.t.pool.gulp(&d.x);
                    donated = true;
                    Ok(())
                }
                6 => {
                    jump(&d.t, 3_600 * (1 + r.below(72)));
                    Ok(())
                }
                7 => {
                    lender_ops += 1;
                    // An honest supply must always go through (no cap is near).
                    let res = d.submit(&lender, &[breq(0, &d.x, r.amount())]);
                    if res.is_err() {
                        outcome = if donated { Outcome::Griefing } else { Outcome::Liveness };
                        why = format!("case {case} step {step}: honest supply refused");
                    }
                    res
                }
                _ => {
                    lender_ops += 1;
                    // May fail only for lack of liquidity (the attacker borrowed it).
                    d.submit(&lender, &[breq(1, &d.x, r.amount())])
                }
            };
            let _ = res;
            let rd = d.reserve();
            max_b_rate = max_b_rate.max(rd.b_rate);
            // Backing: cash + debt covers every share and the backstop's credit.
            let assets = d.xt.balance(&d.t.pool.address) + rd.d_supply * rd.d_rate / SCALAR_12;
            let owed = rd.b_supply * rd.b_rate / SCALAR_12 + rd.backstop_credit;
            if assets + 2 < owed && outcome == Outcome::Ok {
                outcome = Outcome::Theft;
                why = format!("case {case} step {step}: reserve under-backed {assets} < {owed}");
            }
        }
        // Everyone settles: the attacker repays and leaves, then the lender leaves.
        if d.exit(&attacker).is_err() && outcome == Outcome::Ok {
            outcome = Outcome::Liveness;
            why = format!("case {case}: attacker could not settle");
        }
        if d.exit(&lender).is_err() && outcome == Outcome::Ok {
            outcome = Outcome::Liveness;
            why = format!("case {case}: lender could not withdraw");
        }
        let attacker_net = d.xt.balance(&attacker) - a0;
        let lender_net = d.xt.balance(&lender) - l0;
        // Rounding costs the lender at most one share's worth per operation.
        let per_op = d.reserve().b_rate / SCALAR_12 + 1;
        if outcome == Outcome::Ok && (attacker_net > 0 || lender_net < -lender_ops * per_op) {
            outcome = Outcome::Theft;
            why = format!("case {case}: attacker {attacker_net}, lender {lender_net} after {lender_ops} ops");
        }
        *counts.entry(outcome).or_default() += 1;
        if outcome != Outcome::Ok {
            findings.push(why);
        }
    }
    std::eprintln!("dust fuzz seed={seed:#x} cases={cases}: {counts:?}, highest b_rate {max_b_rate}");
    for f in &findings {
        std::eprintln!("  {f}");
    }
    assert_eq!(counts.get(&Outcome::Ok).copied(), Some(cases as u32));
}
