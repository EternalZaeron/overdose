// Pool state and the arithmetic Blend v2 uses for health and interest.
import { C, arg, read } from './chain.js';

export const SCALAR_7 = 10_000_000n;
export const SCALAR_12 = 1_000_000_000_000n;

/** Everything the screens need about the pool, in one round of reads. */
export async function loadPool() {
  const [config, tbill, tusd, nav, usd, poolAuthorized] = await Promise.all([
    read(C.pool, 'get_config'),
    read(C.pool, 'get_reserve', [arg.address(C.tbill)]),
    read(C.pool, 'get_reserve', [arg.address(C.tusd)]),
    read(C.oracle, 'lastprice', [arg.asset(C.tbill)]),
    read(C.oracle, 'lastprice', [arg.asset(C.tusd)]),
    read(C.tbill, 'authorized', [arg.address(C.pool)]),
  ]);
  const feed = await read(C.oracle, 'feed', [arg.address(C.tbill)]).catch(() => null);
  return { config, tbill, tusd, nav: nav ?? null, usd: usd ?? null, poolAuthorized, feed };
}

export async function loadPositions(address) {
  return read(C.pool, 'get_positions', [arg.address(address)]);
}

/** Underlying amount of a b-token or d-token balance (Blend rounds against the user). */
export const fromB = (b, reserve) => (BigInt(b) * BigInt(reserve.data.b_rate)) / SCALAR_12;
export const fromD = (d, reserve) => (BigInt(d) * dRateNow(reserve) + SCALAR_12 - 1n) / SCALAR_12;

const YEAR = 31_536_000n;
/**
 * The stored d_rate is as of the reserve's last update; Blend accrues the interest since
 * then on the next action. Accrue it here too, so the debt shown is what a repay costs now.
 */
export function dRateNow(reserve, now = BigInt(Math.floor(Date.now() / 1000))) {
  const d = BigInt(reserve.data.d_rate);
  const dt = now - BigInt(reserve.data.last_time ?? now);
  if (dt <= 0n) return d;
  return d + (d * borrowApr(reserve) * dt) / (YEAR * SCALAR_7);
}

/**
 * A borrower's position in token units (7 decimals) and its health:
 *   health = Σ collateral · price · c_factor  /  Σ debt · price / l_factor
 * Blend lets anyone start a liquidation when health < 1.
 */
export function position(pos, pool) {
  const { tbill, tusd } = pool;
  const collateral = fromB(pos?.collateral?.[tbill.config.index] ?? 0n, tbill);
  const debt = fromD(pos?.liabilities?.[tusd.config.index] ?? 0n, tusd);
  const supplied = fromB(pos?.supply?.[tusd.config.index] ?? 0n, tusd);
  const nav = pool.nav ? BigInt(pool.nav.price) : null;
  const usd = pool.usd ? BigInt(pool.usd.price) : SCALAR_7;
  const cf = BigInt(tbill.config.c_factor);
  const lf = BigInt(tusd.config.l_factor);
  const effCollateral = nav === null ? null : (collateral * nav * cf) / SCALAR_7 / SCALAR_7;
  const effDebt = lf === 0n ? 0n : (debt * usd * SCALAR_7) / lf / SCALAR_7;
  const health = effDebt === 0n || effCollateral === null ? null : Number((effCollateral * 1000n) / effDebt) / 1000;
  // NAV at which health hits 1: effDebt = collateral · nav · cf
  const liquidationNav = collateral === 0n || effDebt === 0n ? null : (effDebt * SCALAR_7 * SCALAR_7) / (collateral * cf);
  // tUSD you can still borrow at the current NAV, keeping a 2% buffer below health 1,
  // capped by what the pool can lend before it reaches its maximum utilization.
  const headroom = effCollateral === null ? 0n : (effCollateral * 98n) / 100n - effDebt;
  const byHealth = headroom <= 0n ? 0n : (headroom * lf) / usd;
  const liquidity = poolLiquidity(tusd);
  const canBorrow = byHealth < liquidity ? byHealth : liquidity;
  const limitedBy = canBorrow < byHealth ? 'pool' : 'health';
  // Blend refuses a borrow while the collateral is worth less than the pool's minimum.
  const minCollateral = BigInt(pool.config?.min_collateral ?? 0);
  const belowMin = effCollateral !== null && collateral > 0n && effCollateral < minCollateral;
  return {
    collateral, debt, supplied, nav, health, liquidationNav, canBorrow: belowMin ? 0n : canBorrow,
    limitedBy: belowMin ? 'min_collateral' : limitedBy, minCollateral, effCollateral, effDebt,
  };
}

/** tUSD the pool can still lend before the reserve's maximum utilization. */
export function poolLiquidity(reserve) {
  const supplied = fromB(reserve.data.b_supply, reserve);
  const borrowed = fromD(reserve.data.d_supply, reserve);
  const max = (supplied * BigInt(reserve.config.max_util)) / SCALAR_7;
  return max > borrowed ? max - borrowed : 0n;
}

/**
 * Utilization of a reserve, 7 decimals. Uses the stored d_rate: the interest accrued since
 * the last update is far too small to move the rate, and accruing it here would recurse
 * (the accrual itself needs the rate).
 */
export function utilization(reserve) {
  const supplied = fromB(reserve.data.b_supply, reserve);
  const borrowed = (BigInt(reserve.data.d_supply) * BigInt(reserve.data.d_rate)) / SCALAR_12;
  return supplied === 0n ? 0n : (borrowed * SCALAR_7) / supplied;
}

/**
 * Borrow APR (7 decimals) from Blend v2's three-slope curve, scaled by the reserve's
 * interest-rate modifier; the steep third slope above 95% is not scaled.
 */
export function borrowApr(reserve) {
  const c = reserve.config;
  const u = utilization(reserve);
  const target = BigInt(c.util);
  const irMod = BigInt(reserve.data.ir_mod);
  const base = BigInt(c.r_base);
  const r1 = BigInt(c.r_one);
  const r2 = BigInt(c.r_two);
  const r3 = BigInt(c.r_three);
  const K = 9_500_000n;
  if (u <= target) return ((base + (r1 * u) / target) * irMod) / SCALAR_7;
  if (u <= K) return ((base + r1 + (r2 * (u - target)) / (K - target)) * irMod) / SCALAR_7;
  return ((base + r1 + r2) * irMod) / SCALAR_7 + (r3 * (u - K)) / (SCALAR_7 - K);
}

/** Supply APR: what borrowers pay, spread over all suppliers, minus the backstop's take. */
export function supplyApr(reserve, backstopRate) {
  const b = borrowApr(reserve);
  return (((b * utilization(reserve)) / SCALAR_7) * (SCALAR_7 - BigInt(backstopRate))) / SCALAR_7;
}
