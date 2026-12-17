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
export const fromD = (d, reserve) => (BigInt(d) * BigInt(reserve.data.d_rate) + SCALAR_12 - 1n) / SCALAR_12;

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
  // tUSD you can still borrow at the current NAV, keeping a 2% buffer below health 1.
  const headroom = effCollateral === null ? 0n : (effCollateral * 98n) / 100n - effDebt;
  const canBorrow = headroom <= 0n ? 0n : (headroom * lf) / usd;
  return { collateral, debt, supplied, nav, health, liquidationNav, canBorrow, effCollateral, effDebt };
}

/** Utilization of a reserve, 7 decimals. */
export function utilization(reserve) {
  const supplied = fromB(reserve.data.b_supply, reserve);
  const borrowed = fromD(reserve.data.d_supply, reserve);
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
