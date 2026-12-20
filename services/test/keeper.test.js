import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Address, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  LIQ_ERRORS,
  POOL_ERRORS,
  classifyAuctionSim,
  cursorLedger,
  findAuctionPercent,
  onLiquidateError,
  scanEvents,
} from '../src/keeper.js';

// ----- event scan against an RPC that behaves like soroban-testnet -----

const toid = (ledger, n = 0) => `${((BigInt(ledger) << 32n) | BigInt(n)).toString().padStart(19, '0')}-${n}`;
const borrowEvent = (ledger, n, who) => ({
  ledger,
  topic: [
    xdr.ScVal.scvSymbol('borrow'),
    new Address(Keypair.random().publicKey()).toScVal(),
    new Address(who).toScVal(),
  ],
  pagingToken: toid(ledger, n),
});

/**
 * Fake getEvents: scans at most WINDOW ledgers per request; returns up to `limit` events
 * and a cursor that is the last event's when the page is full, else the window's end
 * (what the live testnet RPC answered: start + 9,999).
 */
function fakeRpc(events, latest, WINDOW = 10_000) {
  const calls = [];
  return {
    calls,
    async getEvents(req) {
      calls.push(req);
      let from;
      let afterToken = null;
      if (req.cursor) {
        from = cursorLedger(req.cursor);
        afterToken = req.cursor;
      } else from = req.startLedger;
      const to = Math.min(from + WINDOW - 1, latest);
      const inRange = events.filter(
        (e) => e.ledger >= from && e.ledger <= to && (afterToken === null || e.pagingToken > afterToken),
      );
      const page = inRange.slice(0, req.limit);
      const cursor = page.length === req.limit ? page.at(-1).pagingToken : toid(to, 0xffffffff >>> 0);
      return { events: page, cursor, latestLedger: latest };
    },
  };
}

const POOL = 'CCABJ4CBJD7V5XHYVYWATH5LBR7VSI2RPCUWF5CXKXUDM5YXMEFTU2OJ';
const users = Array.from({ length: 5 }, () => Keypair.random().publicKey());

test('cold start finds borrowers older than one 10k-ledger window', async () => {
  const latest = 6_300_000;
  const events = [
    borrowEvent(latest - 95_000, 0, users[0]), // 9.5 windows back
    borrowEvent(latest - 40_000, 0, users[1]),
    borrowEvent(latest - 5, 0, users[2]),
  ];
  const rpc = fakeRpc(events, latest);
  const state = { cursor: 0, borrowers: [] };
  await scanEvents(rpc, POOL, state, latest);
  assert.deepEqual(new Set(state.borrowers), new Set(users.slice(0, 3)));
  assert.equal(state.cursor, latest);
  assert.ok(rpc.calls.length >= 10, `paged through every window (${rpc.calls.length} calls)`);
});

test('a 14h+ outage misses nobody', async () => {
  const latest = 6_300_000;
  const state = { cursor: latest - 25_000, borrowers: [users[0]] }; // ~35h down
  const rpc = fakeRpc([borrowEvent(latest - 12_000, 0, users[3])], latest);
  await scanEvents(rpc, POOL, state, latest);
  assert.ok(state.borrowers.includes(users[3]));
  assert.ok(state.borrowers.includes(users[0]), 'known borrowers kept');
});

test('a full page continues inside the same window and re-reads its last ledger', async () => {
  const latest = 1_000;
  const many = Array.from({ length: 450 }, (_, i) => borrowEvent(500 + Math.floor(i / 10), i % 10, Keypair.random().publicKey()));
  const rpc = fakeRpc(many, latest);
  const state = { cursor: 0, borrowers: [] };
  await scanEvents(rpc, POOL, state, latest, { lookback: 100_000, limit: 200 });
  assert.equal(state.borrowers.length, 450);
  assert.equal(state.cursor, latest);
});

test('cursor beyond the latest ledger (testnet reset) starts over', async () => {
  const state = { cursor: 6_300_000, borrowers: [users[0]] };
  const rpc = fakeRpc([borrowEvent(50, 0, users[4])], 100);
  await scanEvents(rpc, POOL, state, 100);
  assert.deepEqual(state.borrowers, [users[4]], 'old-network borrowers dropped');
  assert.equal(state.cursor, 100);
});

test('a filler that keeps the debt is watched (fill_auction data, not topic)', async () => {
  const filler = Keypair.random().publicKey();
  const fill = {
    ledger: 60,
    topic: [xdr.ScVal.scvSymbol('fill_auction'), nativeToScVal(0, { type: 'u32' }), new Address(users[1]).toScVal()],
    value: xdr.ScVal.scvVec([new Address(filler).toScVal(), nativeToScVal(100n, { type: 'i128' }), xdr.ScVal.scvMap([])]),
    pagingToken: toid(60, 0),
  };
  const rpc = fakeRpc([fill], 100);
  const state = { cursor: 0, borrowers: [] };
  await scanEvents(rpc, POOL, state, 100);
  assert.deepEqual(new Set(state.borrowers), new Set([users[1], filler]));
});

test('nothing new: no request', async () => {
  const rpc = fakeRpc([], 100);
  const state = { cursor: 100, borrowers: [] };
  await scanEvents(rpc, POOL, state, 100);
  assert.equal(rpc.calls.length, 0);
});

// ----- auction percent search against Blend's rule -----

/**
 * Blend v2 (user_liquidation_auction.rs): after liquidating p of a position with health h,
 * HF' = (h - k p) / (1 - p) with k = avg_cf / avg_lf x incentive (0.917 for this pool).
 * Partial p must land HF' in [1.03, 1.15]; p > 95 is a full liquidation, checked at 95%
 * and refused only if that would be over 1.15.
 */
function blend(h, k = 0.917) {
  return (pct) => {
    if (h >= 1) return { ok: false, code: POOL_ERRORS.InvalidLiquidation };
    const p = (pct > 95 ? 95 : pct) / 100;
    const hf = (h - k * p) / (1 - p);
    if (pct > 95) return hf > 1.15 ? { ok: false, code: POOL_ERRORS.InvalidLiqTooLarge } : { ok: true };
    if (hf > 1.15) return { ok: false, code: POOL_ERRORS.InvalidLiqTooLarge };
    if (hf < 1.03) return { ok: false, code: POOL_ERRORS.InvalidLiqTooSmall };
    return { ok: true };
  };
}
const search = (h) => {
  let sims = 0;
  const sim = blend(h);
  return findAuctionPercent(async (p) => {
    sims += 1;
    return classifyAuctionSim(sim(p));
  }).then((pct) => ({ pct, sims }));
};

test('every unhealthy position gets an auction, including the old 0.929-0.945 gap', async () => {
  for (let h = 0.5; h < 1; h += 0.001) {
    const { pct, sims } = await search(h);
    assert.notEqual(pct, null, `h=${h.toFixed(3)}`);
    assert.equal(classifyAuctionSim(blend(h)(pct)), 'ok');
    assert.ok(sims <= 8, `h=${h.toFixed(3)}: ${sims} simulations`);
  }
  for (const h of [0.93, 0.935, 0.94, 0.945]) {
    const { pct } = await search(h);
    assert.ok(pct > 25 && pct < 100, `h=${h}: ${pct}`);
  }
});

test('the smallest accepted percent is chosen', async () => {
  const h = 0.97;
  const { pct } = await search(h);
  assert.equal(classifyAuctionSim(blend(h)(pct - 1)), 'small');
});

test('a healthy position costs one simulation', async () => {
  const { pct, sims } = await search(1.2);
  assert.equal(pct, null);
  assert.equal(sims, 1);
});

// ----- what a failed liquidation means -----

test('liquidation errors by auction age', () => {
  const code = (name) => Number(Object.entries(LIQ_ERRORS).find(([, n]) => n === name)[0]);
  assert.equal(onLiquidateError(code('NotProfitable'), 150), 'wait');
  assert.equal(onLiquidateError(code('NotProfitable'), 350), 'alert');
  assert.equal(onLiquidateError(code('FillFailed'), 1), 'wait');
  assert.equal(onLiquidateError(code('FillFailed'), 50), 'alert');
  assert.equal(onLiquidateError(code('UnsupportedAuction'), 10), 'alert');
  assert.equal(onLiquidateError(code('RedeemFailed'), 10), 'alert');
  assert.equal(onLiquidateError(code('NoAuction'), 10), 'forget');
  assert.equal(onLiquidateError(null, 10), 'alert');
});

test('cursor ledger decoding matches the live RPC', () => {
  // Live testnet answer for startLedger 6,200,275: cursor at 6,210,274.
  assert.equal(cursorLedger('0026672928024166399-4294967295'), 6_210_274);
  void nativeToScVal;
});
