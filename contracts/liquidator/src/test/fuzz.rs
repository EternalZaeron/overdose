//! Differential fuzzing of the liquidator against the real Blend v2 wasm.
//!
//! Each point builds the same random world twice (the test Env is deterministic, so both
//! copies hold identical addresses and state):
//!
//! - the **probe** world: an issuer-approved account sends Blend exactly the requests the
//!   liquidator would (fill, repay, withdraw), directly. That gives the true dollars spent
//!   and fund seized, straight from Blend's own rounding, whatever the outcome;
//! - the **real** world: our liquidator runs the same fill.
//!
//! The reference decision follows the contract's specification with exact integers:
//! accept iff the desk's floor value of the seizure covers `spent + max(min_profit,
//! ceil(spent x bps))`, and the desk's quota and liquidity can pay it. Disagreements:
//!
//! - THEFT: the liquidator accepted a fill the reference rejects, booked numbers that differ
//!   from Blend's or the desk's, or left anything behind (tokens, a pool position, an
//!   allowance). Money would move the wrong way.
//! - LIVENESS: the reference accepts, the liquidator refuses. The auction stays open.
//! - GRIEFING: a LIVENESS point that only appears after a third party acted first
//!   (donation, a competing partial fill, a holder draining the desk).
//! - wrong-error: both refuse, with a different reason (no money moves; logged only).
//!
//! `FUZZ_SEED` / `FUZZ_CASES` change the run; the default is fixed and reproducible.

use super::*;
use std::{collections::BTreeMap, format, string::String};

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
    fn range(&mut self, lo: i128, hi: i128) -> i128 {
        lo + (self.next() as i128 % (hi - lo + 1)).abs()
    }
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Adversary {
    None,
    DonateUsd,
    DonateFund,
    CompetingFill,
    DrainDesk,
}

#[derive(Clone, Debug)]
struct Point {
    collateral: i128,
    borrow: i128,
    nav_after: i128,
    fee_bps: u32,
    min_profit_bps: u32,
    min_profit: i128,
    blocks: u32,
    fill_pct: u32,
    max_spend: i128,
    usd_collateral: i128,
    adversary: Adversary,
    /// Put the profit requirement right at the true profit (+-2 units), once the probe has
    /// measured it: 0 = random settings, 1 = via min_profit, 2 = via min_profit_bps.
    boundary: u8,
    boundary_shift: i128,
}

fn random_point(r: &mut Rng) -> Point {
    let collateral = r.range(200 * ONE, 50_000 * ONE);
    // Borrow r x the limit at $1 (c 0.9 x l 0.95 = 0.855), then a NAV between the oracle's
    // floor and r: the position is under water.
    let ratio_bps = r.range(9_050, 9_850);
    let borrow = collateral * 8_550 / 10_000 * ratio_bps / 10_000;
    let nav_after = r.range(9_000_000, ONE * ratio_bps / 10_000 - 20_000);
    let blocks = match r.below(6) {
        0 => r.range(1, 120) as u32,
        1 => r.range(380, 420) as u32, // around the bid's end
        2 => r.range(400, 700) as u32, // bid gone: dollars free
        _ => r.range(1, 450) as u32,
    };
    Point {
        collateral,
        borrow,
        nav_after,
        fee_bps: match r.below(3) {
            0 => 50,
            1 => redemption_desk::MAX_FEE_BPS,
            _ => r.below(redemption_desk::MAX_FEE_BPS as u64 + 1) as u32,
        },
        min_profit_bps: match r.below(3) {
            0 => 0,
            _ => r.below(400) as u32,
        },
        min_profit: if r.below(4) == 0 { r.range(1, 50 * ONE) } else { 0 },
        blocks,
        fill_pct: if r.below(3) == 0 { r.range(1, 100) as u32 } else { 100 },
        max_spend: match r.below(4) {
            0 => r.range(1, borrow),
            _ => 20_000 * ONE,
        },
        usd_collateral: if r.below(5) == 0 { r.range(1, 500 * ONE) } else { 0 },
        boundary: r.below(3) as u8,
        boundary_shift: r.range(-2, 2),
        adversary: match r.below(8) {
            0 => Adversary::DonateUsd,
            1 => Adversary::DonateFund,
            2 => Adversary::CompetingFill,
            3 => Adversary::DrainDesk,
            _ => Adversary::None,
        },
    }
}

/// The world for one point, up to just before the fill. None if Blend opens no auction.
fn world(p: &Point) -> Option<T> {
    let t = try_setup_with(Scenario {
        collateral: p.collateral,
        borrow: p.borrow,
        nav_after: p.nav_after,
        alice_usd_collateral: p.usd_collateral,
        ..Scenario::default()
    })?;
    t.desk.set_config(&DeskConfig {
        fee_bps: p.fee_bps,
        ..t.desk.config()
    });
    t.blocks(p.blocks);
    let usd_sac = StellarAssetClient::new(&t.e, &t.usd.address);
    match p.adversary {
        Adversary::None => {}
        Adversary::DonateUsd => usd_sac.mint(&t.liq.address, &(1_234 * ONE)),
        Adversary::DonateFund => t.tbill_admin.mint(&t.liq.address, &(77 * ONE)),
        Adversary::CompetingFill => {
            // An approved competitor takes 30% first (fill + repay in one submit).
            let rival = Address::generate(&t.e);
            t.tbill_admin.set_authorized(&rival, &true);
            usd_sac.mint(&rival, &(20_000 * ONE));
            let _ = t.pool.try_submit(
                &rival,
                &rival,
                &rival,
                &vec![&t.e, breq(6, &t.alice, 30), breq(5, &t.usd.address, 20_000 * ONE)],
            );
        }
        Adversary::DrainDesk => {
            // A holder redeems as much as the shared window allows.
            let holder = Address::generate(&t.e);
            t.tbill_admin.set_authorized(&holder, &true);
            t.tbill_admin.mint(&holder, &(60_000 * ONE));
            let room = t.desk.window_remaining();
            let fund_in = room * ONE / t.oracle.lastprice(&nav_oracle::Asset::Stellar(t.tbill.address.clone())).unwrap().price;
            let _ = t.desk.try_redeem(&holder, &fund_in.min(60_000 * ONE), &0);
        }
    }
    Some(t)
}

#[derive(Debug)]
enum Probe {
    Failed,
    Filled { spent: i128, seized: i128 },
}

/// The same requests the liquidator sends, by an approved account, straight to Blend.
fn probe(t: &T, p: &Point) -> Probe {
    let Some(a) = t.auction() else { return Probe::Failed };
    let me = Address::generate(&t.e);
    t.tbill_admin.set_authorized(&me, &true);
    let inventory = t.usd.balance(&t.liq.address);
    StellarAssetClient::new(&t.e, &t.usd.address).mint(&me, &inventory);
    let mut reqs = vec![&t.e, breq(6, &t.alice, p.fill_pct as i128)];
    if t.e.ledger().sequence() - a.block < BID_GONE_AFTER {
        reqs.push_back(breq(5, &t.usd.address, p.max_spend.min(inventory)));
    }
    if a.lot.contains_key(t.tbill.address.clone()) {
        reqs.push_back(breq(3, &t.tbill.address, WITHDRAW_ALL));
    }
    if a.lot.contains_key(t.usd.address.clone()) {
        reqs.push_back(breq(3, &t.usd.address, WITHDRAW_ALL));
    }
    let (u0, f0) = (t.usd.balance(&me), t.tbill.balance(&me));
    match t.pool.try_submit(&me, &me, &me, &reqs) {
        Ok(Ok(_)) => Probe::Filled {
            spent: u0 - t.usd.balance(&me),
            seized: t.tbill.balance(&me) - f0,
        },
        _ => Probe::Failed,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Class {
    AgreeAccept,
    AgreeReject,
    WrongError,
    Theft,
    Liveness,
    Griefing,
    NoAuction,
}

/// Expected outcome: Ok(redeemed) or the error the specification implies.
/// The desk's exact floor value of `seized` fund tokens.
fn desk_value(t: &T, p: &Point, seized: i128) -> i128 {
    let nav = t
        .oracle
        .lastprice(&nav_oracle::Asset::Stellar(t.tbill.address.clone()))
        .unwrap()
        .price;
    seized * nav * (10_000 - p.fee_bps as i128) / (ONE * 10_000)
}

/// The settings the liquidator runs with: random, or placed at the true profit.
fn settings(t: &T, p: &Point, pr: &Probe) -> (u32, i128) {
    let Probe::Filled { spent, seized } = *pr else { return (p.min_profit_bps, p.min_profit) };
    let profit = desk_value(t, p, seized) - spent;
    match p.boundary {
        1 => (0, (profit + p.boundary_shift).max(0)),
        2 if spent > 0 && profit >= 0 => {
            let bps = profit * 10_000 / spent + p.boundary_shift;
            (bps.clamp(0, MAX_MIN_PROFIT_BPS as i128) as u32, 0)
        }
        _ => (p.min_profit_bps, p.min_profit),
    }
}

fn reference(t: &T, p: &Point, pr: &Probe) -> Result<i128, LiquidatorError> {
    let (spent, seized) = match pr {
        Probe::Failed => return Err(LiquidatorError::FillFailed),
        Probe::Filled { spent, seized } => (*spent, *seized),
    };
    let (bps, min_profit) = settings(t, p, pr);
    let bps = bps as i128;
    let required = min_profit.max((spent.max(0) * bps + 9_999) / 10_000);
    let min_out = spent + required;
    if seized == 0 {
        return if min_out > 0 || (spent == 0 && required == 0) {
            Err(LiquidatorError::NotProfitable)
        } else {
            Ok(0)
        };
    }
    let value = desk_value(t, p, seized);
    if value < min_out {
        return Err(LiquidatorError::NotProfitable);
    }
    let liquidity = t.usd.balance(&t.desk.address);
    if value > t.desk.liquidator_remaining() || value > liquidity {
        return Err(LiquidatorError::RedeemFailed);
    }
    Ok(value)
}

fn run_point(i: u64, p: &Point) -> (Class, Option<String>) {
    let Some(probe_world) = world(p) else { return (Class::NoAuction, None) };
    let real = world(p).expect("deterministic world");
    assert_eq!(probe_world.auction(), real.auction(), "worlds diverged");
    if real.auction().is_none() {
        return (Class::NoAuction, None); // the competitor took it all
    }
    let pr = probe(&probe_world, p);
    let want = reference(&real, p, &pr);

    let (bps, min_profit) = settings(&real, p, &pr);
    real.liq.set_min_profit_bps(&bps);
    let before = real.snapshot();
    let got = match real.liq.try_liquidate(&real.alice, &p.fill_pct, &p.max_spend, &min_profit) {
        Ok(Ok(r)) => Ok(r),
        Err(Ok(err)) => Err(LiquidatorError::try_from(err).expect("liquidator error")),
        other => panic!("#{i} unexpected host result {other:?}"),
    };
    let detail = |why: &str| {
        format!("#{i} {why}: {p:?} probe={pr:?} bps={bps} min_profit={min_profit} want={want:?} got={got:?}")
    };

    match (&want, &got) {
        (Ok(value), Ok(r)) => {
            let Probe::Filled { spent, seized } = pr else { unreachable!() };
            let after = real.snapshot();
            let books_match = r.spent == spent && r.seized == seized && r.redeemed == *value;
            let clean = after.liq_usd == before.liq_usd + r.redeemed - r.spent
                && after.liq_tbill == before.liq_tbill
                && !after.liq_has_positions
                && real.usd.allowance(&real.liq.address, &real.pool.address) == 0;
            if books_match && clean && r.profit >= 0 {
                (Class::AgreeAccept, None)
            } else {
                (Class::Theft, Some(detail("accepted with wrong books or leftovers")))
            }
        }
        (Err(_), Ok(_)) => (Class::Theft, Some(detail("accepted what the reference rejects"))),
        (Ok(_), Err(_)) => {
            let class = if p.adversary == Adversary::None { Class::Liveness } else { Class::Griefing };
            (class, Some(detail("refused a profitable fill")))
        }
        (Err(w), Err(g)) => {
            // A refusal must leave everything as it was.
            if real.snapshot() != before {
                return (Class::Theft, Some(detail("refused but state changed")));
            }
            if w == g {
                (Class::AgreeReject, None)
            } else {
                (Class::WrongError, Some(detail("different refusal")))
            }
        }
    }
}

#[test]
fn liquidator_decisions_match_exact_reference() {
    let seed = env_u64("FUZZ_SEED", 0x11C0_FFEE);
    let cases = env_u64("FUZZ_CASES", 160);
    let mut r = Rng(seed);
    let mut counts = BTreeMap::<Class, u32>::new();
    let mut by_adversary = BTreeMap::<Adversary, u32>::new();
    let mut findings = StdVec::new();
    for i in 0..cases {
        let p = random_point(&mut r);
        let (class, why) = run_point(i, &p);
        *counts.entry(class).or_default() += 1;
        if class != Class::NoAuction {
            *by_adversary.entry(p.adversary).or_default() += 1;
        }
        if let Some(w) = why {
            if findings.len() < 15 {
                findings.push(w);
            }
        }
    }
    std::eprintln!("liquidator fuzz seed={seed:#x} cases={cases}: {counts:?}");
    std::eprintln!("  points by adversary: {by_adversary:?}");
    for f in &findings {
        std::eprintln!("  {f}");
    }
    // A different refusal moves no money, but means the code strays from its specification.
    for bad in [Class::Theft, Class::Liveness, Class::Griefing, Class::WrongError] {
        assert_eq!(counts.get(&bad), None, "{bad:?} found");
    }
    assert!(counts.get(&Class::AgreeAccept).copied().unwrap_or(0) > cases as u32 / 10, "too few accepted points to mean anything");
}

/// `ceil_bps` against exact ceiling division, on small values (every remainder) and on
/// random large ones. A one-unit rounding slip here would hand the keeper a fill one unit
/// below its floor; the full-scenario fuzz rarely lands on that exact boundary.
#[test]
fn ceil_bps_is_exact_ceiling() {
    for amount in 0..20_000i128 {
        for bps in [0u32, 1, 7, 50, 333, 4_999, 5_000] {
            let exact = (amount * bps as i128 + 9_999) / 10_000;
            let lower = amount * bps as i128 / 10_000;
            let got = ceil_bps(amount, bps);
            assert_eq!(got, exact, "{amount} x {bps}");
            assert!(got * 10_000 >= amount * bps as i128 && got - lower <= 1);
        }
    }
    let mut r = Rng(7);
    for _ in 0..100_000 {
        let amount = (r.next() as i128) << 20; // up to ~1.9e25: any real spend
        let bps = r.below(MAX_MIN_PROFIT_BPS as u64 + 1) as u32;
        let got = ceil_bps(amount, bps);
        assert!(got * 10_000 >= amount * bps as i128);
        assert!((got - 1) * 10_000 < amount * bps as i128);
    }
}
