// End-to-end run on testnet against deploy/testnet.json.
//
//   npm run e2e
//
// AFTER (our product): a borrower posts TBILL and borrows tUSD; the admin writes the NAV
// down; the keeper (started here as a child process) opens the auction by itself and
// liquidates through our liquidator, which redeems the seized TBILL at the desk.
//
// BEFORE (plain Blend): a second borrower goes under water; an outsider the issuer never
// authorized opens and fills the auction. Blend lets it pay the debt, but the TBILL it
// bought cannot leave the pool: it is stuck as a pool position.
//
// Writes every transaction hash and the final balances to deploy/e2e-run.md and
// deploy/e2e-run.json. Keys come from the stellar CLI store only.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Asset, Operation } from '@stellar/stellar-sdk';
import { Chain, REPO, arg, keypair, loadDeployment, log, sleep } from '../src/chain.js';

const ONE = 10_000_000n;
const NAV_AFTER = BigInt(process.env.E2E_NAV_AFTER ?? 8_500_000n); // $0.85
const NAV_BEFORE = BigInt(process.env.E2E_NAV_BEFORE ?? 7_500_000n); // $0.75
const OUTSIDER_WAIT = Number(process.env.E2E_OUTSIDER_WAIT ?? 200); // ledgers into the auction

const d = loadDeployment();
const C = d.contracts;
const chain = new Chain();
const RUN_FILE = `${REPO}deploy/e2e-run.json`;
const ONLY = process.argv[2] ?? null; // after | before | freeze; default: all three
const SCENARIOS = ONLY ? [ONLY] : ['after', 'before', 'freeze'];
// Re-running one scenario keeps the others' recorded steps.
const previous = existsSync(RUN_FILE) ? JSON.parse(readFileSync(RUN_FILE, 'utf8')) : null;
const run = {
  network: 'testnet',
  startedAt: previous && ONLY ? previous.startedAt : new Date().toISOString(),
  contracts: C,
  steps: (previous && ONLY ? previous.steps : [])
    .filter((st) => !SCENARIOS.includes(st.scenario))
    .map((st) => (st.error ? { ...st, error: firstError(st.error) } : st)),
  balances: Object.fromEntries(Object.entries(previous && ONLY ? previous.balances ?? {} : {}).filter(([k]) => !SCENARIOS.includes(k))),
};

function identity(name) {
  try {
    return execFileSync('stellar', ['keys', 'address', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    execFileSync('stellar', ['keys', 'generate', name, '--network', 'testnet', '--fund'], { stdio: 'ignore' });
    return identity(name);
  }
}

function record(scenario, actor, action, r, extra = {}) {
  const row = { scenario, actor, action, hash: r?.hash ?? null, ledger: r?.ledger ?? null, ...extra };
  run.steps.push(row);
  log('e2e.step', row);
  save();
  return r;
}

const fmt = (v) => {
  const n = BigInt(v ?? 0);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % ONE).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${(a / ONE).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
};

const read = (contract, method, args) => chain.read(d.accounts.admin, contract, method, args);
const balance = async (token, who) => BigInt(await read(token, 'balance', [arg.address(who)]));
const positions = (who) => read(C.pool, 'get_positions', [arg.address(who)]);

/** tUSD debt of `who`, rounded up like Blend does. */
async function debtOf(who) {
  const pos = await positions(who);
  const reserve = await read(C.pool, 'get_reserve', [arg.address(C.tusd)]);
  const dTokens = BigInt(Object.values(pos.liabilities ?? {})[0] ?? 0n);
  const SCALAR_12 = 1_000_000_000_000n;
  return (dTokens * BigInt(reserve.data.d_rate) + SCALAR_12 - 1n) / SCALAR_12;
}

async function trust(kp, assets) {
  const ops = assets.map((a) => Operation.changeTrust({ asset: a }));
  return chain.sendOps(kp, ops);
}

async function borrower(scenario, name, collateral, borrow) {
  const kp = keypair(name);
  const me = kp.publicKey();
  const issuer = keypair(d.identities.tbillIssuer);
  const usdIssuer = keypair(d.identities.tusdIssuer);
  record(scenario, name, 'trustlines TBILL + tUSD', await trust(kp, [TBILL, TUSD]));
  record(scenario, 'TBILL issuer', `authorize ${name}`, await chain.send(issuer, C.tbill, 'set_authorized', [arg.address(me), arg.bool(true)]));
  record(scenario, 'TBILL issuer', `mint ${fmt(collateral)} TBILL to ${name}`, await chain.send(issuer, C.tbill, 'mint', [arg.address(me), arg.i128(collateral)]));
  void usdIssuer;
  const reqs = arg.vec([arg.request(2, C.tbill, collateral), arg.request(4, C.tusd, borrow)]);
  record(scenario, name, `supply ${fmt(collateral)} TBILL, borrow ${fmt(borrow)} tUSD`,
    await chain.send(kp, C.pool, 'submit', [arg.address(me), arg.address(me), arg.address(me), reqs]));
  return kp;
}

async function setNav(scenario, nav) {
  const admin = keypair(d.identities.admin);
  return record(scenario, 'oracle admin', `admin_set_nav ${fmt(nav)}`, await chain.send(admin, C.oracle, 'admin_set_nav', [arg.address(C.tbill), arg.i128(nav)]));
}

/** Run the keeper until it has liquidated `user`; return its relevant log lines. */
function runKeeper(user, timeoutMin = 45) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/keeper.js'], { cwd: `${REPO}services`, env: { ...process.env, HEALTH_EVERY: '3' } });
    const lines = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('keeper did not liquidate in time'));
    }, timeoutMin * 60_000);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.user === user || ev.event === 'keeper.error') {
          lines.push(ev);
          log('e2e.keeper', ev);
        }
        if (ev.event === 'keeper.liquidated' && ev.user === user) {
          clearTimeout(timer);
          child.kill();
          resolve(lines);
        }
      }
    });
    child.stderr.on('data', (c) => process.stderr.write(c));
  });
}

let TBILL;
let TUSD;

async function after() {
  const S = 'after';
  const lender = keypair('e2e-lender');
  const usdIssuer = keypair(d.identities.tusdIssuer);
  record(S, 'e2e-lender', 'trustline tUSD', await trust(lender, [TUSD]));
  record(S, 'tUSD issuer', 'mint 50,000 tUSD to e2e-lender', await chain.send(usdIssuer, C.tusd, 'mint', [arg.address(lender.publicKey()), arg.i128(50_000n * ONE)]));
  const me = lender.publicKey();
  record(S, 'e2e-lender', 'supply 50,000 tUSD to the pool',
    await chain.send(lender, C.pool, 'submit', [arg.address(me), arg.address(me), arg.address(me), arg.vec([arg.request(0, C.tusd, 50_000n * ONE)])]));

  const alice = await borrower(S, 'e2e-alice', 10_000n * ONE, 8_000n * ONE);
  const liqBefore = { tusd: await balance(C.tusd, C.liquidator), tbill: await balance(C.tbill, C.liquidator) };
  const deskBefore = { tusd: await balance(C.tusd, C.desk), tbill: await balance(C.tbill, C.desk) };
  await setNav(S, NAV_AFTER);

  log('e2e.waiting_for_keeper', { user: alice.publicKey() });
  const events = await runKeeper(alice.publicKey());
  for (const ev of events) {
    if (ev.event === 'keeper.auction_started') record(S, 'keeper', `new_auction ${ev.pct}% on e2e-alice`, ev);
    if (ev.event === 'keeper.liquidated') {
      record(S, 'keeper → liquidator', 'liquidate: fill + repay + withdraw + redeem at desk', ev, {
        spent: ev.spent, seized: ev.seized, redeemed: ev.redeemed, profit: ev.profit,
      });
    }
  }
  const a = alice.publicKey();
  run.balances.after = {
    borrower: {
      address: a,
      tbill: await balance(C.tbill, a),
      tusd: await balance(C.tusd, a),
      positions: await positions(a),
    },
    liquidator: {
      tusd: await balance(C.tusd, C.liquidator),
      tbill: await balance(C.tbill, C.liquidator),
      tusdBefore: liqBefore.tusd,
      tbillBefore: liqBefore.tbill,
      positions: await positions(C.liquidator),
    },
    desk: { tusd: await balance(C.tusd, C.desk), tbill: await balance(C.tbill, C.desk), tusdBefore: deskBefore.tusd, tbillBefore: deskBefore.tbill },
  };
  save();
}

async function before() {
  const S = 'before';
  // NAV is now NAV_AFTER; bob borrows near the limit at that price.
  const bob = await borrower(S, 'e2e-bob', 10_000n * ONE, 7_000n * ONE);
  const outsider = keypair('e2e-outsider');
  const o = outsider.publicKey();
  const usdIssuer = keypair(d.identities.tusdIssuer);
  // The outsider holds a TBILL trustline, but the issuer never authorized it.
  record(S, 'e2e-outsider', 'trustlines TBILL (not authorized) + tUSD', await trust(outsider, [TBILL, TUSD]));
  record(S, 'tUSD issuer', 'mint 20,000 tUSD to e2e-outsider', await chain.send(usdIssuer, C.tusd, 'mint', [arg.address(o), arg.i128(20_000n * ONE)]));
  await setNav(S, NAV_BEFORE);

  const b = bob.publicKey();
  let auctionLedger;
  for (const pct of [100, 75, 50, 25]) {
    const args = [arg.u32(0), arg.address(b), arg.addresses([C.tusd]), arg.addresses([C.tbill]), arg.u32(pct)];
    if ((await chain.simulate(o, C.pool, 'new_auction', args)).ok) {
      const r = record(S, 'e2e-outsider', `new_auction ${pct}% on e2e-bob`, await chain.send(outsider, C.pool, 'new_auction', args));
      auctionLedger = r.ledger;
      break;
    }
  }
  if (!auctionLedger) throw new Error('Blend did not accept an auction on e2e-bob');
  log('e2e.waiting_ledgers', { until: auctionLedger + OUTSIDER_WAIT });
  while ((await chain.latestLedger()) < auctionLedger + OUTSIDER_WAIT) await sleep(10_000);

  const fill = [arg.request(6, b, 100), arg.request(5, C.tusd, 20_000n * ONE)];
  const withdrawAll = arg.request(3, C.tbill, 100_000_000_000_000_000_000n);
  const tryFull = await chain.simulate(o, C.pool, 'submit', [arg.address(o), arg.address(o), arg.address(o), arg.vec([...fill, withdrawAll])]);
  record(S, 'e2e-outsider', 'fill + repay + withdraw TBILL (simulated)', null, { result: tryFull.ok ? 'ok' : 'refused', error: tryFull.ok ? null : firstError(tryFull.error) });
  record(S, 'e2e-outsider', 'fill + repay (Blend accepts)', await chain.send(outsider, C.pool, 'submit', [arg.address(o), arg.address(o), arg.address(o), arg.vec(fill)]));
  const pos = await positions(o);
  const stuck = Object.values(pos.collateral ?? {})[0] ?? 0n;
  const tryWithdraw = await chain.simulate(o, C.pool, 'submit', [arg.address(o), arg.address(o), arg.address(o), arg.vec([arg.request(3, C.tbill, stuck)])]);
  record(S, 'e2e-outsider', `withdraw the ${fmt(stuck)} TBILL it bought (simulated)`, null, { result: tryWithdraw.ok ? 'ok' : 'refused', error: tryWithdraw.ok ? null : firstError(tryWithdraw.error) });
  run.balances.before = {
    borrower: { address: b, tbill: await balance(C.tbill, b), tusd: await balance(C.tusd, b), positions: await positions(b) },
    outsider: { address: o, tbill: await balance(C.tbill, o), tusd: await balance(C.tusd, o), positions: pos, stuckCollateral: stuck },
  };
  save();
}

async function freeze() {
  const S = 'freeze';
  const carol = await borrower(S, 'e2e-carol', 2_000n * ONE, 500n * ONE);
  const c = carol.publicKey();
  const issuer = keypair(d.identities.tbillIssuer);
  const asCarol = (reqs) => [arg.address(c), arg.address(c), arg.address(c), arg.vec(reqs)];
  const trySim = async (label, reqs) => {
    const sim = await chain.simulate(c, C.pool, 'submit', asCarol(reqs));
    record(S, 'e2e-carol', `${label} (simulated)`, null, { result: sim.ok ? 'ok' : 'refused', error: sim.ok ? null : firstError(sim.error) });
    return sim.ok;
  };
  // Mint the TBILL for the deposit attempt before the freeze.
  record(S, 'TBILL issuer', 'mint 100 TBILL to e2e-carol', await chain.send(issuer, C.tbill, 'mint', [arg.address(c), arg.i128(100n * ONE)]));
  try {
    record(S, 'TBILL issuer', 'freeze the pool: set_authorized(pool, false)', await chain.send(issuer, C.tbill, 'set_authorized', [arg.address(C.pool), arg.bool(false)]));
    await trySim('deposit 100 TBILL', [arg.request(2, C.tbill, 100n * ONE)]);
    await trySim('withdraw 100 TBILL', [arg.request(3, C.tbill, 100n * ONE)]);
    await trySim('borrow 100 tUSD', [arg.request(4, C.tusd, 100n * ONE)]);
    if (await trySim('repay 100 tUSD', [arg.request(5, C.tusd, 100n * ONE)])) {
      record(S, 'e2e-carol', 'repay 100 tUSD while frozen', await chain.send(carol, C.pool, 'submit', asCarol([arg.request(5, C.tusd, 100n * ONE)])));
    }
  } finally {
    record(S, 'TBILL issuer', 'lift the freeze: set_authorized(pool, true)', await chain.send(issuer, C.tbill, 'set_authorized', [arg.address(C.pool), arg.bool(true)]));
  }
  // Blend pulls the whole repay amount and refunds the excess, so the wallet must hold it.
  const repay = (await debtOf(c)) + ONE;
  const have = await balance(C.tusd, c);
  if (have < repay) {
    record(S, 'tUSD issuer', `mint ${fmt(repay - have)} tUSD to e2e-carol for interest`, await chain.send(keypair(d.identities.tusdIssuer), C.tusd, 'mint', [arg.address(c), arg.i128(repay - have)]));
  }
  record(S, 'e2e-carol', 'repay all and withdraw all TBILL after the freeze', await chain.send(carol, C.pool, 'submit',
    asCarol([arg.request(5, C.tusd, repay), arg.request(3, C.tbill, 100_000_000_000_000_000_000n)])));
  run.balances.freeze = { borrower: { address: c, tbill: await balance(C.tbill, c), tusd: await balance(C.tusd, c), positions: await positions(c) } };
  save();
}

/** The informative part of a simulation error: the contract error, named when we know it. */
function firstError(raw) {
  // Stellar Asset Contract errors that show up here (TBILL is a SAC).
  const SAC_ERRORS = { 11: 'BalanceDeauthorizedError: the TBILL issuer has not authorized this holder', 13: 'TrustlineMissingError' };
  const m = /Error\(Contract, #(\d+)\)/.exec(raw);
  if (m) return `Error(Contract, #${m[1]})${SAC_ERRORS[m[1]] ? ` ${SAC_ERRORS[m[1]]}` : ''}`;
  const other = /Error\((Auth|Storage|Budget|Value|Object|Crypto|Events|Context), (\w+)\)/.exec(raw);
  return other ? other[0] : String(raw).split('\n')[0].slice(0, 200);
}

// ----- report -----

const link = (h) => (h ? `[\`${h.slice(0, 10)}…\`](https://stellar.expert/explorer/testnet/tx/${h})` : '— (simulation)');

function markdown() {
  const rows = (s) => run.steps.filter((r) => r.scenario === s).map((r) => `| ${r.actor} | ${r.action}${r.result === 'refused' ? `<br>→ refused: \`${r.error}\`` : r.result === 'ok' ? '<br>→ succeeds' : ''} | ${link(r.hash)} | ${r.ledger ?? ''} |`).join('\n');
  const A = run.balances.after;
  const B = run.balances.before;
  const F = run.balances.freeze;
  const liq = run.steps.find((r) => r.action.startsWith('liquidate'));
  return `# End-to-end run on testnet

Started ${run.startedAt}, finished ${run.finishedAt ?? '(running)'}. Produced by \`services/scripts/e2e.js\` against the addresses in \`deploy/testnet.json\`. Amounts in tokens (7 decimals).

## After: our liquidator (authorized by the TBILL issuer)

NAV written down to $${fmt(NAV_AFTER)}. The keeper opened the auction and liquidated on its own.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('after')}
${liq ? `
Liquidation: spent **${fmt(liq.spent)} tUSD**, seized **${fmt(liq.seized)} TBILL**, desk paid **${fmt(liq.redeemed)} tUSD**, profit **${fmt(liq.profit)} tUSD**.
` : ''}
${A ? `| Balance after | TBILL | tUSD |
|---|---|---|
| Borrower ${A.borrower.address.slice(0, 6)}… (wallet) | ${fmt(A.borrower.tbill)} | ${fmt(A.borrower.tusd)} |
| Liquidator contract | ${fmt(A.liquidator.tbill)} (before ${fmt(A.liquidator.tbillBefore)}) | ${fmt(A.liquidator.tusd)} (before ${fmt(A.liquidator.tusdBefore)}) |
| Redemption desk | ${fmt(A.desk.tbill)} (before ${fmt(A.desk.tbillBefore)}) | ${fmt(A.desk.tusd)} (before ${fmt(A.desk.tusdBefore)}) |

Liquidator positions left in the pool: \`${JSON.stringify(A.liquidator.positions, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}\`
` : ''}
## Before: an outsider without the issuer's authorization

NAV written down to $${fmt(NAV_BEFORE)}. The outsider filled at ${OUTSIDER_WAIT} ledgers into the auction.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('before')}

${B ? `| Balance after | TBILL in wallet | tUSD | TBILL stuck in the pool (b-tokens) |
|---|---|---|---|
| Outsider ${B.outsider.address.slice(0, 6)}… | ${fmt(B.outsider.tbill)} | ${fmt(B.outsider.tusd)} | ${fmt(B.outsider.stuckCollateral)} |

The outsider paid the debt, owns the collateral on paper, and cannot take it out of the pool.
` : ''}
## Issuer freezes the pool

The TBILL issuer revokes the pool's authorization, a borrower tries each action, the issuer restores it.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('freeze')}
${F ? `
Borrower after the freeze is lifted: ${fmt(F.borrower.tbill)} TBILL and ${fmt(F.borrower.tusd)} tUSD in the wallet, positions \`${JSON.stringify(F.borrower.positions, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}\`.
` : ''}
## Reset

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('reset')}
`;
}

function save() {
  const json = JSON.stringify(run, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  writeFileSync(RUN_FILE, `${json}\n`);
  writeFileSync(`${REPO}deploy/e2e-run.md`, markdown());
}

async function main() {
  TBILL = new Asset('TBILL', d.accounts.tbillIssuer);
  TUSD = new Asset('TUSD', d.accounts.tusdIssuer);
  for (const n of ['e2e-lender', 'e2e-alice', 'e2e-bob', 'e2e-outsider', 'e2e-carol']) identity(n);
  if (SCENARIOS.includes('after')) await after();
  if (SCENARIOS.includes('before')) await before();
  if (SCENARIOS.includes('freeze')) await freeze();
  // Leave the pool at a normal NAV for whoever opens the app next.
  run.steps = run.steps.filter((st) => st.scenario !== 'reset');
  await setNav('reset', BigInt(process.env.E2E_NAV_RESET ?? ONE));
  run.finishedAt = new Date().toISOString();
  save();
  log('e2e.done', { report: 'deploy/e2e-run.md' });
}

main().catch((e) => {
  log('e2e.failed', { error: String(e?.message ?? e) });
  run.error = String(e?.message ?? e);
  save();
  process.exit(1);
});
