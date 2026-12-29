import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lpForThreshold, meetsThreshold, tokensForLp } from '../src/backstop.js';
import { contractErrorCode, isTransient } from '../src/chain.js';
import { accrualTarget, latestStrike } from '../src/nav-source.js';
import { decide } from '../src/publisher.js';

const H = 3600;
const DAY = 24 * H;
// Friday 2026-12-18 21:00 UTC (strike hour).
const FRI_STRIKE = Date.UTC(2026, 11, 18, 21) / 1000;
const ONE = 10_000_000n;

// TBILL feed as deployed (deploy/tbill-feed.json), as the oracle returns it.
const feed = {
  min_price: 9_000_000n,
  max_price: 11_000_000n,
  up_cap_bps: 10n,
  down_cap_bps: 100n,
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
  assert.ok(mon - ONE < (ONE * 10n) / 10_000n, 'inside the 10 bps cap');
});

// ----- publisher decisions -----

test('waits for the 12h minimum interval', () => {
  const s = decide({ now: FRI_STRIKE + 11 * H, last: last(ONE, FRI_STRIKE), feed, target: ONE + 1n, heartbeatAfter: 12 * H });
  assert.equal(s.action, 'wait');
  assert.equal(s.reason, 'min_interval');
});

test('publishes a new NAV within the caps once allowed', () => {
  const s = decide({ now: FRI_STRIKE + 12 * H, last: last(ONE, FRI_STRIKE), feed, target: ONE + ONE / 1000n, heartbeatAfter: 12 * H });
  assert.deepEqual([s.action, s.nav], ['publish', ONE + ONE / 1000n]);
});

test('heartbeat at 12h, the earliest the oracle allows: 12h of slack before 24h', () => {
  const at = (s) => decide({ now: FRI_STRIKE + s, last: last(ONE, FRI_STRIKE), feed, target: ONE, heartbeatAfter: 12 * H });
  assert.equal(at(12 * H - 1).action, 'wait');
  assert.deepEqual([at(12 * H).action, at(12 * H).nav, at(12 * H).reason], ['publish', ONE, 'heartbeat']);
});

test('a move beyond the caps halts instead of clamping', () => {
  for (const target of [ONE + ONE / 500n, ONE - ONE / 50n, ONE * 3n]) {
    const s = decide({ now: FRI_STRIKE + 13 * H, last: last(ONE, FRI_STRIKE), feed, target, heartbeatAfter: 12 * H });
    assert.equal(s.action, 'halt', String(target));
  }
  // Halt means no heartbeat either: the feed is left to go stale.
  const s = decide({ now: FRI_STRIKE + 23 * H, last: last(ONE, FRI_STRIKE), feed, target: ONE * 2n, heartbeatAfter: 12 * H });
  assert.equal(s.action, 'halt');
});

test('weekend: Friday NAV is re-signed flat, unless the source moved beyond the caps', () => {
  // The flat-NAV assumption: on Saturday the source still says Friday's NAV, and the
  // publisher re-signs it. If the source itself shows a move the oracle would refuse (a
  // weekend write-down published by the administrator), the publisher halts: no flat
  // heartbeat over a known loss, the feed goes stale within 24h and Blend stops lending.
  const sat = FRI_STRIKE + DAY;
  const flat = decide({ now: sat, last: last(ONE, FRI_STRIKE), feed, target: ONE, heartbeatAfter: 12 * H });
  assert.deepEqual([flat.action, flat.nav, flat.reason], ['publish', ONE, 'heartbeat']);
  const loss = decide({ now: sat, last: last(ONE, FRI_STRIKE), feed, target: (ONE * 98n) / 100n, heartbeatAfter: 12 * H });
  assert.equal(loss.action, 'halt');
});

test('cap check is exact (no rounding)', () => {
  const at = (target) => decide({ now: FRI_STRIKE + 12 * H, last: last(ONE, FRI_STRIKE), feed, target, heartbeatAfter: 12 * H }).action;
  assert.equal(at(ONE + (ONE * 10n) / 10_000n), 'publish');
  assert.equal(at(ONE + (ONE * 10n) / 10_000n + 1n), 'halt');
});

// ----- keeper -----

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

// ----- TTL extension in steps under the fee cap -----
import { ensureTtl } from '../src/ttl.js';

test('ensureTtl skips entries already above the target', async () => {
  const io = { ttls: async (k) => k.map((key) => ({ key, ttlLeft: 1000 })), quote: async () => 1n, extend: async () => assert.fail('no extension expected') };
  assert.deepEqual(await ensureTtl(io, ['a'], 900), []);
});

test('ensureTtl halves the step until the fee fits, then finishes the gap', async () => {
  const made = [];
  // fee proportional to the extension beyond the current TTL of 100 ledgers: 10 stroops/ledger
  let ttl = 100;
  const io = {
    ttls: async (k) => k.map((key) => ({ key, ttlLeft: ttl })),
    quote: async (_k, extendTo) => BigInt((extendTo - ttl) * 10),
    extend: async (_k, extendTo) => { made.push(extendTo - ttl); ttl = extendTo; },
  };
  const out = await ensureTtl(io, ['k'], 4100, { maxFee: 15_000n, minStep: 100 });
  // gap 4000 -> 2000 -> 1000 fits; then the gap 3000 -> 1500 fits twice
  assert.deepEqual(made, [1000, 1500, 1500]);
  assert.equal(out.length, 3);
  assert.ok(out.every((x) => x.fee <= 15_000n));
});

test('ensureTtl refuses when even the smallest step is over the cap', async () => {
  const io = { ttls: async (k) => k.map((key) => ({ key, ttlLeft: 0 })), quote: async () => 10n ** 12n, extend: async () => {} };
  await assert.rejects(ensureTtl(io, ['k'], 10_000, { maxFee: 1n, minStep: 720 }), /over the cap/);
});

// ----- TTL guard: which entries to keep and how long -----
import { requiredTtl } from '../src/ttl-guard.js';

test('requiredTtl: our contracts and code at 30 days, pool shared data at 45, user entries left alone', () => {
  const ctx = { ours: ['CORACLE'], pool: 'CPOOL' };
  const D = 17_280;
  assert.equal(requiredTtl({ contract: 'CORACLE', kind: 'data', userKeyed: false }, ctx, 10), 30 * D + 10);
  assert.equal(requiredTtl({ contract: null, kind: 'code', userKeyed: false }, ctx, 10), 30 * D + 10);
  assert.equal(requiredTtl({ contract: 'CPOOL', kind: 'instance', userKeyed: false }, ctx, 10), 30 * D + 10);
  assert.equal(requiredTtl({ contract: 'CPOOL', kind: 'data', userKeyed: false }, ctx, 10), 45 * D + 10);
  assert.equal(requiredTtl({ contract: 'CPOOL', kind: 'data', userKeyed: true }, ctx, 10), null);
  assert.equal(requiredTtl({ contract: 'CTOKEN', kind: 'data', userKeyed: false }, ctx, 10), null);
});

// ----- heartbeats -----
import { beat, readHealth } from '../src/health.js';
import { mkdtempSync, writeFileSync as writeHb } from 'node:fs';
import { tmpdir } from 'node:os';

test('heartbeats: written atomically, read back by name, junk ignored', () => {
  const dir = mkdtempSync(`${tmpdir()}/hb-`);
  beat('keeper', { ledger: 7, borrowers: 2 }, dir);
  beat('ttl', { entries: 16 }, dir);
  writeHb(`${dir}/secret.json`, '{"x":1}');
  writeHb(`${dir}/publisher.json`, '{not json');
  const h = readHealth(dir);
  assert.deepEqual(Object.keys(h).sort(), ['keeper', 'ttl']);
  assert.equal(h.keeper.borrowers, 2);
  assert.ok(Date.parse(h.ttl.at) > 0);
  assert.deepEqual(readHealth(`${dir}/missing`), {});
});

test('isTransient: RPC load shedding is retried, contract errors are not', () => {
  assert.equal(isTransient(new Error('preflight queue full; retry later')), true);
  assert.equal(isTransient(new Error('fetch failed')), true);
  assert.equal(isTransient({ status: 503 }), true);
  assert.equal(isTransient(new Error('HostError: Error(Contract, #1206)')), false);
  assert.equal(isTransient(new Error('BadArgs')), false);
});
