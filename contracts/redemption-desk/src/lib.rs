#![no_std]
//! Redemption desk: stands in for the fund issuer's redemption window.
//!
//! An issuer-authorized holder hands in fund tokens and receives dollars at
//! `NAV x (1 - fee)`, priced by the NAV oracle. The liquidator of last resort relies on it
//! to turn seized collateral back into the dollars it spent repaying debt.
//!
//! Rules (SECURITY-NOTES.md, checklist item 12):
//! - Never pays more than `NAV x (1 - fee)`: one floor division at the end, so every
//!   rounding goes in the desk's favour.
//! - No usable NAV (stale, missing, non-positive) means no redemption: fails closed.
//! - Payouts are capped per time window, so a wrong NAV or a drained key cannot empty the
//!   desk in one go.
//! - The liquidator of last resort has its own quota per window, and other holders cannot
//!   take the desk's dollars below what is left of it: an authorized holder redeeming a
//!   lot cannot block liquidations (review finding: drain the window right after a NAV
//!   drop, then take the auctions at a bigger discount).
//! - Only the admin changes the fee, the window or the cap, pauses the desk, or moves its
//!   funds out. The token and oracle addresses are fixed at deploy.
//! - The fund token enforces the issuer's rules itself: a holder that is not authorized,
//!   or is frozen, cannot transfer in, and the whole call reverts with nothing paid.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token::TokenClient, Address, Env, Symbol, I256,
};

const BPS: i128 = 10_000;
/// Highest fee the admin may set: 10%.
pub const MAX_FEE_BPS: u32 = 1_000;

// ----- the slice of SEP-40 the desk reads (types match nav-oracle and sep-40-oracle) -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "PriceFeedClient")]
pub trait PriceFeed {
    fn lastprice(e: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(e: Env) -> u32;
}

// ----- desk -----

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeskConfig {
    /// Fee kept by the desk, in bps of the NAV value. At most MAX_FEE_BPS.
    pub fee_bps: u32,
    /// Length of the payout window, in seconds.
    pub window: u64,
    /// Most dollars (in the dollar token's units) paid out to holders other than the
    /// liquidator within one window.
    pub window_cap: i128,
    /// Most dollars paid out to the liquidator within one window. This much of the desk's
    /// balance (minus what the liquidator already took this window) is held back from
    /// everyone else. 0 reserves nothing.
    pub liquidator_cap: i128,
}

/// Payouts in the current fixed window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WindowState {
    pub start: u64,
    pub paid: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Fund,
    Usd,
    Oracle,
    Config,
    Window,
    Paused,
    /// The liquidator of last resort, once the admin has set it.
    Liquidator,
    /// Payouts to the liquidator in its own window.
    LiquidatorWindow,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum DeskError {
    BadConfig = 1,
    Paused = 2,
    BadAmount = 3,
    NoPrice = 4,
    Slippage = 5,
    WindowLimit = 6,
    NoLiquidity = 7,
    Overflow = 8,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Redeemed {
    #[topic]
    pub holder: Address,
    pub fund_in: i128,
    pub usd_out: i128,
    pub nav: i128,
}

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 31 * DAY_IN_LEDGERS;

#[contract]
pub struct RedemptionDesk;

#[contractimpl]
impl RedemptionDesk {
    /// `fund`: the permissioned fund token (the desk must be authorized by its issuer).
    /// `usd`: the dollar token paid out. `oracle`: SEP-40 feed pricing `fund` in dollars.
    pub fn __constructor(
        e: Env,
        admin: Address,
        fund: Address,
        usd: Address,
        oracle: Address,
        config: DeskConfig,
    ) {
        validate(&e, &config);
        let s = e.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Fund, &fund);
        s.set(&DataKey::Usd, &usd);
        s.set(&DataKey::Oracle, &oracle);
        s.set(&DataKey::Config, &config);
        let fresh = WindowState {
            start: e.ledger().timestamp(),
            paid: 0,
        };
        s.set(&DataKey::Window, &fresh);
        s.set(&DataKey::LiquidatorWindow, &fresh);
        s.set(&DataKey::Paused, &false);
        bump(&e);
    }

    /// Hand in `fund_in` fund tokens from `holder`, receive dollars at NAV minus the fee.
    /// Reverts unless the payout is at least `min_usd_out`. Returns the dollars paid.
    pub fn redeem(e: Env, holder: Address, fund_in: i128, min_usd_out: i128) -> i128 {
        holder.require_auth();
        if get::<bool>(&e, DataKey::Paused) {
            panic_with_error!(&e, DeskError::Paused);
        }
        if fund_in <= 0 {
            panic_with_error!(&e, DeskError::BadAmount);
        }
        let cfg: DeskConfig = get(&e, DataKey::Config);
        let (usd_out, nav) = quote_inner(&e, fund_in, cfg.fee_bps);
        if usd_out <= 0 {
            panic_with_error!(&e, DeskError::BadAmount);
        }
        if usd_out < min_usd_out {
            panic_with_error!(&e, DeskError::Slippage);
        }

        // The liquidator draws on its own quota; everyone else on the shared window and
        // only from dollars above the liquidator's unused quota.
        let is_liquidator =
            e.storage().instance().get::<_, Address>(&DataKey::Liquidator) == Some(holder.clone());
        let (key, cap, held_back) = if is_liquidator {
            (DataKey::LiquidatorWindow, cfg.liquidator_cap, 0)
        } else {
            (DataKey::Window, cfg.window_cap, liquidator_remaining(&e, &cfg))
        };
        let mut w = current_window(&e, key.clone(), &cfg);
        w.paid = w
            .paid
            .checked_add(usd_out)
            .unwrap_or_else(|| panic_with_error!(&e, DeskError::Overflow));
        if w.paid > cap {
            panic_with_error!(&e, DeskError::WindowLimit);
        }
        e.storage().instance().set(&key, &w);

        let desk = e.current_contract_address();
        let usd = TokenClient::new(&e, &get(&e, DataKey::Usd));
        if usd.balance(&desk) < usd_out.saturating_add(held_back) {
            panic_with_error!(&e, DeskError::NoLiquidity);
        }
        // Fund token first: an unauthorized or frozen holder stops here, before any payout.
        TokenClient::new(&e, &get(&e, DataKey::Fund)).transfer(&holder, &desk, &fund_in);
        usd.transfer(&desk, &holder, &usd_out);

        Redeemed {
            holder,
            fund_in,
            usd_out,
            nav,
        }
        .publish(&e);
        bump(&e);
        usd_out
    }

    /// Dollars `redeem` would pay for `fund_in` right now (ignores the window and liquidity).
    pub fn quote(e: Env, fund_in: i128) -> i128 {
        if fund_in <= 0 {
            panic_with_error!(&e, DeskError::BadAmount);
        }
        let cfg: DeskConfig = get(&e, DataKey::Config);
        quote_inner(&e, fund_in, cfg.fee_bps).0
    }

    // ----- admin -----

    pub fn set_config(e: Env, config: DeskConfig) {
        admin(&e).require_auth();
        validate(&e, &config);
        e.storage().instance().set(&DataKey::Config, &config);
        bump(&e);
    }

    /// Name the liquidator of last resort, which redeems against `liquidator_cap`.
    /// It is deployed after the desk (its constructor takes the desk), hence a setter.
    pub fn set_liquidator(e: Env, liquidator: Address) {
        admin(&e).require_auth();
        e.storage().instance().set(&DataKey::Liquidator, &liquidator);
        e.storage().instance().set(
            &DataKey::LiquidatorWindow,
            &WindowState {
                start: e.ledger().timestamp(),
                paid: 0,
            },
        );
        bump(&e);
    }

    /// Emergency stop, no timelock (SECURITY-NOTES.md item 14).
    pub fn set_paused(e: Env, paused: bool) {
        admin(&e).require_auth();
        e.storage().instance().set(&DataKey::Paused, &paused);
        bump(&e);
    }

    /// Move tokens out of the desk: collected fund back to the issuer, or dollar liquidity.
    pub fn withdraw(e: Env, token: Address, to: Address, amount: i128) {
        admin(&e).require_auth();
        TokenClient::new(&e, &token).transfer(&e.current_contract_address(), &to, &amount);
        bump(&e);
    }

    // ----- reads -----

    pub fn config(e: Env) -> DeskConfig {
        get(&e, DataKey::Config)
    }

    /// Dollars still payable to holders other than the liquidator in the current window
    /// (ignores liquidity).
    pub fn window_remaining(e: Env) -> i128 {
        let cfg: DeskConfig = get(&e, DataKey::Config);
        let w = current_window(&e, DataKey::Window, &cfg);
        (cfg.window_cap - w.paid).max(0)
    }

    /// Dollars still payable to the liquidator in its current window (ignores liquidity).
    pub fn liquidator_remaining(e: Env) -> i128 {
        let cfg: DeskConfig = get(&e, DataKey::Config);
        liquidator_remaining(&e, &cfg)
    }

    pub fn liquidator(e: Env) -> Option<Address> {
        e.storage().instance().get(&DataKey::Liquidator)
    }

    pub fn paused(e: Env) -> bool {
        get(&e, DataKey::Paused)
    }

    pub fn admin(e: Env) -> Address {
        admin(&e)
    }

    pub fn fund(e: Env) -> Address {
        get(&e, DataKey::Fund)
    }

    pub fn usd(e: Env) -> Address {
        get(&e, DataKey::Usd)
    }

    pub fn oracle(e: Env) -> Address {
        get(&e, DataKey::Oracle)
    }
}

fn get<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(e: &Env, key: DataKey) -> V {
    e.storage().instance().get(&key).unwrap()
}

fn admin(e: &Env) -> Address {
    get(e, DataKey::Admin)
}

fn bump(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

/// The stored window for `key`, or a fresh one if it has run out.
fn current_window(e: &Env, key: DataKey, cfg: &DeskConfig) -> WindowState {
    let now = e.ledger().timestamp();
    let w: WindowState = get(e, key);
    if now >= w.start.saturating_add(cfg.window) {
        WindowState { start: now, paid: 0 }
    } else {
        w
    }
}

/// Unused liquidator quota in its current window; 0 while no liquidator is set.
fn liquidator_remaining(e: &Env, cfg: &DeskConfig) -> i128 {
    if !e.storage().instance().has(&DataKey::Liquidator) {
        return 0;
    }
    let w = current_window(e, DataKey::LiquidatorWindow, cfg);
    (cfg.liquidator_cap - w.paid).max(0)
}

fn validate(e: &Env, c: &DeskConfig) {
    if c.fee_bps > MAX_FEE_BPS || c.window == 0 || c.window_cap <= 0 || c.liquidator_cap < 0 {
        panic_with_error!(e, DeskError::BadConfig);
    }
}

/// `fund_in x NAV x (1 - fee)`, converted between the oracle's, the fund token's and the
/// dollar token's decimals, rounded down (the remainder stays with the desk).
/// Returns (dollars out, NAV used).
///
/// Exact in 256 bits: with x = fund_in x nav (< 2^254), m = 10^usd_dec x (10_000 - fee) and
/// d = 10^price_dec x 10^fund_dec x 10_000, floor(x m / d) = q m + floor(r m / d) where
/// x = q d + r. No intermediate leaves 256 bits while the result fits in an i128, so the
/// desk refuses (Overflow) only payouts that do not fit, whatever the decimals.
fn quote_inner(e: &Env, fund_in: i128, fee_bps: u32) -> (i128, i128) {
    let fund: Address = get(e, DataKey::Fund);
    let oracle = PriceFeedClient::new(e, &get(e, DataKey::Oracle));
    let nav = match oracle.lastprice(&Asset::Stellar(fund.clone())) {
        Some(pd) if pd.price > 0 => pd.price,
        _ => panic_with_error!(e, DeskError::NoPrice),
    };
    let fund_dec = TokenClient::new(e, &fund).decimals();
    let usd_dec = TokenClient::new(e, &get(e, DataKey::Usd)).decimals();
    let price_dec = oracle.decimals();

    let overflow = || -> ! { panic_with_error!(e, DeskError::Overflow) };
    // r x m < 10^(price_dec + fund_dec + usd_dec) x 10^8 must stay below 2^255. Real tokens
    // and oracles have at most 18 decimals each.
    if fund_dec + usd_dec + price_dec > 66 {
        overflow();
    }
    let pow10 = |d: u32| I256::from_i128(e, 10i128.checked_pow(d).unwrap_or_else(|| overflow()));
    let x = I256::from_i128(e, fund_in).mul(&I256::from_i128(e, nav));
    let m = pow10(usd_dec).mul(&I256::from_i128(e, BPS - fee_bps as i128));
    let d = pow10(price_dec)
        .mul(&pow10(fund_dec))
        .mul(&I256::from_i128(e, BPS));
    let q = x.div(&d);
    let r = x.rem_euclid(&d);
    // The payout is at least q x m: past i128::MAX / m it cannot fit.
    if q > I256::from_i128(e, i128::MAX).div(&m) {
        overflow();
    }
    let out = q.mul(&m).add(&r.mul(&m).div(&d));
    (out.to_i128().unwrap_or_else(|| overflow()), nav)
}

#[cfg(test)]
mod test;
#[cfg(test)]
mod fuzz;
