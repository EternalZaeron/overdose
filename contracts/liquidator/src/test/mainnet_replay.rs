//! Real Blend v2 liquidation auctions from Stellar mainnet, replayed on a fork.
//!
//! The fork is the FixedV2 pool (CAJJZ…YBXBD) at ledger 65827839, 2026-12-04 23:02 UTC,
//! in the middle of an XLM liquidation cascade. `stellar snapshot create` took it from the
//! history archive; `testdata/mainnet/README.md` says how, and how it was cut down to the
//! pool, its reserves and the accounts of these auctions. The pool's code on mainnet has
//! the same hash as `testdata/blend/pool.wasm` (a41fc53d…), so the fork runs the real code.
//!
//! The snapshot tool found no account entries for Circle's USDC and EURC issuers, which
//! the token contracts read (only their flags) when a new holder appears; those two entries
//! were fetched from mainnet RPC on 2026-12-18 and added (flags 2, revocable).
//!
//! `testdata/mainnet/fills.json` lists the 20 `fill_auction` events of that cascade, with the
//! transaction, ledger, filler and the exact d-tokens / b-tokens filled. Twelve of them fill
//! auctions that were already open at the snapshot. Those are replayed in their real order,
//! at their real ledgers, by their real fillers:
//!
//! 1. `real_fills_reproduce_on_the_fork`: every fill is applied as it happened and must take
//!    exactly the event's amounts out of the borrower's position. That proves the fork.
//! 2. `our_liquidator_on_real_auctions`: for each fill, a fresh fork replays the fills
//!    before it, then our liquidator takes the same auction, at the same ledger and percent,
//!    in place of the real filler. The XLM it seizes is sold to a desk at the pool oracle's
//!    XLM price at the snapshot. Its decision is checked against an exact reference.

use super::*;
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, testutils::EnvTestConfig};
use std::{format, io::Read, string::String};

const SNAPSHOT_GZ: &[u8] = include_bytes!("../../testdata/mainnet/fixed-v2-65827839.json.gz");
const FILLS: &str = include_str!("../../testdata/mainnet/fills.json");
const SNAPSHOT_LEDGER: u32 = 65_827_839;
const POOL: &str = "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD";
const XLM: &str = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC: &str = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const EURC: &str = "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV";
const SCALAR_12: i128 = 1_000_000_000_000;
/// XLM in USD, 7 decimals: the pool's own oracle (aggregator CCVTV… over Reflector)
/// at the snapshot, read by `print_real_oracle_prices`.
const XLM_USD: i128 = XLM_USD_AT_SNAPSHOT;
include!("../../testdata/mainnet/price.rs");

fn load() -> Env {
    let mut json = String::new();
    flate2::read::GzDecoder::new(SNAPSHOT_GZ)
        .read_to_string(&mut json)
        .unwrap();
    let snap = soroban_ledger_snapshot::LedgerSnapshot::read(json.as_bytes()).unwrap();
    let mut e = Env::from_ledger_snapshot(snap);
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.cost_estimate().budget().reset_unlimited();
    e.mock_all_auths();
    // The snapshot holds no code; the pool's code is this wasm, byte for byte.
    e.deployer().upload_contract_wasm(blend::pool::WASM);
    // Blend prices a filler that keeps the positions (health check). The pool's oracle is
    // third-party code we do not ship: at its address stands a feed that returns what the
    // real one returned on this fork (see `print_real_oracle_prices` and price.rs).
    e.register_at(&addr(&e, ORACLE), PoolOracle, ());
    e
}

/// The FixedV2 pool's oracle (aggregator over Reflector).
const ORACLE: &str = "CCVTVW2CVA7JLH4ROQGP3CU4T3EXVCK66AZGSM4MUQPXAI4QHCZPOATS";

#[contract]
pub struct PoolOracle;
#[contractimpl]
impl PoolOracle {
    pub fn lastprice(e: Env, asset: nav_oracle::Asset) -> Option<Px> {
        let nav_oracle::Asset::Stellar(a) = asset else { return None };
        let price = if a == addr(&e, XLM) {
            XLM_USD_AT_SNAPSHOT
        } else if a == addr(&e, USDC) {
            USDC_USD_AT_SNAPSHOT
        } else if a == addr(&e, EURC) {
            EURC_USD_AT_SNAPSHOT
        } else {
            return None;
        };
        Some(Px { price, timestamp: REFLECTOR_RECORD_AT })
    }
    pub fn decimals(_e: Env) -> u32 {
        7
    }
}

fn addr(e: &Env, s: &str) -> Address {
    Address::from_str(e, s)
}

fn asset(e: &Env, sym: &str) -> Address {
    addr(e, match sym {
        "XLM" => XLM,
        "USDC" => USDC,
        "EURC" => EURC,
        other => panic!("unknown asset {other}"),
    })
}

#[derive(Clone, Debug)]
struct Fill {
    tx: String,
    ledger: u32,
    timestamp: u64,
    user: String,
    filler: String,
    func: String,
    pct: u32,
    auction_block: u32,
    bid: StdVec<(String, i128)>,
    lot: StdVec<(String, i128)>,
}

fn fills() -> StdVec<Fill> {
    let v: serde_json::Value = serde_json::from_str(FILLS).unwrap();
    let amounts = |m: &serde_json::Value| {
        m.as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap().parse::<i128>().unwrap()))
            .collect::<StdVec<_>>()
    };
    v["fills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| Fill {
            tx: f["tx"].as_str().unwrap().into(),
            ledger: f["ledger"].as_u64().unwrap() as u32,
            timestamp: f["timestamp"].as_u64().unwrap(),
            user: f["user"].as_str().unwrap().into(),
            filler: f["filler"].as_str().unwrap().into(),
            func: f["fn"].as_str().unwrap().into(),
            pct: f["pct"].as_u64().unwrap() as u32,
            auction_block: f["auction_block"].as_u64().unwrap() as u32,
            bid: amounts(&f["bid"]),
            lot: amounts(&f["lot"]),
        })
        .collect()
}

/// Fills of auctions that were open at the snapshot, in chain order.
fn replayable() -> StdVec<Fill> {
    fills()
        .into_iter()
        .filter(|f| f.ledger > SNAPSHOT_LEDGER && f.auction_block <= SNAPSHOT_LEDGER)
        .collect()
}

fn at(e: &Env, f: &Fill) {
    e.ledger().with_mut(|l| {
        l.sequence_number = f.ledger;
        l.timestamp = f.timestamp;
    });
}

fn index(pool: &BlendPool, a: &Address) -> u32 {
    pool.get_reserve(a).config.index
}

/// The fill as it happened. GDBVQ… sent `submit([fill])` itself (tx args); the contract
/// fillers sent fill + repay of every bid asset + withdraw of every lot asset through
/// `submit_with_allowance` (as in tx d07d62e7…); only the fill touches the auction.
fn apply_real(e: &Env, pool: &BlendPool, f: &Fill) {
    let user = addr(e, &f.user);
    let filler = addr(e, &f.filler);
    let mut reqs = vec![e, breq(6, &user, f.pct as i128)];
    if f.func != "submit" {
        for (sym, _) in &f.bid {
            let a = asset(e, sym);
            StellarAssetClient::new(e, &a).mint(&filler, &(10_000_000 * ONE));
            reqs.push_back(breq(5, &a, 10_000_000 * ONE));
        }
        for (sym, _) in &f.lot {
            reqs.push_back(breq(3, &asset(e, sym), WITHDRAW_ALL));
        }
    }
    let before = pool.get_positions(&user);
    pool.submit(&filler, &filler, &filler, &reqs);
    let after = pool.get_positions(&user);
    for (sym, amount) in &f.bid {
        let i = index(pool, &asset(e, sym));
        let taken = before.liabilities.get(i).unwrap_or(0) - after.liabilities.get(i).unwrap_or(0);
        assert_eq!(taken, *amount, "tx {}: {sym} d-tokens filled", f.tx);
    }
    for (sym, amount) in &f.lot {
        let i = index(pool, &asset(e, sym));
        let taken = before.collateral.get(i).unwrap_or(0) - after.collateral.get(i).unwrap_or(0);
        assert_eq!(taken, *amount, "tx {}: {sym} b-tokens filled", f.tx);
    }
}

#[test]
fn real_fills_reproduce_on_the_fork() {
    let e = load();
    let pool = BlendPool::new(&e, &addr(&e, POOL));
    let fs = replayable();
    assert_eq!(fs.len(), 12);
    for f in &fs {
        at(&e, f);
        apply_real(&e, &pool, f);
    }
    std::eprintln!("{} real fills reproduced exactly on the fork", fs.len());
}

// ----- a fixed-price SEP-40 feed for the desk -----

#[contracttype]
#[derive(Clone)]
pub struct Px {
    pub price: i128,
    pub timestamp: u64,
}

#[contract]
pub struct ReplayOracle;
#[contractimpl]
impl ReplayOracle {
    pub fn __constructor(e: Env, price: i128) {
        e.storage().instance().set(&0u32, &price);
    }
    pub fn lastprice(e: Env, _asset: nav_oracle::Asset) -> Option<Px> {
        Some(Px {
            price: e.storage().instance().get(&0u32).unwrap(),
            timestamp: e.ledger().timestamp(),
        })
    }
    pub fn decimals(_e: Env) -> u32 {
        7
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Agree,
    Theft,
    Liveness,
}

/// Our stack on the fork: a desk buying XLM for USDC at XLM_USD less 0.5%, and our
/// liquidator for (pool FixedV2, fund XLM, dollars USDC), with 100k USDC to spend.
fn deploy_ours(e: &Env) -> (LiquidatorClient<'static>, RedemptionDeskClient<'static>) {
    let (xlm, usdc) = (addr(e, XLM), addr(e, USDC));
    let oracle = e.register(ReplayOracle, (XLM_USD,));
    let desk = RedemptionDeskClient::new(
        e,
        &e.register(
            RedemptionDesk,
            (
                Address::generate(e),
                xlm.clone(),
                usdc.clone(),
                oracle,
                DeskConfig {
                    fee_bps: 50,
                    window: 86_400,
                    window_cap: 100_000_000 * ONE,
                    liquidator_cap: 100_000_000 * ONE,
                },
            ),
        ),
    );
    let liq = LiquidatorClient::new(
        e,
        &e.register(
            Liquidator,
            (
                Address::generate(e),
                Address::generate(e),
                addr(e, POOL),
                xlm,
                usdc.clone(),
                desk.address.clone(),
                0u32,
            ),
        ),
    );
    desk.set_liquidator(&liq.address);
    let usdc_sac = StellarAssetClient::new(e, &usdc);
    usdc_sac.mint(&desk.address, &(10_000_000 * ONE));
    usdc_sac.mint(&liq.address, &(100_000 * ONE));
    (liq, desk)
}

#[test]
fn our_liquidator_on_real_auctions() {
    let fs = replayable();
    let mut table = StdVec::<String>::new();
    let mut verdicts = StdVec::new();
    for (i, f) in fs.iter().enumerate() {
        let e = load();
        let pool = BlendPool::new(&e, &addr(&e, POOL));
        for prior in &fs[..i] {
            at(&e, prior);
            apply_real(&e, &pool, prior);
        }
        at(&e, f);
        let (liq, desk) = deploy_ours(&e);
        let user = addr(&e, &f.user);
        let usdc = addr(&e, USDC);
        let xlm = addr(&e, XLM);

        // Exact reference from the event's amounts and the reserves' rates at this ledger.
        let supported = f.bid.iter().all(|(s, _)| s == "USDC") && f.lot.iter().all(|(s, _)| s == "XLM" || s == "USDC");
        let reference: Result<(i128, i128, i128), LiquidatorError> = if !supported {
            Err(LiquidatorError::UnsupportedAuction)
        } else {
            let d_rate = pool.get_reserve(&usdc).data.d_rate;
            let b_rate = pool.get_reserve(&xlm).data.b_rate;
            let bid = f.bid.iter().map(|(_, a)| *a).sum::<i128>();
            let lot = f.lot.iter().filter(|(s, _)| s == "XLM").map(|(_, a)| *a).sum::<i128>();
            // Blend rounds a repayment up and a withdrawal down.
            let spent = (bid * d_rate + SCALAR_12 - 1) / SCALAR_12;
            let seized = lot * b_rate / SCALAR_12;
            let value = seized * XLM_USD * 9_950 / (ONE * 10_000);
            if value < spent {
                Err(LiquidatorError::NotProfitable)
            } else {
                Ok((spent, seized, value))
            }
        };

        let got = match liq.try_liquidate(&user, &f.pct, &(100_000 * ONE), &0) {
            Ok(Ok(r)) => Ok(r),
            Err(Ok(err)) => Err(LiquidatorError::try_from(err).unwrap()),
            other => panic!("tx {}: host error {other:?}", f.tx),
        };
        let verdict = match (&reference, &got) {
            (Ok((spent, seized, value)), Ok(r)) => {
                if r.spent == *spent && r.seized == *seized && r.redeemed == *value && r.profit >= 0 {
                    Verdict::Agree
                } else {
                    Verdict::Theft
                }
            }
            (Err(_), Ok(_)) => Verdict::Theft,
            (Ok(_), Err(_)) => Verdict::Liveness,
            (Err(w), Err(g)) if w == g => Verdict::Agree,
            (Err(_), Err(_)) => Verdict::Liveness,
        };
        let outcome = match &got {
            Ok(r) => format!(
                "filled: paid {} USDC, seized {} XLM, desk paid {} USDC, profit {} USDC",
                fmt7(r.spent),
                fmt7(r.seized),
                fmt7(r.redeemed),
                fmt7(r.profit)
            ),
            Err(err) => format!("refused: {err:?} (reverts, nothing moves)"),
        };
        let _ = desk;
        table.push(format!(
            "| {} | `{}…` | {} | {}% | {} | {} | {:?} |",
            f.ledger,
            &f.tx[..8],
            f.ledger - f.auction_block,
            f.pct,
            f.bid.iter().map(|(s, _)| s.as_str()).collect::<StdVec<_>>().join("+"),
            outcome,
            verdict
        ));
        verdicts.push(verdict);
    }
    std::eprintln!("| ledger | real tx | blocks into auction | pct | bid | our liquidator | verdict |");
    std::eprintln!("|---|---|---|---|---|---|---|");
    for row in &table {
        std::eprintln!("{row}");
    }
    assert!(verdicts.iter().all(|v| *v == Verdict::Agree), "{verdicts:?}");
}

fn fmt7(v: i128) -> String {
    let sign = if v < 0 { "-" } else { "" };
    let v = v.abs();
    format!("{sign}{}.{:04}", v / ONE, (v % ONE) / 1_000)
}

// ----- where XLM_USD comes from -----

#[contractclient(name = "Sep40Client")]
#[allow(dead_code)]
trait Sep40 {
    fn lastprice(e: Env, asset: nav_oracle::Asset) -> Option<Px>;
}

/// Reads the pool oracle's prices on the fork with the real oracle code. The two wasm files
/// are not in the repository (third-party code): fetch them with
/// `stellar contract fetch --id <id> --network mainnet` into a folder and run
/// `MAINNET_WASM_DIR=<folder> cargo test --release print_real_oracle_prices -- --ignored --nocapture`.
#[test]
#[ignore]
fn print_real_oracle_prices() {
    let dir = std::env::var("MAINNET_WASM_DIR").expect("MAINNET_WASM_DIR");
    let e = load();
    for id in [
        "CCVTVW2CVA7JLH4ROQGP3CU4T3EXVCK66AZGSM4MUQPXAI4QHCZPOATS",
        "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN",
    ] {
        let bytes = std::fs::read(format!("{dir}/{id}.wasm")).unwrap();
        e.deployer()
            .upload_contract_wasm(soroban_sdk::Bytes::from_slice(&e, &bytes));
    }
    let oracle = Sep40Client::new(&e, &addr(&e, "CCVTVW2CVA7JLH4ROQGP3CU4T3EXVCK66AZGSM4MUQPXAI4QHCZPOATS"));
    for sym in ["XLM", "USDC", "EURC"] {
        let p = oracle.lastprice(&nav_oracle::Asset::Stellar(asset(&e, sym)));
        std::eprintln!(
            "{sym} at the snapshot: {:?}",
            p.map(|p| (p.price, p.timestamp))
        );
    }
    for f in replayable() {
        at(&e, &f);
        let p = oracle.try_lastprice(&nav_oracle::Asset::Stellar(asset(&e, "XLM")));
        std::eprintln!("XLM at ledger {}: {:?}", f.ledger, p.map(|r| r.map(|o| o.map(|p| p.price))));
    }
}
