#![no_std]
// The constructor takes every address it will ever use (PLAN.md: fixed at deploy).
#![allow(clippy::too_many_arguments)]
//! Liquidator of last resort for a Blend v2 pool with permissioned fund collateral.
//!
//! Blend lets anyone fill a liquidation auction, but a filler the fund issuer has not
//! authorized receives collateral it can never withdraw (reproduced on testnet). This
//! contract is an issuer-authorized address that, in ONE transaction:
//!
//! 1. fills the user's liquidation auction,
//! 2. repays the debt it took on,
//! 3. withdraws the seized fund tokens to itself,
//! 4. hands them to the redemption desk for dollars at NAV minus the desk fee,
//!
//! and reverts the whole thing unless the dollars received cover the dollars spent plus the
//! required profit (SECURITY-NOTES.md item 10). Profitability is measured from real
//! balance changes, not predicted from Blend's auction math, so a wrong estimate can only
//! cause a revert, never a loss.
//!
//! Hardening (PLAN.md, "Ликвидатор"):
//! - Pool, tokens and desk are fixed at deploy; no call takes them as arguments.
//! - Only the operator key (the keeper bot) can trigger a liquidation; only the owner
//!   changes settings or withdraws, and withdrawals go to the owner only.
//! - Spending is capped by a single-ledger allowance of `max_spend`, reset to 0 afterwards.
//! - A missing, already filled or deleted auction fails with `NoAuction` and changes nothing
//!   (item 11). The bid must be our dollar only; the lot may hold the fund, dollars, or
//!   both (a borrower can post a little tUSD collateral and open such an auction on
//!   themselves to lock out a fund-only filler), and both parts are withdrawn.
//! - An auction past 400 blocks has a zero bid: it is filled without a repay request
//!   (Blend refuses to repay nothing), so a late auction is still cleared by an authorized
//!   filler and the seized fund still goes through the desk.
//! - Pool and desk failures surface as `FillFailed` / `RedeemFailed` instead of an opaque
//!   host error, so the keeper can tell "not yet" from "blocked".
//! - An issuer freeze or clawback anywhere in the flow reverts the whole transaction
//!   (items 8 and 9): Soroban transactions are atomic.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error,
    token::TokenClient,
    vec, Address, Env, IntoVal, Map, Symbol, Vec,
};

const BPS: i128 = 10_000;
/// Highest profit floor the owner may set: 50% of the spend.
pub const MAX_MIN_PROFIT_BPS: u32 = 5_000;
/// Blend auction type of a user liquidation.
const USER_LIQUIDATION: u32 = 0;
// Blend v2 request types (pool/src/pool/actions.rs).
const WITHDRAW_COLLATERAL: u32 = 3;
const REPAY: u32 = 5;
const FILL_USER_LIQUIDATION: u32 = 6;
/// Blend scales an auction's bid down to zero by this many blocks after it starts.
const BID_GONE_AFTER: u32 = 400;
/// "Withdraw everything": Blend caps a withdrawal at the position. Small enough that
/// Blend's b-token conversion (amount x 1e12) cannot overflow.
const WITHDRAW_ALL: i128 = 100_000_000_000_000_000_000; // 1e20

// ----- the slice of the Blend v2 pool interface we use (field names match the pool) -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AuctionData {
    /// Liabilities (d-tokens) the filler takes on, by asset.
    pub bid: Map<Address, i128>,
    /// Collateral (b-tokens) the filler receives, by asset.
    pub lot: Map<Address, i128>,
    /// Ledger the auction started at.
    pub block: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

#[contractclient(name = "PoolClient")]
pub trait Pool {
    fn submit_with_allowance(
        e: Env,
        from: Address,
        spender: Address,
        to: Address,
        requests: Vec<Request>,
    ) -> Positions;
    fn get_auction(e: Env, auction_type: u32, user: Address) -> AuctionData;
    fn get_positions(e: Env, address: Address) -> Positions;
}

#[contractclient(name = "DeskClient")]
pub trait Desk {
    fn redeem(e: Env, holder: Address, fund_in: i128, min_usd_out: i128) -> i128;
    fn quote(e: Env, fund_in: i128) -> i128;
}

// ----- liquidator -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Liquidation {
    /// Dollars paid to the pool to repay the filled debt.
    pub spent: i128,
    /// Fund tokens seized and handed to the desk.
    pub seized: i128,
    /// Dollars the desk paid for them.
    pub redeemed: i128,
    /// `redeemed - spent`.
    pub profit: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Liquidated {
    #[topic]
    pub user: Address,
    pub fill_pct: u32,
    pub spent: i128,
    pub seized: i128,
    pub redeemed: i128,
}

#[contracttype]
enum DataKey {
    Owner,
    Operator,
    Pool,
    Fund,
    Usd,
    Desk,
    MinProfitBps,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum LiquidatorError {
    BadConfig = 1,
    BadArgs = 2,
    NoAuction = 3,
    UnsupportedAuction = 4,
    NotProfitable = 5,
    /// The pool refused the fill/repay/withdraw (e.g. same-ledger fill, frozen or
    /// clawed-back collateral, `max_spend` too small to restore health).
    FillFailed = 6,
    /// The desk refused to value or take the seized fund (stale NAV, window cap,
    /// liquidity, pause, freeze).
    RedeemFailed = 7,
}

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 31 * DAY_IN_LEDGERS;

#[contract]
pub struct Liquidator;

#[contractimpl]
impl Liquidator {
    /// The fund issuer must authorize this contract's address before it can seize fund
    /// collateral; the desk must be authorized too. Fund it with dollars to spend.
    pub fn __constructor(
        e: Env,
        owner: Address,
        operator: Address,
        pool: Address,
        fund: Address,
        usd: Address,
        desk: Address,
        min_profit_bps: u32,
    ) {
        check_min_profit(&e, min_profit_bps);
        let s = e.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Operator, &operator);
        s.set(&DataKey::Pool, &pool);
        s.set(&DataKey::Fund, &fund);
        s.set(&DataKey::Usd, &usd);
        s.set(&DataKey::Desk, &desk);
        s.set(&DataKey::MinProfitBps, &min_profit_bps);
        bump(&e);
    }

    /// Fill `fill_pct` percent (1..=100) of `user`'s liquidation auction, spending at most
    /// `max_spend` dollars, and redeem the seized collateral at the desk. Operator only.
    ///
    /// Reverts with `NotProfitable` unless the desk pays at least
    /// `spent + max(min_profit, spent x min_profit_bps)`. The keeper simulates first and
    /// submits only when that holds; an early auction (small lot) simply reverts.
    pub fn liquidate(
        e: Env,
        user: Address,
        fill_pct: u32,
        max_spend: i128,
        min_profit: i128,
    ) -> Liquidation {
        get::<Address>(&e, DataKey::Operator).require_auth();
        if fill_pct == 0 || fill_pct > 100 || max_spend <= 0 || min_profit < 0 {
            panic_with_error!(&e, LiquidatorError::BadArgs);
        }
        let me = e.current_contract_address();
        let pool_id: Address = get(&e, DataKey::Pool);
        let fund_id: Address = get(&e, DataKey::Fund);
        let usd_id: Address = get(&e, DataKey::Usd);
        let pool = PoolClient::new(&e, &pool_id);
        let fund = TokenClient::new(&e, &fund_id);
        let usd = TokenClient::new(&e, &usd_id);

        // 0. The auction must exist, take on only our dollar debt and pay out only our fund
        //    and/or our dollar.
        let auction = match pool.try_get_auction(&USER_LIQUIDATION, &user) {
            Ok(Ok(a)) => a,
            _ => panic_with_error!(&e, LiquidatorError::NoAuction),
        };
        let within = |m: &Map<Address, i128>, allowed: &[&Address]| {
            !m.is_empty() && m.keys().iter().all(|k| allowed.contains(&&k))
        };
        if !within(&auction.bid, &[&usd_id]) || !within(&auction.lot, &[&fund_id, &usd_id]) {
            panic_with_error!(&e, LiquidatorError::UnsupportedAuction);
        }
        let bid_left = e.ledger().sequence().saturating_sub(auction.block) < BID_GONE_AFTER;

        let usd_before = usd.balance(&me);
        let fund_before = fund.balance(&me);

        // 1-3. Fill, repay, withdraw: one pool call. The pool pulls dollars through an
        // allowance of `max_spend` that expires this ledger and is cleared right after.
        usd.approve(&me, &pool_id, &max_spend, &e.ledger().sequence());
        let mut requests = vec![
            &e,
            Request {
                request_type: FILL_USER_LIQUIDATION,
                address: user.clone(),
                amount: fill_pct as i128,
            },
        ];
        if bid_left {
            requests.push_back(Request {
                request_type: REPAY,
                address: usd_id.clone(),
                amount: max_spend,
            });
        }
        if auction.lot.contains_key(fund_id.clone()) {
            requests.push_back(Request {
                request_type: WITHDRAW_COLLATERAL,
                address: fund_id.clone(),
                amount: WITHDRAW_ALL,
            });
        }
        if auction.lot.contains_key(usd_id.clone()) {
            requests.push_back(Request {
                request_type: WITHDRAW_COLLATERAL,
                address: usd_id.clone(),
                amount: WITHDRAW_ALL,
            });
        }
        if !matches!(
            pool.try_submit_with_allowance(&me, &me, &me, &requests),
            Ok(Ok(_))
        ) {
            panic_with_error!(&e, LiquidatorError::FillFailed);
        }
        usd.approve(&me, &pool_id, &0, &e.ledger().sequence());

        // Net dollars out: repaid debt minus any dollar collateral seized. Negative when the
        // seized dollars exceed the repay (late fill of a lot that holds dollars).
        let spent = usd_before - usd.balance(&me);
        let seized = fund.balance(&me) - fund_before;

        // 4. Value the seizure at the desk and require the profit before redeeming.
        let floor_bps: u32 = get(&e, DataKey::MinProfitBps);
        let required = min_profit.max(ceil_bps(spent.max(0), floor_bps));
        let min_out = spent + required;
        if seized <= 0 {
            // Dollars only: the seized dollars themselves must cover the repay and profit.
            if min_out > 0 || (spent == 0 && required == 0) {
                panic_with_error!(&e, LiquidatorError::NotProfitable);
            }
            return finish(&e, user, fill_pct, spent, 0, 0);
        }
        let desk_id: Address = get(&e, DataKey::Desk);
        let desk = DeskClient::new(&e, &desk_id);
        // No usable NAV at the desk means the seizure cannot be valued: refuse.
        // (Blend itself fills liquidations without reading the price.)
        let value = match desk.try_quote(&seized) {
            Ok(Ok(v)) => v,
            _ => panic_with_error!(&e, LiquidatorError::RedeemFailed),
        };
        if value < min_out {
            panic_with_error!(&e, LiquidatorError::NotProfitable);
        }
        // The desk pulls the fund tokens from us inside its own call: pre-authorize
        // exactly that one transfer.
        e.authorize_as_current_contract(vec![
            &e,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: fund_id,
                    fn_name: Symbol::new(&e, "transfer"),
                    args: (me.clone(), desk_id, seized).into_val(&e),
                },
                sub_invocations: vec![&e],
            }),
        ]);
        let redeemed = match desk.try_redeem(&me, &seized, &min_out.max(0)) {
            Ok(Ok(v)) => v,
            _ => panic_with_error!(&e, LiquidatorError::RedeemFailed),
        };
        finish(&e, user, fill_pct, spent, seized, redeemed)
    }

    // ----- owner -----

    pub fn set_operator(e: Env, operator: Address) {
        owner(&e).require_auth();
        e.storage().instance().set(&DataKey::Operator, &operator);
        bump(&e);
    }

    pub fn set_min_profit_bps(e: Env, min_profit_bps: u32) {
        owner(&e).require_auth();
        check_min_profit(&e, min_profit_bps);
        e.storage()
            .instance()
            .set(&DataKey::MinProfitBps, &min_profit_bps);
        bump(&e);
    }

    /// Send `amount` of `token` to the owner. There is no other way out.
    pub fn withdraw(e: Env, token: Address, amount: i128) {
        let owner = owner(&e);
        owner.require_auth();
        TokenClient::new(&e, &token).transfer(&e.current_contract_address(), &owner, &amount);
        bump(&e);
    }

    // ----- reads -----

    pub fn owner(e: Env) -> Address {
        owner(&e)
    }

    pub fn operator(e: Env) -> Address {
        get(&e, DataKey::Operator)
    }

    pub fn min_profit_bps(e: Env) -> u32 {
        get(&e, DataKey::MinProfitBps)
    }
}

fn finish(
    e: &Env,
    user: Address,
    fill_pct: u32,
    spent: i128,
    seized: i128,
    redeemed: i128,
) -> Liquidation {
    Liquidated {
        user,
        fill_pct,
        spent,
        seized,
        redeemed,
    }
    .publish(e);
    bump(e);
    Liquidation {
        spent,
        seized,
        redeemed,
        profit: redeemed - spent,
    }
}

fn get<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(e: &Env, key: DataKey) -> V {
    e.storage().instance().get(&key).unwrap()
}

fn owner(e: &Env) -> Address {
    get(e, DataKey::Owner)
}

fn bump(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn check_min_profit(e: &Env, bps: u32) {
    if bps > MAX_MIN_PROFIT_BPS {
        panic_with_error!(e, LiquidatorError::BadConfig);
    }
}

/// `amount x bps / 10_000`, rounded up.
fn ceil_bps(amount: i128, bps: u32) -> i128 {
    (amount * bps as i128 + BPS - 1) / BPS
}

#[cfg(test)]
mod test;
