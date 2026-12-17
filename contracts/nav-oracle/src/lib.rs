#![no_std]
//! NAV oracle for permissioned tokenized-fund collateral.
//!
//! A SEP-40 price feed that a Blend v2 pool reads as a drop-in. Unlike a market oracle,
//! the fund's price is the issuer-published Net Asset Value (NAV), never a DEX trade: the
//! YieldBlox drain came from pricing an RWA off a thin DEX market.
//!
//! Safety rails, each mapped to an incident in SECURITY-NOTES.md:
//! - NAV must be strictly positive and inside inclusive absolute bounds
//!   `[min_price, max_price]` (Resupply, Moonwell).
//! - The per-update move is capped and asymmetric: up is tight, down is wider but still
//!   bounded (YieldBlox x100 spike vs. a real write-down).
//! - A minimum interval between publisher updates bounds how far a compromised publisher
//!   key can walk the price through many small steps.
//! - A move beyond the cap is REFUSED, never silently clamped (Venus LUNA). Only the admin
//!   key, separate from the publisher key, can push a large move via `admin_set_nav`.
//!   The admin also sets the first NAV of every feed, so the publisher never picks the
//!   baseline the caps are measured from.
//! - `lastprice` returns None once the NAV is older than `max_age` (KiloEx / stale feeds).
//! - The dollar side is a fixed, bounded price, never read from a market (Compound DAI).
//!
//! Staleness and weekends. Blend v2 itself rejects any price older than 24 hours
//! (`pool::load_price`), so `max_age` is capped at 24 hours here: a longer value would look
//! weekend-tolerant but Blend would still freeze the pool. A fund NAV is struck on business
//! days only, so over a weekend the publisher re-attests the unchanged Friday NAV
//! (a heartbeat: `set_nav` with the same value). If the heartbeat stops, the feed goes
//! stale and Blend stops lending and liquidating against it: the oracle fails closed.
//!
//! Prices use `decimals()` decimal places (7 in our deployment, Blend's convention).

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, vec, Address, Env,
    Symbol, Vec,
};

const BPS: i128 = 10_000;

/// Blend v2 refuses prices older than this (seconds); see the module docs.
pub const BLEND_MAX_PRICE_AGE: u64 = 24 * 60 * 60;
/// Largest allowed up-cap: +10,000% per update. Keeps the cap arithmetic far from overflow.
pub const MAX_UP_CAP_BPS: i128 = 100 * BPS;
/// Largest allowed price bound, so `price * MAX_UP_CAP_BPS` cannot overflow an i128.
pub const MAX_PRICE_LIMIT: i128 = i128::MAX / MAX_UP_CAP_BPS;

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// SEP-40 asset identifier.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// Per-asset pricing rule.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FeedKind {
    /// Issuer-published NAV with all the safety rails.
    Nav,
    /// Fixed dollar price for the stablecoin side. Never stale, never from a market.
    Fixed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavConfig {
    pub kind: FeedKind,
    /// Lowest accepted price, inclusive. Must be > 0.
    pub min_price: i128,
    /// Highest accepted price, inclusive.
    pub max_price: i128,
    /// `Nav`: max increase per publisher update, in bps of the previous price.
    pub up_cap_bps: i128,
    /// `Nav`: max decrease per publisher update, in bps of the previous price (<= 10,000).
    pub down_cap_bps: i128,
    /// `Nav`: minimum seconds between publisher updates. Must be below `max_age`.
    pub min_interval: u64,
    /// `Nav`: a NAV older than this many seconds is unavailable. 1..=24h (Blend's limit).
    pub max_age: u64,
    /// `Fixed`: the pinned price, inside the bounds. Ignored for `Nav`.
    pub fixed_price: i128,
}

#[contracttype]
enum DataKey {
    Admin,
    Publisher,
    Base,
    Assets,
    Decimals,
    Resolution,
    Config(Address),
    Price(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OracleError {
    AssetNotFound = 3,
    NotNavFeed = 4,
    NonPositivePrice = 5,
    OutOfBounds = 6,
    MoveTooLarge = 7,
    TooSoon = 8,
    BadConfig = 9,
    /// The publisher cannot set the first NAV of a feed: the admin sets the baseline.
    NoBaseline = 10,
}

// TTL. Every entry this contract owns (instance, each feed's config and price) is extended
// on every write AND on every read that prices an asset. A Blend pool calls `lastprice` on
// most actions, so a feed in use keeps itself live; one untouched for ~30 days gets archived
// and must be restored before Blend can read it again. A restored price keeps its old
// timestamp, so it comes back stale rather than fresh.
const DAY_IN_LEDGERS: u32 = 17_280; // 5-second ledgers
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 31 * DAY_IN_LEDGERS;

#[contract]
pub struct NavOracle;

#[contractimpl]
impl NavOracle {
    /// Runs once, at deploy. `admin` and `publisher` must be different keys: the publisher
    /// walks the NAV within the caps day to day; only the admin can set the baseline,
    /// push a move larger than the cap, register feeds and rotate the publisher.
    pub fn __constructor(
        e: Env,
        admin: Address,
        publisher: Address,
        base: Asset,
        decimals: u32,
        resolution: u32,
    ) {
        if admin == publisher || resolution == 0 {
            panic_with_error!(&e, OracleError::BadConfig);
        }
        let s = e.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Publisher, &publisher);
        s.set(&DataKey::Base, &base);
        s.set(&DataKey::Decimals, &decimals);
        s.set(&DataKey::Resolution, &resolution);
        s.set(&DataKey::Assets, &Vec::<Asset>::new(&e));
        bump_instance(&e);
    }

    // ----- admin -----

    /// Register or reconfigure an asset's feed. Admin only.
    ///
    /// Reconfiguring keeps the stored NAV; `lastprice` re-checks it against the new bounds.
    /// Switching a feed to `Fixed` drops its stored NAV, so switching back requires a fresh
    /// admin baseline instead of reviving an old price.
    pub fn set_feed(e: Env, asset: Address, cfg: NavConfig) {
        admin(&e).require_auth();
        validate_cfg(&e, &cfg);
        let key = DataKey::Config(asset.clone());
        e.storage().persistent().set(&key, &cfg);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        if cfg.kind == FeedKind::Fixed {
            e.storage()
                .persistent()
                .remove(&DataKey::Price(asset.clone()));
        }

        let mut assets = Self::assets(e.clone());
        let entry = Asset::Stellar(asset);
        if !assets.contains(&entry) {
            assets.push_back(entry);
            e.storage().instance().set(&DataKey::Assets, &assets);
        }
        bump_instance(&e);
    }

    /// Set a NAV regardless of the per-update caps and the interval. Admin only.
    ///
    /// Used for the first NAV of a feed and for a genuine large NAV event (a fund
    /// write-down, a corporate action). Positivity and the absolute bounds still apply,
    /// so even the admin key cannot print an arbitrary price.
    pub fn admin_set_nav(e: Env, asset: Address, nav: i128) {
        admin(&e).require_auth();
        let cfg = nav_cfg(&e, &asset);
        check_bounds(&e, nav, &cfg);
        write_price(&e, &asset, nav);
    }

    /// Rotate the publisher key (key-compromise response). Admin only.
    pub fn set_publisher(e: Env, publisher: Address) {
        let admin = admin(&e);
        admin.require_auth();
        if publisher == admin {
            panic_with_error!(&e, OracleError::BadConfig);
        }
        e.storage().instance().set(&DataKey::Publisher, &publisher);
        bump_instance(&e);
    }

    // ----- publisher -----

    /// Publish a NAV for a fund asset. Publisher only.
    ///
    /// Refuses a price that is not positive, is outside the bounds, arrives sooner than
    /// `min_interval` after the previous update, or moves beyond the asymmetric caps.
    /// Publishing the unchanged NAV is the weekend heartbeat that keeps the feed fresh.
    pub fn set_nav(e: Env, asset: Address, nav: i128) {
        publisher(&e).require_auth();
        let cfg = nav_cfg(&e, &asset);
        check_bounds(&e, nav, &cfg);
        let prev = stored_price(&e, &asset)
            .unwrap_or_else(|| panic_with_error!(&e, OracleError::NoBaseline));
        if e.ledger().timestamp() < prev.timestamp.saturating_add(cfg.min_interval) {
            panic_with_error!(&e, OracleError::TooSoon);
        }
        check_move(&e, prev.price, nav, &cfg);
        write_price(&e, &asset, nav);
    }

    // ----- SEP-40 read interface (Blend calls `lastprice` and `decimals`) -----

    /// Latest usable price, or None.
    ///
    /// `Fixed`: the pinned price, stamped with the current ledger time.
    /// `Nav`: the stored NAV with the time it was published, only while it is at most
    /// `max_age` old and inside the current bounds; otherwise None.
    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(addr) = asset else {
            return None;
        };
        let cfg = load_cfg(&e, &addr)?;
        bump_instance(&e);
        bump_persistent(&e, &DataKey::Config(addr.clone()));
        let now = e.ledger().timestamp();
        match cfg.kind {
            FeedKind::Fixed => Some(PriceData {
                price: cfg.fixed_price,
                timestamp: now,
            }),
            FeedKind::Nav => {
                let pd = stored_price(&e, &addr)?;
                bump_persistent(&e, &DataKey::Price(addr));
                let fresh = now <= pd.timestamp.saturating_add(cfg.max_age);
                let in_bounds = pd.price >= cfg.min_price && pd.price <= cfg.max_price;
                if fresh && in_bounds {
                    Some(pd)
                } else {
                    None
                }
            }
        }
    }

    /// Price in effect at `timestamp`. Only the latest NAV is kept, so this answers for
    /// times between that NAV's publication and now (while it is still usable), and
    /// None for anything earlier or in the future.
    pub fn price(e: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        if timestamp > e.ledger().timestamp() {
            return None;
        }
        let pd = Self::lastprice(e.clone(), asset.clone())?;
        let Asset::Stellar(addr) = asset else {
            return None;
        };
        match load_cfg(&e, &addr)?.kind {
            // Reported "now" by `lastprice`; it held the same price at any earlier time.
            FeedKind::Fixed => Some(PriceData {
                price: pd.price,
                timestamp,
            }),
            FeedKind::Nav if timestamp >= pd.timestamp => Some(pd),
            FeedKind::Nav => None,
        }
    }

    /// The last `records` prices, newest first. Only the latest is kept, so this returns at
    /// most one record; None when `records` is 0 or no usable price exists.
    pub fn prices(e: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        if records == 0 {
            return None;
        }
        let pd = Self::lastprice(e.clone(), asset)?;
        Some(vec![&e, pd])
    }

    pub fn base(e: Env) -> Asset {
        e.storage().instance().get(&DataKey::Base).unwrap()
    }

    pub fn assets(e: Env) -> Vec<Asset> {
        e.storage().instance().get(&DataKey::Assets).unwrap()
    }

    pub fn decimals(e: Env) -> u32 {
        e.storage().instance().get(&DataKey::Decimals).unwrap()
    }

    pub fn resolution(e: Env) -> u32 {
        e.storage().instance().get(&DataKey::Resolution).unwrap()
    }

    // ----- extra reads for the publisher bot and the UI (not part of SEP-40) -----

    /// The stored NAV even when stale or out of bounds, to show how old it is.
    pub fn last_nav(e: Env, asset: Address) -> Option<PriceData> {
        stored_price(&e, &asset)
    }

    /// The feed's configuration, if registered.
    pub fn feed(e: Env, asset: Address) -> Option<NavConfig> {
        load_cfg(&e, &asset)
    }

    pub fn admin(e: Env) -> Address {
        admin(&e)
    }

    pub fn publisher(e: Env) -> Address {
        publisher(&e)
    }
}

// ----- internal -----

fn admin(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Admin).unwrap()
}

fn publisher(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Publisher).unwrap()
}

fn load_cfg(e: &Env, asset: &Address) -> Option<NavConfig> {
    e.storage()
        .persistent()
        .get(&DataKey::Config(asset.clone()))
}

/// Config of a `Nav` feed; panics if the asset is unknown or uses a fixed price.
fn nav_cfg(e: &Env, asset: &Address) -> NavConfig {
    let cfg =
        load_cfg(e, asset).unwrap_or_else(|| panic_with_error!(e, OracleError::AssetNotFound));
    if cfg.kind != FeedKind::Nav {
        panic_with_error!(e, OracleError::NotNavFeed);
    }
    cfg
}

fn stored_price(e: &Env, asset: &Address) -> Option<PriceData> {
    e.storage().persistent().get(&DataKey::Price(asset.clone()))
}

fn write_price(e: &Env, asset: &Address, price: i128) {
    let pd = PriceData {
        price,
        timestamp: e.ledger().timestamp(),
    };
    let key = DataKey::Price(asset.clone());
    e.storage().persistent().set(&key, &pd);
    bump_persistent(e, &key);
    bump_persistent(e, &DataKey::Config(asset.clone()));
    bump_instance(e);
}

fn bump_instance(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn bump_persistent(e: &Env, key: &DataKey) {
    e.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn check_bounds(e: &Env, nav: i128, cfg: &NavConfig) {
    if nav <= 0 {
        panic_with_error!(e, OracleError::NonPositivePrice);
    }
    if nav < cfg.min_price || nav > cfg.max_price {
        panic_with_error!(e, OracleError::OutOfBounds);
    }
}

fn validate_cfg(e: &Env, cfg: &NavConfig) {
    let bounds_ok =
        cfg.min_price > 0 && cfg.min_price <= cfg.max_price && cfg.max_price <= MAX_PRICE_LIMIT;
    let kind_ok = match cfg.kind {
        FeedKind::Fixed => cfg.fixed_price >= cfg.min_price && cfg.fixed_price <= cfg.max_price,
        FeedKind::Nav => {
            cfg.up_cap_bps >= 0
                && cfg.up_cap_bps <= MAX_UP_CAP_BPS
                && cfg.down_cap_bps >= 0
                && cfg.down_cap_bps <= BPS
                && cfg.max_age > 0
                && cfg.max_age <= BLEND_MAX_PRICE_AGE
                && cfg.min_interval < cfg.max_age
        }
    };
    if !(bounds_ok && kind_ok) {
        panic_with_error!(e, OracleError::BadConfig);
    }
}

/// Asymmetric per-update cap, compared by cross-multiplication so integer division cannot
/// round a move that is slightly over the cap down to an allowed one.
/// No overflow: prices are <= MAX_PRICE_LIMIT and caps are <= MAX_UP_CAP_BPS.
fn check_move(e: &Env, prev: i128, next: i128, cfg: &NavConfig) {
    let too_large = if next > prev {
        (next - prev) * BPS > cfg.up_cap_bps * prev
    } else {
        (prev - next) * BPS > cfg.down_cap_bps * prev
    };
    if too_large {
        panic_with_error!(e, OracleError::MoveTooLarge);
    }
}

#[cfg(test)]
mod test;
