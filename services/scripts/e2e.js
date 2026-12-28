// End-to-end run on testnet against deploy/testnet.json.
//
//   npm run e2e [after] [before] [freeze]
//
// AFTER (our product): a borrower posts TBILL and borrows tUSD; the admin writes the NAV
// down; the keeper (started here as a child process) opens the auction by itself and
// liquidates through our liquidator, which redeems the seized TBILL at the desk.
//
// BEFORE (plain Blend): a second, small borrower goes under water; an outsider the issuer
// never authorized opens and fills the auction. Blend lets it pay the debt, but the TBILL it
// bought cannot leave the pool.
//
// FREEZE: the issuer revokes the pool's authorization. The keeper notices and puts the pool
// on ice (no new borrowing); the borrower can still repay. When the issuer lifts the freeze
// the keeper reactivates the pool.
//
// Every scenario uses fresh throwaway accounts (in memory, funded by friendbot) and starts
// from NAV $1. The NAV is restored to $1 at the end even if the run fails, so the pool is
// left usable. A keeper running as a systemd unit on this machine is stopped for the run
// (it would race the outsider and share the operator key) and started again afterwards.
//
// E2E_KEEPER=server: no keeper is started here. The keeper that runs 24/7 on the server
// (ssh host E2E_SERVER, default stellar-do) does the work, and the run follows its journal
// over ssh. The outsider in BEFORE then fills early (E2E_OUTSIDER_WAIT, default 150
// ledgers), before the auction is profitable for our liquidator, so the two do not race.
//
// Writes every transaction hash and the final balances to deploy/e2e-run.md and
// deploy/e2e-run.json. Issuer/admin keys come from the stellar CLI store only.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Asset, Keypair, Operation } from '@stellar/stellar-sdk';
import { Chain, DEPLOYMENT, REPO, arg, keypair, loadDeployment, log, sleep } from '../src/chain.js';

const ONE = 10_000_000n;
const NAV_START = ONE; // $1.00
const NAV_DOWN = BigInt(process.env.E2E_NAV_DOWN ?? 9_000_000n); // $0.90, the oracle's lower bound
const SERVER_KEEPER = process.env.E2E_KEEPER === 'server';
const SERVER = process.env.E2E_SERVER ?? 'stellar-do';
const OUTSIDER_WAIT = Number(process.env.E2E_OUTSIDER_WAIT ?? (SERVER_KEEPER ? 150 : 200)); // ledgers into the auction
const KEEPER_UNIT = process.env.E2E_KEEPER_UNIT ?? 'tbill-keeper'; // 'none': no service keeper to stop
// E2E_OUT=path/run writes path/run.json and path/run.md (default deploy/e2e-run).
const OUT = process.env.E2E_OUT ?? `${REPO}deploy/e2e-run`;
// TBILL the AFTER borrower posts; it borrows 84% of it (health 0.92 at $0.90).
const COLLATERAL = BigInt(process.env.E2E_COLLATERAL ?? 10_000n);
const WITHDRAW_ALL = 100_000_000_000_000_000_000n;

const d = loadDeployment();
const C = d.contracts;
const chain = new Chain();
const RUN_FILE = `${OUT}.json`;
const ALL = ['after', 'before', 'freeze'];
const ONLY = process.argv.length > 2 ? process.argv.slice(2) : null; // e.g. `before freeze`; default: all
if (ONLY?.some((s) => !ALL.includes(s))) throw new Error(`scenarios: ${ALL.join(', ')}`);
const SCENARIOS = ONLY ?? ALL;
// Re-running one scenario keeps the others' recorded steps.
const previous = existsSync(RUN_FILE) ? JSON.parse(readFileSync(RUN_FILE, 'utf8')) : null;
const keepOld = (st) => previous && ONLY && !SCENARIOS.includes(st) && st !== 'reset';
const run = {
  network: 'testnet',
  startedAt: new Date().toISOString(),
  contracts: C,
  keeper: SERVER_KEEPER ? `server (${SERVER}, systemd unit ${KEEPER_UNIT})` : 'child process of this run',
  steps: (previous?.steps ?? []).filter((st) => keepOld(st.scenario)),
  // When each scenario's rows were recorded: kept ones come from an earlier run.
  recorded: Object.fromEntries(
    ALL.map((st) => [st, keepOld(st) ? (previous.recorded?.[st] ?? previous.startedAt) : new Date().toISOString()]),
  ),
  balances: Object.fromEntries(Object.entries(previous?.balances ?? {}).filter(([k]) => keepOld(k))),
};

const fmt = (v) => {
  const n = BigInt(v ?? 0);
  const neg = n < 0n;
  const a = neg ? -n : n;
  const frac = (a % ONE).toString().padStart(7, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${(a / ONE).toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
};

function record(scenario, actor, action, r, extra = {}) {
  const row = { scenario, actor, action, hash: r?.hash ?? null, ledger: r?.ledger ?? null, ...extra };
  run.steps.push(row);
  log('e2e.step', row);
  save();
  return r;
}

const read = (contract, method, args) => chain.read(d.accounts.admin, contract, method, args);
const balance = async (token, who) => BigInt(await read(token, 'balance', [arg.address(who)]));
const positions = (who) => read(C.pool, 'get_positions', [arg.address(who)]);
const submit = (kp, reqs) => {
  const me = arg.address(kp.publicKey());
  return chain.send(kp, C.pool, 'submit', [me, me, me, arg.vec(reqs)]);
};
const simSubmit = (who, reqs) =>
  chain.simulate(who, C.pool, 'submit', [arg.address(who), arg.address(who), arg.address(who), arg.vec(reqs)]);

/** tUSD debt of `who`, rounded up like Blend does. */
async function debtOf(who) {
  const pos = await positions(who);
  const reserve = await read(C.pool, 'get_reserve', [arg.address(C.tusd)]);
  const dTokens = BigInt(Object.values(pos.liabilities ?? {})[0] ?? 0n);
  const SCALAR_12 = 1_000_000_000_000n;
  return (dTokens * BigInt(reserve.data.d_rate) + SCALAR_12 - 1n) / SCALAR_12;
}

let TBILL;
let TUSD;

/** A fresh account for this run only: never written to the key store. */
async function throwaway(scenario, role, trustlines) {
  const kp = Keypair.random();
  const res = await fetch(`https://friendbot.stellar.org?addr=${kp.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot ${res.status} for ${role}`);
  record(scenario, role, `new account ${kp.publicKey().slice(0, 6)}… (friendbot)`, null);
  if (trustlines.length) {
    const r = await chain.sendOps(kp, trustlines.map((asset) => Operation.changeTrust({ asset })));
    record(scenario, role, `trustlines ${trustlines.map((a) => a.code).join(' + ')}`, r);
  }
  return kp;
}

async function borrower(scenario, role, collateral, borrow) {
  const kp = await throwaway(scenario, role, [TBILL, TUSD]);
  const me = kp.publicKey();
  const issuer = keypair(d.identities.tbillIssuer);
  record(scenario, 'TBILL issuer', `authorize the ${role}`, await chain.send(issuer, C.tbill, 'set_authorized', [arg.address(me), arg.bool(true)]));
  record(scenario, 'TBILL issuer', `mint ${fmt(collateral)} TBILL to the ${role}`, await chain.send(issuer, C.tbill, 'mint', [arg.address(me), arg.i128(collateral)]));
  record(scenario, role, `supply ${fmt(collateral)} TBILL, borrow ${fmt(borrow)} tUSD`,
    await submit(kp, [arg.request(2, C.tbill, collateral), arg.request(4, C.tusd, borrow)]));
  return kp;
}

async function setNav(scenario, nav, label = `admin_set_nav ${fmt(nav)}`) {
  const admin = keypair(d.identities.admin);
  return record(scenario, 'oracle admin', label, await chain.send(admin, C.oracle, 'admin_set_nav', [arg.address(C.tbill), arg.i128(nav)]));
}

/** Start every scenario at NAV $1 (the oracle bounds how far below that we can go). */
async function navToStart(scenario) {
  const last = await read(C.oracle, 'last_nav', [arg.address(C.tbill)]);
  if (!last || BigInt(last.price) !== NAV_START) await setNav(scenario, NAV_START, 'restore NAV $1 (admin_set_nav)');
}

/** The keeper as a child process; `waitFor` resolves on the first log line matching. */
function startKeeper() {
  const seen = [];
  const waiters = [];
  let child;
  let stopped = false;
  // Server mode: every (re)connect replays the journal since this run started following it,
  // so a dropped ssh session loses no line; lines already seen are skipped.
  const since = Math.floor(Date.now() / 1000) - 5;
  const lines = new Set();
  // Like systemd would: if the keeper exits during a scenario, start it again.
  const spawnChild = () => {
    child = SERVER_KEEPER
      ? // Follow the server keeper's log from now on; nothing runs locally.
        spawn('ssh', ['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=6', SERVER,
          'journalctl', '-u', KEEPER_UNIT, '-f', '--since', `@${since}`, '-o', 'cat'])
      : spawn(process.execPath, ['src/keeper.js'], {
          cwd: `${REPO}services`,
          env: { ...process.env, HEALTH_EVERY: '3' },
        });
    child.stdout.on('data', onData);
    child.stderr.on('data', (c) => process.stderr.write(c));
    child.on('exit', (code) => {
      if (stopped) return;
      log('e2e.keeper_restart', { code });
      setTimeout(() => !stopped && spawnChild(), 2000);
    });
  };
  let buf = '';
  const onData = (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (lines.has(line)) continue;
      lines.add(line);
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      log('e2e.keeper', ev);
      seen.push(ev);
      for (const w of [...waiters]) {
        if (w.pred(ev)) {
          waiters.splice(waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(ev);
        }
      }
    }
  };
  spawnChild();
  return {
    waitFor(pred, what, timeoutMin = 45) {
      const hit = seen.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`keeper: no ${what} in ${timeoutMin} min`)), timeoutMin * 60_000);
        waiters.push({ pred, resolve, timer });
      });
    },
    stop: () => {
      stopped = true;
      child.kill('SIGTERM');
    },
  };
}

async function after() {
  const S = 'after';
  await navToStart(S);
  // At $1 the borrower may borrow 0.9 x 0.95 = 85.5% of the collateral; at $0.90 health is 0.92.
  const alice = await borrower(S, 'borrower', COLLATERAL * ONE, (COLLATERAL * 84n / 100n) * ONE);
  const a = alice.publicKey();
  const liqBefore = { tusd: await balance(C.tusd, C.liquidator), tbill: await balance(C.tbill, C.liquidator) };
  const deskBefore = { tusd: await balance(C.tusd, C.desk), tbill: await balance(C.tbill, C.desk) };
  const keeper = startKeeper();
  try {
    await setNav(S, NAV_DOWN);
    const started = await keeper.waitFor((e) => e.event === 'keeper.auction_started' && e.user === a, 'auction');
    record(S, 'keeper', `new_auction ${started.pct}% on the borrower`, started);
    const ev = await keeper.waitFor((e) => e.event === 'keeper.liquidated' && e.user === a, 'liquidation');
    record(S, 'keeper → liquidator', 'liquidate: fill + repay + withdraw + redeem at desk', ev, {
      spent: ev.spent, seized: ev.seized, redeemed: ev.redeemed, profit: ev.profit, age: ev.age,
    });
  } finally {
    keeper.stop();
  }
  run.balances.after = {
    borrower: { address: a, tbill: await balance(C.tbill, a), tusd: await balance(C.tusd, a), positions: await positions(a) },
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
  await navToStart(S);
  // Small on purpose: the outsider's TBILL stays in the pool for good and counts against
  // the supply cap.
  const bob = await borrower(S, 'borrower', 1_000n * ONE, 840n * ONE);
  const b = bob.publicKey();
  // The outsider holds a TBILL trustline, but the issuer never authorized it.
  const outsider = await throwaway(S, 'outsider', [TBILL, TUSD]);
  const o = outsider.publicKey();
  record(S, 'tUSD issuer', 'mint 2,000 tUSD to the outsider', await chain.send(keypair(d.identities.tusdIssuer), C.tusd, 'mint', [arg.address(o), arg.i128(2_000n * ONE)]));
  await setNav(S, NAV_DOWN);

  let auctionLedger;
  // With the server keeper live, it may open the auction before the outsider does: then the
  // outsider fills that one.
  const existing = async () => {
    try {
      return await read(C.pool, 'get_auction', [arg.u32(0), arg.address(b)]);
    } catch {
      return null;
    }
  };
  for (let pct = 100; pct >= 1 && !auctionLedger; pct -= 1) {
    const open = await existing();
    if (open) {
      auctionLedger = Number(open.block) - 1;
      record(S, 'keeper (server)', `had already opened the auction (block ${open.block})`, null);
      break;
    }
    const args = [arg.u32(0), arg.address(b), arg.addresses([C.tusd]), arg.addresses([C.tbill]), arg.u32(pct)];
    if ((await chain.simulate(o, C.pool, 'new_auction', args)).ok) {
      auctionLedger = record(S, 'outsider', `new_auction ${pct}% on the borrower`, await chain.send(outsider, C.pool, 'new_auction', args)).ledger;
    }
  }
  if (!auctionLedger) throw new Error('Blend did not accept an auction on the borrower');
  log('e2e.waiting_ledgers', { until: auctionLedger + OUTSIDER_WAIT });
  while ((await chain.latestLedger()) < auctionLedger + OUTSIDER_WAIT) await sleep(10_000);

  if (!(await existing())) throw new Error('the auction on the small borrower is gone before the outsider could fill it');
  const fill = [arg.request(6, b, 100), arg.request(5, C.tusd, 2_000n * ONE)];
  const tryFull = await simSubmit(o, [...fill, arg.request(3, C.tbill, WITHDRAW_ALL)]);
  record(S, 'outsider', 'fill + repay + withdraw TBILL (simulated)', null, { result: tryFull.ok ? 'ok' : 'refused', error: tryFull.ok ? null : firstError(tryFull.error) });
  record(S, 'outsider', 'fill + repay (Blend accepts)', await submit(outsider, fill));
  const pos = await positions(o);
  const stuck = Object.values(pos.collateral ?? {})[0] ?? 0n;
  const tryWithdraw = await simSubmit(o, [arg.request(3, C.tbill, stuck)]);
  record(S, 'outsider', `withdraw the ${fmt(stuck)} TBILL it bought (simulated)`, null, { result: tryWithdraw.ok ? 'ok' : 'refused', error: tryWithdraw.ok ? null : firstError(tryWithdraw.error) });
  run.balances.before = {
    borrower: { address: b, tbill: await balance(C.tbill, b), tusd: await balance(C.tusd, b), positions: await positions(b) },
    outsider: { address: o, tbill: await balance(C.tbill, o), tusd: await balance(C.tusd, o), positions: pos, stuckCollateral: stuck },
  };
  save();
}

async function freeze() {
  const S = 'freeze';
  await navToStart(S);
  const carol = await borrower(S, 'borrower', 2_000n * ONE, 500n * ONE);
  const c = carol.publicKey();
  const issuer = keypair(d.identities.tbillIssuer);
  const trySim = async (label, reqs) => {
    const sim = await simSubmit(c, reqs);
    record(S, 'borrower', `${label} (simulated)`, null, { result: sim.ok ? 'ok' : 'refused', error: sim.ok ? null : firstError(sim.error) });
    return sim.ok;
  };
  record(S, 'TBILL issuer', 'mint 100 TBILL to the borrower', await chain.send(issuer, C.tbill, 'mint', [arg.address(c), arg.i128(100n * ONE)]));
  const keeper = startKeeper();
  try {
    record(S, 'TBILL issuer', 'freeze the pool: set_authorized(pool, false)', await chain.send(issuer, C.tbill, 'set_authorized', [arg.address(C.pool), arg.bool(false)]));
    try {
      const iced = await keeper.waitFor((e) => e.event === 'keeper.pool_iced', 'pool on ice', 10);
      record(S, 'keeper (pool guardian)', 'sees the freeze: set_status(2), pool on ice', iced);
      await trySim('deposit 100 TBILL', [arg.request(2, C.tbill, 100n * ONE)]);
      await trySim('withdraw 100 TBILL', [arg.request(3, C.tbill, 100n * ONE)]);
      await trySim('borrow 100 tUSD', [arg.request(4, C.tusd, 100n * ONE)]);
      if (await trySim('repay 100 tUSD', [arg.request(5, C.tusd, 100n * ONE)])) {
        record(S, 'borrower', 'repay 100 tUSD while frozen', await submit(carol, [arg.request(5, C.tusd, 100n * ONE)]));
      }
    } finally {
      record(S, 'TBILL issuer', 'lift the freeze: set_authorized(pool, true)', await chain.send(issuer, C.tbill, 'set_authorized', [arg.address(C.pool), arg.bool(true)]));
    }
    const back = await keeper.waitFor((e) => e.event === 'keeper.pool_reactivated', 'pool reactivation', 10);
    record(S, 'keeper (pool guardian)', 'sees the freeze lifted: set_status(0), pool active', back);
  } finally {
    keeper.stop();
  }
  // Blend pulls the whole repay amount and refunds the excess, so the wallet must hold it.
  const repay = (await debtOf(c)) + ONE;
  const have = await balance(C.tusd, c);
  if (have < repay) {
    record(S, 'tUSD issuer', `mint ${fmt(repay - have)} tUSD to the borrower for interest`, await chain.send(keypair(d.identities.tusdIssuer), C.tusd, 'mint', [arg.address(c), arg.i128(repay - have)]));
  }
  record(S, 'borrower', 'repay all and withdraw all TBILL after the freeze', await submit(carol, [arg.request(5, C.tusd, repay), arg.request(3, C.tbill, WITHDRAW_ALL)]));
  run.balances.freeze = { borrower: { address: c, tbill: await balance(C.tbill, c), tusd: await balance(C.tusd, c), positions: await positions(c) } };
  save();
}

/** The informative part of a simulation error: the contract error, named when we know it. */
function firstError(raw) {
  const KNOWN = {
    11: 'BalanceDeauthorizedError: the TBILL issuer has not authorized this holder',
    13: 'TrustlineMissingError',
    1206: 'InvalidPoolStatus: the pool is on ice',
  };
  const m = /Error\(Contract, #(\d+)\)/.exec(raw);
  if (m) return `Error(Contract, #${m[1]})${KNOWN[m[1]] ? ` ${KNOWN[m[1]]}` : ''}`;
  const other = /Error\((Auth|Storage|Budget|Value|Object|Crypto|Events|Context), (\w+)\)/.exec(raw);
  return other ? other[0] : String(raw).split('\n')[0].slice(0, 200);
}

// ----- a keeper running as a service on this machine -----

function systemctl(...args) {
  execFileSync('systemctl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}
function stopServiceKeeper() {
  try {
    systemctl('is-active', '--quiet', KEEPER_UNIT);
  } catch {
    return false; // no systemd, or the unit is not running
  }
  try {
    systemctl('stop', KEEPER_UNIT);
  } catch (e) {
    throw new Error(`${KEEPER_UNIT} is running and could not be stopped (${String(e.stderr ?? e).trim()}): run e2e with sudo or stop it first`);
  }
  log('e2e.keeper_service_stopped', { unit: KEEPER_UNIT });
  return true;
}

// ----- report -----

const link = (h) => (h ? `[\`${h.slice(0, 10)}…\`](https://stellar.expert/explorer/testnet/tx/${h})` : '—');

function markdown() {
  const rows = (s) => run.steps.filter((r) => r.scenario === s).map((r) => `| ${r.actor} | ${r.action}${r.result === 'refused' ? `<br>→ refused: \`${r.error}\`` : r.result === 'ok' ? '<br>→ succeeds' : ''} | ${link(r.hash)} | ${r.ledger ?? ''} |`).join('\n');
  const A = run.balances.after;
  const B = run.balances.before;
  const F = run.balances.freeze;
  const liq = run.steps.find((r) => r.action.startsWith('liquidate'));
  const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));
  return `# End-to-end run on testnet

Started ${run.startedAt}, finished ${run.finishedAt ?? '(running)'}. Produced by \`services/scripts/e2e.js\` against the addresses in \`${DEPLOYMENT}\`. Amounts in tokens (7 decimals). Each scenario uses fresh accounts and starts from NAV $1.
${run.error ? `\n**The run stopped with an error:** \`${run.error}\`\n` : ''}
## After: our liquidator (authorized by the TBILL issuer)

NAV written down to $${fmt(NAV_DOWN)}. The keeper opened the auction and liquidated on its own. Keeper: ${run.keeper ?? 'child process of this run'}.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('after')}
${liq ? `
Liquidation ${liq.age} ledgers into the auction: spent **${fmt(liq.spent)} tUSD**, seized **${fmt(liq.seized)} TBILL**, desk paid **${fmt(liq.redeemed)} tUSD**, profit **${fmt(liq.profit)} tUSD**.
` : ''}
${A ? `| Balance after | TBILL | tUSD |
|---|---|---|
| Borrower ${A.borrower.address.slice(0, 6)}… (wallet) | ${fmt(A.borrower.tbill)} | ${fmt(A.borrower.tusd)} |
| Liquidator contract | ${fmt(A.liquidator.tbill)} (before ${fmt(A.liquidator.tbillBefore)}) | ${fmt(A.liquidator.tusd)} (before ${fmt(A.liquidator.tusdBefore)}) |
| Redemption desk | ${fmt(A.desk.tbill)} (before ${fmt(A.desk.tbillBefore)}) | ${fmt(A.desk.tusd)} (before ${fmt(A.desk.tusdBefore)}) |

Liquidator positions left in the pool: \`${json(A.liquidator.positions)}\`
` : ''}
## Before: an outsider without the issuer's authorization

NAV written down to $${fmt(NAV_DOWN)}. The outsider filled ${OUTSIDER_WAIT} ledgers into the auction.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('before')}

${B ? `| Balance after | TBILL in wallet | tUSD | TBILL left in the pool (b-tokens) |
|---|---|---|---|
| Outsider ${B.outsider.address.slice(0, 6)}… | ${fmt(B.outsider.tbill)} | ${fmt(B.outsider.tusd)} | ${fmt(B.outsider.stuckCollateral)} |

The outsider paid the debt and owns the collateral on paper, but cannot take it out of the pool. It can still borrow against it: it holds an economic position in TBILL the issuer never approved.
` : ''}
## Issuer freezes the pool

${run.recorded?.freeze && run.recorded.freeze < run.startedAt ? `Recorded in an earlier run (${run.recorded.freeze}), against the same contracts.\n\n` : ''}The TBILL issuer revokes the pool's authorization. The keeper, holding the pool admin key, puts the pool on ice so nobody can borrow against collateral that cannot be liquidated; repaying still works. When the issuer restores the authorization the keeper reactivates the pool.

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('freeze')}
${F ? `
Borrower after the freeze is lifted: ${fmt(F.borrower.tbill)} TBILL and ${fmt(F.borrower.tusd)} tUSD in the wallet, positions \`${json(F.borrower.positions)}\`.
` : ''}
${run.steps.some((x) => x.scenario === 'reset') ? `
## Reset

| Actor | Action | Transaction | Ledger |
|---|---|---|---|
${rows('reset')}
` : ''}`;
}

function save() {
  const json = JSON.stringify(run, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
  writeFileSync(RUN_FILE, `${json}\n`);
  writeFileSync(`${OUT}.md`, markdown());
}

async function main() {
  TBILL = new Asset('TBILL', d.accounts.tbillIssuer);
  TUSD = new Asset('TUSD', d.accounts.tusdIssuer);
  let restart = false;
  try {
    restart = SERVER_KEEPER || KEEPER_UNIT === 'none' ? false : stopServiceKeeper();
    if (SCENARIOS.includes('after')) await after();
    if (SCENARIOS.includes('before')) await before();
    if (SCENARIOS.includes('freeze')) await freeze();
  } catch (e) {
    log('e2e.failed', { error: String(e?.message ?? e) });
    run.error = String(e?.message ?? e);
    process.exitCode = 1;
  } finally {
    // Leave the pool at a normal NAV for whoever opens the app next, whatever happened.
    try {
      await navToStart('reset');
    } catch (e) {
      log('e2e.nav_reset_failed', { error: String(e?.message ?? e) });
      process.exitCode = 1;
    }
    if (restart) {
      systemctl('start', KEEPER_UNIT);
      log('e2e.keeper_service_started', { unit: KEEPER_UNIT });
    }
    run.finishedAt = new Date().toISOString();
    save();
    log('e2e.done', { report: `${OUT}.md`, ok: !run.error });
  }
}

main();
