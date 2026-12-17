// Blend v2 pools go active only when their backstop holds enough BLND:USDC comet LP:
// (BLND in backstop)^4 x (USDC in backstop) >= 1e25, in whole tokens
// (blend-contracts-v2 pool/src/pool/status.rs, calc_pool_backstop_threshold).
// The backstop's BLND and USDC are its share of the comet pool's balances.

const SCALAR_7 = 10_000_000n;
const THRESHOLD = 10n ** 25n;

/** Blend's threshold check for a deposit of `lp` comet tokens (all bigint, 7 decimals). */
export function meetsThreshold({ lp, totalSupply, blnd, usdc }) {
  const b = (lp * blnd) / totalSupply / SCALAR_7;
  const u = (lp * usdc) / totalSupply / SCALAR_7;
  return b * b * b * b * u >= THRESHOLD;
}

/** Smallest LP deposit that meets the threshold, plus `marginBps` (default 3%). */
export function lpForThreshold({ totalSupply, blnd, usdc, marginBps = 300n }) {
  // Exponential search, then bisection, on the exact integer check.
  let lo = 0n;
  let hi = SCALAR_7;
  while (!meetsThreshold({ lp: hi, totalSupply, blnd, usdc })) {
    lo = hi;
    hi *= 2n;
    if (hi > totalSupply) throw new Error('comet pool too small for the threshold');
  }
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (meetsThreshold({ lp: mid, totalSupply, blnd, usdc })) hi = mid;
    else lo = mid;
  }
  return (hi * (10_000n + marginBps)) / 10_000n;
}

/** Tokens a proportional comet join of `lp` takes, rounded up, plus 0.5% slack. */
export function tokensForLp({ lp, totalSupply, blnd, usdc }) {
  const up = (x) => (x * lp + totalSupply - 1n) / totalSupply;
  const slack = (x) => (x * 10_050n) / 10_000n;
  return { blnd: slack(up(blnd)), usdc: slack(up(usdc)) };
}
