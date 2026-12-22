// TTL guard: keeps the shared storage of the protocol live, so no user transaction has to.
//
// Every contract here (ours and Blend's pool) extends its own shared entries once their TTL
// drops below a threshold, and the transaction that happens to cross it pays the rent. With
// testnet rent near its peak that payment (a day of rent for the 57 KB pool code alone) is
// more than one transaction may pay, so the first borrow of the day would simply fail. The
// guard extends those entries ahead of time in steps under the fee cap (see ttl.js) and
// keeps them above each contract's threshold, so the contracts never extend them themselves.
//
// Entries keyed by a user account (Blend positions, ~100-day threshold) are left to their
// owners: they are small, and a new user's first deposit pays for its own.
import { pathToFileURL } from 'node:url';
import { Keypair, Operation, TransactionBuilder, BASE_FEE, Horizon } from '@stellar/stellar-sdk';
import { Chain, arg, getAccount, keypair, loadDeployment, log, sleep } from './chain.js';
import { beat } from './health.js';
import { alert } from './alert.js';
import { CONTRACT_TTL_THRESHOLD, DAY_LEDGERS, ensureTtl, footprintOf, networkIo } from './ttl.js';

/** Blend v2 pool storage thresholds (pool/src/storage.rs). */
export const BLEND_INSTANCE_THRESHOLD = 30 * DAY_LEDGERS;
export const BLEND_SHARED_THRESHOLD = 45 * DAY_LEDGERS;

/**
 * Required TTL for one footprint entry, or null to leave it alone.
 * `entry` = { contract, kind: 'instance' | 'code' | 'data', userKeyed }
 */
export function requiredTtl(entry, { ours, pool }, margin) {
  if (entry.kind === 'code') return CONTRACT_TTL_THRESHOLD + margin; // extended with the instance
  if (ours.includes(entry.contract)) return CONTRACT_TTL_THRESHOLD + margin;
  if (entry.contract === pool) {
    if (entry.kind === 'instance') return BLEND_INSTANCE_THRESHOLD + margin;
    if (entry.userKeyed) return null;
    return BLEND_SHARED_THRESHOLD + margin;
  }
  return null; // token contracts, accounts, trustlines: not ours to keep
}

/** Describe a LedgerKey: which contract, what kind, keyed by an account? */
export function describeKey(key) {
  const json = JSON.stringify(key);
  if (/contract_code|contractCode/.test(json)) return { contract: null, kind: 'code', userKeyed: false };
  const contract = /"contract":"(C[A-Z2-7]{55})"/.exec(json)?.[1] ?? null;
  if (!contract) return { contract: null, kind: 'other', userKeyed: false };
  const kind = /ledger_key_contract_instance|ledgerKeyContractInstance/.test(json) ? 'instance' : 'data';
  return { contract, kind, userKeyed: /"address":"G[A-Z2-7]{55}"/.test(json) };
}

/** Top the payer up from friendbot (testnet only) when it runs low. */
async function topUp(chain, kp, minXlm) {
  const horizon = new Horizon.Server(process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org');
  const acct = await horizon.loadAccount(kp.publicKey());
  const xlm = Number(acct.balances.find((b) => b.asset_type === 'native')?.balance ?? 0);
  if (xlm >= minXlm) return xlm;
  const donor = Keypair.random();
  const res = await fetch(`https://friendbot.stellar.org/?addr=${donor.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot ${res.status}`);
  const account = await getAccount(chain.server, donor.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: chain.passphrase })
    .addOperation(Operation.accountMerge({ destination: kp.publicKey() }))
    .setTimeout(60)
    .build();
  tx.sign(donor);
  await chain.submit(tx, 'top-up merge');
  log('ttl.topped_up', { before: xlm });
  return xlm + 10_000;
}

async function main() {
  const d = loadDeployment();
  const chain = new Chain();
  // Paid by the keeper's operator account (its key is on the server; the admin key is not).
  const kp = keypair(process.env.TTL_IDENTITY ?? d.identities.operator);
  const me = kp.publicKey();
  const { oracle, desk, liquidator, pool, tbill, tusd } = d.contracts;
  const everyMs = Number(process.env.TTL_EVERY_MS ?? 30 * 60 * 1000);
  // Stay this far above each threshold: several guard periods, so one missed run is harmless.
  const margin = Number(process.env.TTL_MARGIN_LEDGERS ?? 3 * 720);
  const minXlm = Number(process.env.TTL_MIN_XLM ?? 3000);
  const io = networkIo(chain, kp);
  const ctx = { ours: [oracle, desk, liquidator], pool };
  log('ttl.start', { payer: me, everyMs, margin });

  // Calls that between them touch every shared entry on the borrow and liquidation paths.
  // The issuers can supply without holding a balance (a transfer from the issuer mints).
  const probes = [
    // The desk's quote reads the oracle, so it covers the oracle's entries as well.
    [me, desk, 'quote', async () => [arg.i128(10_000_000n)]],
    [me, liquidator, 'owner', async () => []],
    [d.accounts.tusdIssuer, pool, 'submit', async () => [arg.address(d.accounts.tusdIssuer), arg.address(d.accounts.tusdIssuer), arg.address(d.accounts.tusdIssuer), arg.vec([arg.request(0, tusd, 10_000_000n)])]],
    [d.accounts.tbillIssuer, pool, 'submit', async () => [arg.address(d.accounts.tbillIssuer), arg.address(d.accounts.tbillIssuer), arg.address(d.accounts.tbillIssuer), arg.vec([arg.request(2, tbill, 10_000_000n)])]],
  ];

  // Keys seen by earlier passes: if a probe fails (say the issuer has frozen the pool, so a
  // TBILL deposit cannot be simulated), its entries are still kept live.
  const known = new Map();
  let failures = 0;
  for (;;) {
    const problems = [];
    const note = (where, err) => {
      problems.push(`${where}: ${String(err?.message ?? err).slice(0, 160)}`);
      log('ttl.error', { where, error: String(err?.message ?? err) });
    };
    try {
      await topUp(chain, kp, minXlm);
    } catch (err) {
      note('top-up', err);
    }
    for (const [source, id, method, args] of probes) {
      try {
        for (const key of await footprintOf(chain, source, id, method, await args())) known.set(key.toXDR('base64'), key);
      } catch (err) {
        note(`probe ${method}`, err);
      }
    }
    let fee = 0n;
    let count = 0;
    let entries = 0;
    // One entry at a time, so one that cannot be extended does not hold up the others.
    for (const key of known.values()) {
      const need = requiredTtl(describeKey(key), ctx, margin);
      if (need === null) continue;
      entries += 1;
      try {
        const done = await ensureTtl(io, [key], need);
        count += done.length;
        fee += done.reduce((a, x) => a + x.fee, 0n);
      } catch (err) {
        note(`extend ${describeKey(key).kind} ${describeKey(key).contract ?? ''}`, err);
      }
    }
    log('ttl.pass', { entries, extensions: count, feeXlm: Number(fee) / 1e7, problems: problems.length });
    beat('ttl', { entries, extensions: count, problems: problems.length });
    failures = problems.length ? failures + 1 : 0;
    if (failures === 3) await alert(`TTL guard: problems in 3 passes in a row. ${problems.join('; ').slice(0, 300)}`);
    await sleep(everyMs);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on('SIGTERM', () => {
    log('ttl.stop');
    process.exit(0);
  });
  main().catch((e) => {
    log('ttl.crash', { error: String(e?.stack ?? e) });
    setTimeout(() => process.exit(1), 5000);
  });
}
