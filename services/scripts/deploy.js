// Testnet deployment: our own Blend v2 pool on the official testnet factory, priced by our
// NAV oracle, with the redemption desk and the liquidator of last resort.
//
//   npm run deploy            (from services/)
//
// The script reconciles the network with the repo instead of replaying a list of steps:
// every run checks what is actually on chain (does the contract exist, is it the code we
// just built, is it wired to the right pool/desk/oracle, are the issuer flags set) and
// fixes only what differs. So the same command
// - deploys from scratch on a fresh or reset testnet (addresses in deploy/testnet.json
//   that no longer exist are simply replaced),
// - upgrades the desk or liquidator after a code change (the old one is retired: its funds
//   go back to the owner and the issuer revokes its authorization),
// - and is a no-op when everything already matches.
//
// Every signature is made by the `stellar` CLI with identities from ~/.config/stellar;
// this script never reads or prints a secret. deploy/testnet.json holds addresses only.
//
// Identities (created if missing, funded by friendbot if the account is missing), env-overridable:
//   ADMIN=deployer          oracle/desk admin, liquidator owner, backstop depositor
//   GUARDIAN=poolguard      pool admin after deploy (the keeper uses it to put the pool on
//                           ice when the issuer freezes it)
//   TBILL_ISSUER=rwaiss     TBILL issuer (AUTH_REQUIRED, REVOCABLE, CLAWBACK)
//   TUSD_ISSUER=tusdiss     test dollar issuer
//   PUBLISHER=navpub        NAV publisher key (must differ from ADMIN)
//   OPERATOR=keeper         liquidation keeper key
//   LENDER=lender           supplies the pool's tUSD liquidity
import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { REPO, log } from '../src/chain.js';
import { lpForThreshold, tokensForLp } from '../src/backstop.js';

const execFile = promisify(execFileCb);
const NET = ['--network', 'testnet'];
const HORIZON = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
// DEPLOYMENT=deploy/proof-testnet.json (with its own identities and POOL_NAME) deploys a second,
// independent copy: the proof pool that services/scripts/proof.js liquidates every hour.
const OUT = `${REPO}${process.env.DEPLOYMENT ?? 'deploy/testnet.json'}`;
const WASM = `${REPO}target/wasm32v1-none/release`;
const cfg = (name) => JSON.parse(readFileSync(`${REPO}deploy/${name}`, 'utf8'));
const blend = cfg('blend-testnet.json');
const pool = cfg('pool.json');
const desk = cfg('desk.json');
const tbillFeed = cfg('tbill-feed.json');
const usdFeed = cfg('usd-feed.json');
const liqCfg = cfg('liquidator.json');

const ids = {
  admin: process.env.ADMIN ?? 'deployer',
  guardian: process.env.GUARDIAN ?? 'poolguard',
  tbillIssuer: process.env.TBILL_ISSUER ?? 'rwaiss',
  tusdIssuer: process.env.TUSD_ISSUER ?? 'tusdiss',
  publisher: process.env.PUBLISHER ?? 'navpub',
  operator: process.env.OPERATOR ?? 'keeper',
  lender: process.env.LENDER ?? 'lender',
};
const INITIAL_NAV = BigInt(process.env.INITIAL_NAV ?? 10_000_000n); // $1.00
const LENDER_SUPPLY = BigInt(process.env.LENDER_SUPPLY ?? 1_000_000n * 10_000_000n); // 1M tUSD
// The desk pays holders up to window_cap and the liquidator up to liquidator_cap per window.
const DESK_FUNDING = BigInt(desk.window_cap) + BigInt(desk.liquidator_cap);
// The liquidator repays debt before the desk pays it back: hold one full quota.
const LIQUIDATOR_FUNDING = BigInt(desk.liquidator_cap);

const state = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
state.network = 'testnet';
state.identities = ids;
state.accounts ??= {};
state.contracts ??= {};
state.wiring ??= {};
state.retired ??= [];
state.blend = blend;
delete state.done; // older step-list format
const save = () => writeFileSync(OUT, `${JSON.stringify(state, null, 2)}\n`);

// ----- stellar CLI -----

function cli(args) {
  return execFileSync('stellar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function cliAsync(args) {
  return (await execFile('stellar', args, { encoding: 'utf8' })).stdout.trim();
}
const parse = (out) => {
  const lastLine = out.split('\n').pop();
  try {
    return JSON.parse(lastLine);
  } catch {
    return lastLine;
  }
};
const flags = (kv) =>
  Object.entries(kv).flatMap(([k, v]) => [`--${k}`, typeof v === 'string' ? v : JSON.stringify(v)]);
const errText = (e) => String(e?.stderr ?? e?.message ?? e).split('\n').find((l) => l.trim()) ?? String(e);

function invoke(id, source, fn, kv = {}) {
  return parse(cli(['contract', 'invoke', '--id', id, '--source', source, ...NET, '--', fn, ...flags(kv)]));
}
const read = (id, fn, kv = {}) => invoke(id, ids.admin, fn, kv);
/** A read that may fail (missing contract, missing entry): null instead of throwing. */
function tryRead(id, fn, kv = {}) {
  if (!id) return null;
  try {
    return read(id, fn, kv);
  } catch {
    return null;
  }
}
async function invokeAsync(id, source, fn, kv = {}) {
  return parse(await cliAsync(['contract', 'invoke', '--id', id, '--source', source, ...NET, '--', fn, ...flags(kv)]));
}

function deploy(wasm, ctor) {
  const out = cli(['contract', 'deploy', '--wasm', `${WASM}/${wasm}`, '--source', ids.admin, ...NET, '--', ...flags(ctor)]);
  return out.split('\n').pop().trim();
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const localHash = (wasm) => sha256(readFileSync(`${WASM}/${wasm}`));
/** sha256 of the code a contract runs, or null if it does not exist (or is not a wasm contract). */
function chainHash(id) {
  if (!id) return null;
  const file = join(tmpdir(), `fetch-${id}.wasm`);
  try {
    cli(['contract', 'fetch', '--id', id, ...NET, '-o', file]);
    return sha256(readFileSync(file));
  } catch {
    return null;
  } finally {
    rmSync(file, { force: true });
  }
}

async function horizonAccount(g) {
  const res = await fetch(`${HORIZON}/accounts/${g}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`horizon ${res.status} for ${g}`);
  return res.json();
}

const did = (what, fields = {}) => log('deploy.change', { what, ...fields });

// ----- checks before touching the network -----

function checkLimits() {
  const tbill = pool.reserves.find((r) => r.asset === 'TBILL');
  if (tbill.l_factor !== 0) throw new Error('TBILL must not be borrowable (l_factor 0)');
  const maxPayout =
    (((BigInt(tbill.supply_cap) * BigInt(tbillFeed.max_price)) / 10_000_000n) * (10_000n - BigInt(desk.fee_bps))) /
    10_000n;
  if (maxPayout > BigInt(desk.liquidator_cap)) {
    throw new Error(`TBILL supply cap can pay out ${maxPayout} > desk liquidator quota ${desk.liquidator_cap}`);
  }
  log('deploy.limits_ok', { maxPayout, liquidatorQuota: desk.liquidator_cap });
}

// ----- reconcile -----

async function identities() {
  for (const [role, name] of Object.entries(ids)) {
    let g;
    try {
      g = cli(['keys', 'address', name]);
    } catch {
      cli(['keys', 'generate', name, ...NET]);
      g = cli(['keys', 'address', name]);
      did('identity', { role, name });
    }
    state.accounts[role] = g;
    if (!(await horizonAccount(g))) {
      // New key, or the testnet was reset under an existing one.
      cli(['keys', 'fund', name, ...NET]);
      did('funded', { role, account: g });
    }
  }
  if (state.accounts.admin === state.accounts.publisher) throw new Error('ADMIN and PUBLISHER must differ');
  save();
}

async function assets() {
  const A = state.accounts;
  const want = { auth_required: true, auth_revocable: true, auth_clawback_enabled: true };
  const flagsOk = async () => {
    const f = (await horizonAccount(A.tbillIssuer)).flags;
    return Object.entries(want).every(([k, v]) => f[k] === v);
  };
  if (!(await flagsOk())) {
    // Must succeed: the whole product rests on the issuer being able to approve, freeze
    // and claw back. (Flags apply only to trustlines created after they are set.)
    cli(['tx', 'new', 'set-options', '--source', ids.tbillIssuer, ...NET, '--set-required', '--set-revocable', '--set-clawback-enabled']);
    if (!(await flagsOk())) throw new Error('TBILL issuer flags still not set after set-options');
    did('tbill_issuer_flags');
  }
  const sac = (asset) => {
    const id = cli(['contract', 'id', 'asset', '--asset', asset, ...NET]);
    if (tryRead(id, 'decimals') === null) {
      cli(['contract', 'asset', 'deploy', '--asset', asset, '--source', ids.admin, ...NET]);
      did('sac', { asset });
    }
    return id;
  };
  state.contracts.tbill = sac(`TBILL:${A.tbillIssuer}`);
  state.contracts.tusd = sac(`TUSD:${A.tusdIssuer}`);
  save();
}

function oracle() {
  const A = state.accounts;
  const C = state.contracts;
  if (chainHash(C.oracle) !== localHash('nav_oracle.wasm') || tryRead(C.oracle, 'admin') !== A.admin) {
    C.oracle = deploy('nav_oracle.wasm', {
      admin: A.admin,
      publisher: A.publisher,
      base: { Stellar: C.tusd },
      decimals: 7,
      resolution: 300,
    });
    did('oracle', { id: C.oracle });
    save();
  }
  if (read(C.oracle, 'publisher') !== A.publisher) {
    invoke(C.oracle, ids.admin, 'set_publisher', { publisher: A.publisher });
    did('oracle_publisher');
  }
  const same = (a, b) => a && Object.keys(b).every((k) => String(a[k]) === String(b[k]));
  for (const [asset, feed] of [
    [C.tbill, tbillFeed],
    [C.tusd, usdFeed],
  ]) {
    if (!same(tryRead(C.oracle, 'feed', { asset }), feed)) {
      invoke(C.oracle, ids.admin, 'set_feed', { asset, cfg: feed });
      did('feed', { asset });
    }
  }
  const nav = tryRead(C.oracle, 'last_nav', { asset: C.tbill });
  const inBand =
    nav && BigInt(nav.price) >= BigInt(tbillFeed.min_price) && BigInt(nav.price) <= BigInt(tbillFeed.max_price);
  if (!inBand) {
    invoke(C.oracle, ids.admin, 'admin_set_nav', { asset: C.tbill, nav: INITIAL_NAV.toString() });
    did('nav_baseline', { nav: INITIAL_NAV });
  }
}

function poolAdminIdentity() {
  const admin = read(state.contracts.pool, 'get_admin');
  const role = Object.keys(state.accounts).find((r) => state.accounts[r] === admin);
  if (!role) throw new Error(`pool admin ${admin} is none of our identities`);
  return ids[role];
}

function blendPool() {
  const A = state.accounts;
  const C = state.contracts;
  const config = tryRead(C.pool, 'get_config');
  if (!config || config.oracle !== C.oracle) {
    // The pool's oracle is fixed at deploy: a new oracle means a new pool.
    C.pool = invoke(blend.poolFactoryV2, ids.admin, 'deploy', {
      admin: A.admin,
      name: process.env.POOL_NAME ?? pool.name,
      salt: randomBytes(32).toString('hex'),
      oracle: C.oracle,
      backstop_take_rate: pool.backstop_take_rate,
      max_positions: pool.max_positions,
      min_collateral: pool.min_collateral,
    });
    did('pool', { id: C.pool });
    save();
  }
  // The factory must have deployed the audited pool code we test against.
  const want = readFileSync(`${REPO}contracts/liquidator/testdata/blend/SHA256SUMS`, 'utf8')
    .split('\n')
    .find((l) => l.endsWith(' pool.wasm'))
    .split(' ')[0];
  const got = chainHash(C.pool);
  if (got !== want) throw new Error(`pool wasm ${got} is not the tested ${want}`);
  state.poolWasmSha256 = got;

  const signer = poolAdminIdentity();
  const pc = read(C.pool, 'get_config');
  if (
    String(pc.bstop_rate) !== String(pool.backstop_take_rate) ||
    String(pc.max_positions) !== String(pool.max_positions) ||
    String(pc.min_collateral) !== String(pool.min_collateral)
  ) {
    invoke(C.pool, signer, 'update_pool', {
      backstop_take_rate: pool.backstop_take_rate,
      max_positions: pool.max_positions,
      min_collateral: pool.min_collateral,
    });
    did('pool_config', { min_collateral: pool.min_collateral });
  }
  for (const r of pool.reserves) {
    const asset = r.asset === 'TBILL' ? C.tbill : C.tusd;
    if (tryRead(C.pool, 'get_reserve', { asset }) === null) {
      const { asset: _, ...metadata } = r;
      invoke(C.pool, signer, 'queue_set_reserve', { asset, metadata });
      invoke(C.pool, signer, 'set_reserve', { asset });
      did('reserve', { asset: r.asset });
    }
  }
  save();
}

/**
 * Take an old desk or liquidator out of service: its tokens go back to their issuers (a
 * payment to the issuer burns it; the admin holds no trustlines) and the TBILL issuer
 * revokes its approval. Queued in deploy/testnet.json first, so an interrupted run
 * finishes the job next time.
 */
function retire(kind, id) {
  (state.retiring ??= []).push({ kind, id });
  save();
  finishRetiring();
}

function finishRetiring() {
  const A = state.accounts;
  const C = state.contracts;
  for (const { kind, id } of [...(state.retiring ?? [])]) {
    if (kind === 'desk') {
      for (const [token, to] of [
        [C.tusd, A.tusdIssuer],
        [C.tbill, A.tbillIssuer],
      ]) {
        const bal = BigInt(tryRead(token, 'balance', { id }) ?? 0);
        if (bal > 0n) invoke(id, ids.admin, 'withdraw', { token, to, amount: bal.toString() });
      }
    }
    // The liquidator can only pay its owner; it holds no TBILL between liquidations and
    // its dollars stay with the owner contract-side until the owner withdraws them.
    if (tryRead(C.tbill, 'authorized', { id })) {
      invoke(C.tbill, ids.tbillIssuer, 'set_authorized', { id, authorize: false });
    }
    if (kind === 'liquidator' && read(id, 'operator') !== A.admin) {
      // Nobody may trigger it any more.
      invoke(id, ids.admin, 'set_operator', { operator: A.admin });
    }
    state.retiring = state.retiring.filter((r) => r.id !== id);
    state.retired.push({ kind, id, at: new Date().toISOString() });
    save();
    did('retired', { kind, id });
  }
}

function deskAndLiquidator() {
  const A = state.accounts;
  const C = state.contracts;
  const deskOk =
    chainHash(C.desk) === localHash('redemption_desk.wasm') &&
    tryRead(C.desk, 'oracle') === C.oracle &&
    tryRead(C.desk, 'fund') === C.tbill &&
    tryRead(C.desk, 'usd') === C.tusd;
  if (!deskOk) {
    const old = C.desk;
    C.desk = deploy('redemption_desk.wasm', { admin: A.admin, fund: C.tbill, usd: C.tusd, oracle: C.oracle, config: desk });
    did('desk', { id: C.desk });
    save();
    if (old && chainHash(old)) retire('desk', old);
  }
  const want = { pool: C.pool, desk: C.desk };
  const w = state.wiring.liquidator ?? {};
  const liqOk =
    chainHash(C.liquidator) === localHash('liquidator.wasm') && w.pool === want.pool && w.desk === want.desk;
  if (!liqOk) {
    const old = C.liquidator;
    C.liquidator = deploy('liquidator.wasm', {
      owner: A.admin,
      operator: A.operator,
      pool: C.pool,
      fund: C.tbill,
      usd: C.tusd,
      desk: C.desk,
      min_profit_bps: liqCfg.min_profit_bps,
    });
    state.wiring.liquidator = want;
    did('liquidator', { id: C.liquidator });
    save();
    if (old && chainHash(old)) retire('liquidator', old);
  }
  if (read(C.liquidator, 'operator') !== A.operator) {
    invoke(C.liquidator, ids.admin, 'set_operator', { operator: A.operator });
    did('liquidator_operator');
  }
  const cur = read(C.desk, 'config');
  if (Object.keys(desk).some((k) => String(cur[k]) !== String(desk[k]))) {
    invoke(C.desk, ids.admin, 'set_config', { config: desk });
    did('desk_config');
  }
  if (tryRead(C.desk, 'liquidator') !== C.liquidator) {
    invoke(C.desk, ids.admin, 'set_liquidator', { liquidator: C.liquidator });
    did('desk_liquidator');
  }
  save();
}

function authorizations() {
  const C = state.contracts;
  for (const holder of [C.pool, C.desk, C.liquidator]) {
    if (!tryRead(C.tbill, 'authorized', { id: holder })) {
      invoke(C.tbill, ids.tbillIssuer, 'set_authorized', { id: holder, authorize: true });
      did('authorized', { holder });
    }
  }
}

function topUp(to, target) {
  const C = state.contracts;
  const bal = BigInt(tryRead(C.tusd, 'balance', { id: to }) ?? 0);
  if (bal < target) {
    invoke(C.tusd, ids.tusdIssuer, 'mint', { to, amount: (target - bal).toString() });
    did('mint', { to, amount: target - bal });
  }
}

function liquidity() {
  const A = state.accounts;
  const C = state.contracts;
  topUp(C.desk, DESK_FUNDING);
  topUp(C.liquidator, LIQUIDATOR_FUNDING);
  // A separate lender supplies the pool's tUSD (b-tokens: the deposit plus interest).
  const tusdIndex = pool.reserves.findIndex((r) => r.asset === 'TUSD');
  const supplied = BigInt(read(C.pool, 'get_positions', { address: A.lender }).supply?.[tusdIndex] ?? 0);
  if (supplied < (LENDER_SUPPLY * 9n) / 10n) {
    try {
      cli(['tx', 'new', 'change-trust', '--source', ids.lender, ...NET, '--line', `TUSD:${A.tusdIssuer}`]);
    } catch (e) {
      log('deploy.note', { trustline: errText(e) });
    }
    topUp(A.lender, LENDER_SUPPLY);
    invoke(C.pool, ids.lender, 'submit', {
      from: A.lender,
      spender: A.lender,
      to: A.lender,
      requests: [{ request_type: 0, address: C.tusd, amount: LENDER_SUPPLY.toString() }],
    });
    did('lender_supply', { amount: LENDER_SUPPLY });
  }
}

function activate() {
  const C = state.contracts;
  const status = read(C.pool, 'get_config').status;
  if (status !== 0 && status !== 1) {
    invoke(C.pool, poolAdminIdentity(), 'set_status', { pool_status: 0 });
    const now = read(C.pool, 'get_config').status;
    if (now !== 0) throw new Error(`pool status ${now}, expected 0 (active)`);
    did('activate');
  }
}

function guardian() {
  const A = state.accounts;
  const C = state.contracts;
  if (read(C.pool, 'get_admin') === A.guardian) return;
  invoke(C.pool, poolAdminIdentity(), 'propose_admin', { new_admin: A.guardian });
  invoke(C.pool, ids.guardian, 'accept_admin');
  if (read(C.pool, 'get_admin') !== A.guardian) throw new Error('pool admin transfer to the guardian failed');
  did('pool_admin', { to: A.guardian });
}

async function main() {
  checkLimits();
  execFileSync('stellar', ['contract', 'build'], { cwd: REPO, stdio: 'inherit' });
  await identities();
  await assets();
  oracle();
  blendPool();
  finishRetiring();
  deskAndLiquidator();
  authorizations();
  // Blend takes no supply until the pool is active, and it activates on the backstop deposit.
  await backstop();
  activate();
  liquidity();
  guardian();
  state.deployedAt ??= new Date().toISOString();
  state.reconciledAt = new Date().toISOString();
  save();
  log('deploy.done', { out: OUT.slice(REPO.length), ...state.contracts });
}

// ----- backstop: claim BLND+USDC from Blend's testnet faucet, join comet, deposit -----

async function backstop() {
  const A = state.accounts;
  const C = state.contracts;
  const comet = blend.comet;
  const big = (v) => BigInt(v);
  const totalSupply = big(read(comet, 'get_total_supply'));
  const blndBal = big(read(comet, 'get_balance', { token: blend.BLND }));
  const usdcBal = big(read(comet, 'get_balance', { token: blend.USDC }));
  const deposited = big(read(blend.backstopV2, 'pool_data', { pool: C.pool }).tokens);
  const need = lpForThreshold({ totalSupply, blnd: blndBal, usdc: usdcBal }) - deposited;
  log('deploy.backstop_need', { lp: need, alreadyDeposited: deposited });
  if (need <= 0n) return;

  const lpHeld = big(read(comet, 'balance', { id: A.admin }));
  const lpToMint = need > lpHeld ? need - lpHeld : 0n;
  if (lpToMint > 0n) {
    const want = tokensForLp({ lp: lpToMint, totalSupply, blnd: blndBal, usdc: usdcBal });
    for (const code of ['BLND', 'USDC']) {
      try {
        cli(['tx', 'new', 'change-trust', '--source', ids.admin, ...NET, '--line', `${code}:${blend.faucetIssuer}`]);
      } catch {
        // trustline already there
      }
    }
    const balance = (token, who) => big(read(token, 'balance', { id: who }));
    let haveB = balance(blend.BLND, A.admin);
    let haveU = balance(blend.USDC, A.admin);
    // One claim at a time: the faucet's transactions all come from Blend's own issuer
    // account, so parallel claims collide on its sequence number.
    let n = Number(state.faucetNext ?? 1);
    let failures = 0;
    while (haveB < want.blnd || haveU < want.usdc) {
      try {
        await faucetClaim(`blend-faucet-${n}`);
        n += 1;
        failures = 0;
      } catch (e) {
        failures += 1;
        log('deploy.faucet_retry', { account: n, error: errText(e).slice(0, 200) });
        if (failures >= 3) {
          n += 1; // give up on this account
          failures = 0;
        }
      }
      state.faucetNext = n;
      save();
      haveB = balance(blend.BLND, A.admin);
      haveU = balance(blend.USDC, A.admin);
      log('deploy.faucet', { next: n, blnd: haveB, needBlnd: want.blnd, usdc: haveU, needUsdc: want.usdc });
      if (n > 200) throw new Error('faucet: too many claims, stopping');
    }
    invoke(comet, ids.admin, 'join_pool', {
      pool_amount_out: lpToMint.toString(),
      max_amounts_in: [haveB.toString(), haveU.toString()],
      user: A.admin,
    });
  }
  invoke(blend.backstopV2, ids.admin, 'deposit', { from: A.admin, pool_address: C.pool, amount: need.toString() });
  did('backstop_deposit', { lp: need });
}

/** One faucet account: create, claim, forward BLND and USDC to the admin. */
async function faucetClaim(name) {
  const A = state.accounts;
  let who;
  try {
    who = cli(['keys', 'address', name]);
  } catch {
    await cliAsync(['keys', 'generate', name, ...NET]);
    who = cli(['keys', 'address', name]);
  }
  if (!(await horizonAccount(who))) await cliAsync(['keys', 'fund', name, ...NET]);
  const res = await fetch(`${blend.faucet}?userId=${who}`);
  if (!res.ok) throw new Error(`faucet HTTP ${res.status}`);
  const xdrTx = (await res.text()).trim();
  const signed = await cliAsync(['tx', 'sign', '--sign-with-key', name, ...NET, xdrTx]);
  await cliAsync(['tx', 'send', ...NET, signed]);
  for (const [code, token] of [
    ['BLND', blend.BLND],
    ['USDC', blend.USDC],
  ]) {
    const amount = String(await invokeAsync(token, name, 'balance', { id: who }));
    if (BigInt(amount) > 0n) {
      await cliAsync(['tx', 'new', 'payment', '--source', name, ...NET, '--destination', A.admin, '--asset', `${code}:${blend.faucetIssuer}`, '--amount', amount]);
    }
  }
}

main().catch((e) => {
  log('deploy.failed', { error: String(e?.stderr ?? e?.message ?? e).slice(0, 2000) });
  process.exit(1);
});
