import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lpForThreshold, meetsThreshold, tokensForLp } from '../src/backstop.js';
import { contractErrorCode } from '../src/chain.js';
import { LIQ_ERRORS, onLiquidateError } from '../src/keeper.js';
import { accrualTarget, latestStrike } from '../src/nav-source.js';
import { decide } from '../src/publisher.js';

const H = 3600;
const DAY = 24 * H;
// Friday 2026-12-18 21:00 UTC (strike hour).
const FRI_STRIKE = Date.UTC(2026, 11, 18, 21) / 1000;
const ONE = 10_000_000n;

// TBILL feed as deployed (deploy/tbill-feed.json), as the oracle returns it.
const feed = {
  min_price: 5_000_000n,
  max_price: 20_000_000n,
  up_cap_bps: 25n,
  down_cap_bps: 1_000n,
  min_interval: BigInt(12 * H),
  max_age: BigInt(DAY),
};
const last = (price, timestamp) => ({ price, timestamp: BigInt(timestamp) });

// ----- NAV source -----

test('strikes happen on business days only', () => {
  assert.equal(latestStrike(FRI_STRIKE), FRI_STRIKE);
  assert.equal(latestStrike(FRI_STRIKE - 1), FRI_STRIKE - DAY); // Thursday
  assert.equal(latestStrike(FRI_STRIKE + DAY), FRI_STRIKE); // Saturday -> Friday
  assert.equal(latestStrike(FRI_STRIKE + 2 * DAY + 5 * H), FRI_STRIKE); // Sunday
  assert.equal(latestStrike(FRI_STRIKE + 3 * DAY), FRI_STRIKE + 3 * DAY); // Monday
});

test('weekend target is Friday NAV; Monday accrues three days', () => {
  const fri = last(ONE, FRI_STRIKE);
  assert.equal(accrualTarget({ last: fri, now: FRI_STRIKE + DAY }), ONE);
  assert.equal(accrualTarget({ last: last(ONE, FRI_STRIKE + DAY), now: FRI_STRIKE + 2 * DAY }), ONE);
  const mon = accrualTarget({ last: last(ONE, FRI_STRIKE + 2 * DAY), now: FRI_STRIKE + 3 * DAY });
  // 4.5% APY x 3/365 = 3.70 bps
  assert.equal(mon, (ONE * (3_650_000n + 1_350n)) / 3_650_000n);
  assert.ok(mon - ONE < (ONE * 25n) / 10_000n, 'inside the 25 bps cap');
});

// ----- publisher decisions -----

test('waits for the 12h minimum interval', () => {
  const s = decide({ now: FRI_STRIKE + 11 * H, last: last(ONE, FRI_STRIKE), feed, target: ONE + 1n, heartbeatAfter: 20 * H });
  assert.equal(s.action, 'wait');
  assert.equal(s.reason, 'min_interval');
});

test('publishes a new NAV within the caps once allowed', () => {
  const s = decide({ now: FRI_STRIKE + 12 * H, last: last(ONE, FRI_STRIKE), feed, target: ONE + ONE / 1000n, heartbeatAfter: 20 * H });
  assert.deepEqual([s.action, s.nav], ['publish', ONE + ONE / 1000n]);
});

test('heartbeat at 20h, inside the 12-24h window', () => {
  const at = (h) => decide({ now: FRI_STRIKE + h * H, last: last(ONE, FRI_STRIKE), feed, target: ONE, heartbeatAfter: 20 * H });
  assert.equal(at(19).action, 'wait');
  assert.deepEqual([at(20).action, at(20).nav, at(20).reason], ['publish', ONE, 'heartbeat']);
});

test('a move beyond the caps halts instead of clamping', () => {
  for (const target of [ONE + ONE / 100n, ONE - ONE / 5n, ONE * 3n]) {
    const s = decide({ now: FRI_STRIKE + 13 * H, last: last(ONE, FRI_STRIKE), feed, target, heartbeatAfter: 20 * H });
    assert.equal(s.action, 'halt', String(target));
  }
  // Halt means no heartbeat either: the feed is left to go stale.
  const s = decide({ now: FRI_STRIKE + 23 * H, last: last(ONE, FRI_STRIKE), feed, target: ONE * 2n, heartbeatAfter: 20 * H });
  assert.equal(s.action, 'halt');
});

test('cap check is exact (no rounding)', () => {
  const at = (target) => decide({ now: FRI_STRIKE + 12 * H, last: last(ONE, FRI_STRIKE), feed, target, heartbeatAfter: 20 * H }).action;
  assert.equal(at(ONE + (ONE * 25n) / 10_000n), 'publish');
  assert.equal(at(ONE + (ONE * 25n) / 10_000n + 1n), 'halt');
});

// ----- keeper -----

test('liquidation errors map to actions', () => {
  assert.equal(onLiquidateError(5), 'wait'); // NotProfitable
  assert.equal(onLiquidateError(6), 'wait'); // FillFailed
  assert.equal(onLiquidateError(3), 'forget'); // NoAuction
  assert.equal(onLiquidateError(7), 'alert'); // RedeemFailed
  assert.equal(onLiquidateError(null), 'alert');
  assert.equal(LIQ_ERRORS[5], 'NotProfitable');
});

test('contract error codes are parsed from host messages', () => {
  assert.equal(contractErrorCode('HostError: Error(Contract, #5)\n...'), 5);
  assert.equal(contractErrorCode('Error(Auth, InvalidAction)'), null);
});

// ----- backstop threshold -----

test('LP needed for the backstop threshold', () => {
  // Comet pool shaped like testnet: 80/20 BLND:USDC.
  const comet = { totalSupply: 1_000_000n * ONE, blnd: 8_000_000n * ONE, usdc: 500_000n * ONE };
  const lp = lpForThreshold({ ...comet, marginBps: 0n });
  assert.ok(meetsThreshold({ lp, ...comet }));
  assert.ok(!meetsThreshold({ lp: lp - 1n, ...comet }));
  const withMargin = lpForThreshold(comet);
  assert.equal(withMargin, (lp * 10_300n) / 10_000n);
  const t = tokensForLp({ lp: withMargin, ...comet });
  assert.ok(t.blnd >= (withMargin * comet.blnd) / comet.totalSupply);
  assert.ok(t.usdc >= (withMargin * comet.usdc) / comet.totalSupply);
});
