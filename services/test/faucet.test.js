import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateApproved, refusal, recordClaim, revokedByIssuer } from '../src/faucet.js';

const A = 'GAUTIHJLQCWXIF4CZX2RE2PUX77S2BZ55XP4I4ZDPOQK57FZ34YSOVUP';
const B = 'GCNIS5HD3AVNJYGQTXK2HLCSDW3RRPNRDO3YKYPBNUXVGREEGLA3AIMR';
const limits = { tbill: 1n, tusd: 1n, cooldown: 86400, dailyCap: 2 };
const T0 = Date.UTC(2026, 11, 17, 12) / 1000;

test('faucet refuses anything that is not a G address', () => {
  assert.equal(refusal({}, 'CAW6DKGMGPP3WGOPNOF7GZLACHQGQTWQOBZE3FNUOMRI6QK3EQ2XCMCI', T0, limits).status, 400);
  assert.equal(refusal({}, 'hello', T0, limits).status, 400);
  assert.equal(refusal({}, A, T0, limits), null);
});

test('faucet: one claim per address per cooldown', () => {
  const s = recordClaim({}, A, T0);
  assert.equal(refusal(s, A, T0 + 86399, limits).status, 429);
  assert.equal(refusal(s, A, T0 + 86400, limits), null);
  assert.equal(refusal(s, B, T0 + 1, limits), null);
});

test('faucet: daily cap across addresses, reset at 00:00 UTC', () => {
  let s = recordClaim({}, A, T0);
  s = recordClaim(s, B, T0 + 1);
  const C = 'GCARGXILIZ4EQPYT363QRVUXP4AJKMDLU436KIVSXFJ63DCOKYRIIDY3';
  assert.equal(refusal(s, C, T0 + 2, limits).status, 429);
  assert.equal(refusal(s, C, T0 + 12 * 3600, limits), null); // next UTC day
});

test('faucet: per-IP daily limit', () => {
  const lim = { ...limits, dailyCap: 100, ipDaily: 2 };
  let s = recordClaim({}, A, T0, '1.2.3.4');
  s = recordClaim(s, B, T0 + 1, '1.2.3.4');
  const C = 'GCARGXILIZ4EQPYT363QRVUXP4AJKMDLU436KIVSXFJ63DCOKYRIIDY3';
  assert.equal(refusal(s, C, T0 + 2, lim, '1.2.3.4').status, 429);
  assert.equal(refusal(s, C, T0 + 2, lim, '5.6.7.8'), null);
});

test('faucet: an interrupted claim is resumed, not refused', () => {
  const s = recordClaim({}, A, T0);
  s.pending = { [A]: { started: T0 + 10, hashes: { authorize: 'h1' } } };
  assert.equal(refusal(s, A, T0 + 20, limits), null);
  recordClaim(s, A, T0 + 30);
  assert.equal(s.pending[A], undefined);
  assert.equal(refusal(s, A, T0 + 40, limits).status, 429);
});

test('faucet: never re-approves an address the issuer revoked', () => {
  const s = { approved: { TB1: { [A]: T0 } } };
  assert.equal(revokedByIssuer(s, 'TB1', A, false), true);
  assert.equal(revokedByIssuer(s, 'TB1', A, false, T0 - 100), true, 'trustline older than the approval');
  assert.equal(revokedByIssuer(s, 'TB1', A, true), false);
  assert.equal(revokedByIssuer(s, 'TB1', B, false), false, 'never approved: a first approval');
});

test('faucet: a testnet reset or a re-created trustline is not a revocation', () => {
  const s = { approved: { TB1: { [A]: T0 } } };
  assert.equal(revokedByIssuer(s, 'TB2', A, false), false, 'new TBILL contract after a reset');
  assert.equal(revokedByIssuer(s, 'TB1', A, false, T0 + 60), false, 'trustline removed and added again');
});

test('faucet: flat approvals from older state move under the current TBILL', () => {
  const s = migrateApproved({ approved: { [A]: T0 } }, 'TB1');
  assert.deepEqual(s.approved, { TB1: { [A]: T0 } });
  assert.deepEqual(migrateApproved(s, 'TB1').approved, { TB1: { [A]: T0 } });
});
