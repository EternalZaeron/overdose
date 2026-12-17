// Testnet deployment: our own Blend v2 pool on the official testnet factory, priced by our
// NAV oracle, with the redemption desk and the liquidator of last resort.
//
//   npm run deploy            (from services/)
//
// Every signature is made by the `stellar` CLI with identities from ~/.config/stellar;
// this script never reads or prints a secret. Progress is saved after each step in
// deploy/testnet.json (addresses only), so a failed run resumes where it stopped.
//
// Identities (created and funded by friendbot if missing), overridable by env:
//   ADMIN=deployer          oracle/pool/desk admin, liquidator owner, backstop depositor
//   TBILL_ISSUER=rwaiss     TBILL issuer (AUTH_REQUIRED, REVOCABLE, CLAWBACK)
//   TUSD_ISSUER=tusdiss     test dollar issuer
//   PUBLISHER=navpub        NAV publisher key (must differ from ADMIN)
//   OPERATOR=keeper         liquidation keeper key
import { execFile as execFileCb, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { REPO, log } from '../src/chain.js';
import { lpForThreshold, tokensForLp } from '../src/backstop.js';

const execFile = promisify(execFileCb);
const NET = ['--network', 'testnet'];
const OUT = `${REPO}deploy/testnet.json`;
const cfg = (name) => JSON.parse(readFileSync(`${REPO}deploy/${name}`, 'utf8'));
const blend = cfg('blend-testnet.json');
const pool = cfg('pool.json');
const desk = cfg('desk.json');
const tbillFeed = cfg('tbill-feed.json');
const usdFeed = cfg('usd-feed.json');
const liqCfg = cfg('liquidator.json');

const ids = {
  admin: process.env.ADMIN ?? 'deployer',
  tbillIssuer: process.env.TBILL_ISSUER ?? 'rwaiss',
  tusdIssuer: process.env.TUSD_ISSUER ?? 'tusdiss',
  publisher: process.env.PUBLISHER ?? 'navpub',
  operator: process.env.OPERATOR ?? 'keeper',
};
const INITIAL_NAV = BigInt(process.env.INITIAL_NAV ?? 10_000_000n); // $1.00

const state = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
state.network = 'testnet';
state.identities = ids;
state.accounts ??= {};
state.contracts ??= {};
state.blend = blend;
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

function invoke(id, source, fn, kv = {}) {
  return parse(cli(['contract', 'invoke', '--id', id, '--source', source, ...NET, '--', fn, ...flags(kv)]));
}
const read = (id, fn, kv = {}) => invoke(id, ids.admin, fn, kv);
async function invokeAsync(id, source, fn, kv = {}) {
  return parse(await cliAsync(['contract', 'invoke', '--id', id, '--source', source, ...NET, '--', fn, ...flags(kv)]));
}

function deploy(wasm, ctor) {
  const out = cli(['contract', 'deploy', '--wasm', `${REPO}target/wasm32v1-none/release/${wasm}`, '--source', ids.admin, ...NET, '--', ...flags(ctor)]);
  return out.split('\n').pop().trim();
}

function address(name) {
  try {
    return cli(['keys', 'address', name]);
  } catch {
    cli(['keys', 'generate', name, ...NET, '--fund']);
    return cli(['keys', 'address', name]);
  }
}

async function step(name, fn) {
  if (state.done?.includes(name)) return;
  log('deploy.step', { step: name });
  await fn();
  (state.done ??= []).push(name);
  save();
}

// ----- checks before touching the network -----

function checkLimits() {
  const tbill = pool.reserves.find((r) => r.asset === 'TBILL');
  if (tbill.l_factor !== 0) throw new Error('TBILL must not be borrowable (l_factor 0)');
  const maxPayout =
    (((BigInt(tbill.supply_cap) * BigInt(tbillFeed.max_price)) / 10_000_000n) * (10_000n - BigInt(desk.fee_bps))) /
    10_000n;
  if (maxPayout > BigInt(desk.window_cap)) {
    throw new Error(`TBILL supply cap can pay out ${maxPayout} > desk window cap ${desk.window_cap}`);
  }
  log('deploy.limits_ok', { maxPayout, windowCap: desk.window_cap });
}

// ----- steps -----

async function main() {
  checkLimits();

  await step('identities', () => {
    for (const [role, name] of Object.entries(ids)) state.accounts[role] = address(name);
    if (state.accounts.admin === state.accounts.publisher) throw new Error('ADMIN and PUBLISHER must differ');
  });
  const A = state.accounts;

  await step('assets', () => {
    try {
      cli(['tx', 'new', 'set-options', '--source', ids.tbillIssuer, ...NET, '--set-required', '--set-revocable', '--set-clawback-enabled']);
    } catch (e) {
      log('deploy.note', { setOptions: String(e.stderr ?? e).split('\n')[0] });
    }
    const sac = (asset) => {
      try {
        return cli(['contract', 'asset', 'deploy', '--asset', asset, '--source', ids.admin, ...NET]).split('\n').pop();
      } catch {
        return cli(['contract', 'id', 'asset', '--asset', asset, ...NET]);
      }
    };
    state.contracts.tbill = sac(`TBILL:${A.tbillIssuer}`);
    state.contracts.tusd = sac(`TUSD:${A.tusdIssuer}`);
  });
  const C = state.contracts;

  await step('build', () => {
    execFileSync('stellar', ['contract', 'build'], { cwd: REPO, stdio: 'inherit' });
  });

  await step('oracle', () => {
    C.oracle = deploy('nav_oracle.wasm', {
      admin: A.admin,
      publisher: A.publisher,
      base: { Stellar: C.tusd },
      decimals: 7,
      resolution: 300,
    });
    save();
    invoke(C.oracle, ids.admin, 'set_feed', { asset: C.tbill, cfg: tbillFeed });
    invoke(C.oracle, ids.admin, 'set_feed', { asset: C.tusd, cfg: usdFeed });
    invoke(C.oracle, ids.admin, 'admin_set_nav', { asset: C.tbill, nav: INITIAL_NAV.toString() });
  });

  await step('pool', () => {
    C.pool = invoke(blend.poolFactoryV2, ids.admin, 'deploy', {
      admin: A.admin,
      name: pool.name,
      salt: randomBytes(32).toString('hex'),
      oracle: C.oracle,
      backstop_take_rate: pool.backstop_take_rate,
      max_positions: pool.max_positions,
      min_collateral: pool.min_collateral,
    });
    save();
    // The factory must have deployed the audited pool code we test against.
    const file = join(tmpdir(), `pool-${C.pool}.wasm`);
    cli(['contract', 'fetch', '--id', C.pool, ...NET, '-o', file]);
    const got = createHash('sha256').update(readFileSync(file)).digest('hex');
    const want = readFileSync(`${REPO}contracts/liquidator/testdata/blend/SHA256SUMS`, 'utf8')
      .split('\n')
      .find((l) => l.endsWith(' pool.wasm'))
      .split(' ')[0];
    if (got !== want) throw new Error(`pool wasm ${got} is not the tested ${want}`);
    state.poolWasmSha256 = got;
  });

  await step('reserves', () => {
    for (const r of pool.reserves) {
      const asset = r.asset === 'TBILL' ? C.tbill : C.tusd;
      const { asset: _, ...metadata } = r;
      invoke(C.pool, ids.admin, 'queue_set_reserve', { asset, metadata });
      invoke(C.pool, ids.admin, 'set_reserve', { asset });
    }
  });

  await step('desk_and_liquidator', () => {
    C.desk = deploy('redemption_desk.wasm', {
      admin: A.admin,
      fund: C.tbill,
      usd: C.tusd,
      oracle: C.oracle,
      config: desk,
    });
    save();
    C.liquidator = deploy('liquidator.wasm', {
      owner: A.admin,
      operator: A.operator,
      pool: C.pool,
      fund: C.tbill,
      usd: C.tusd,
      desk: C.desk,
      min_profit_bps: liqCfg.min_profit_bps,
    });
  });

  await step('issuer_authorizations', () => {
    for (const holder of [C.pool, C.desk, C.liquidator]) {
      invoke(C.tbill, ids.tbillIssuer, 'set_authorized', { id: holder, authorize: true });
    }
  });

  await step('liquidity', () => {
    // Desk: one full window of payouts. Liquidator: enough to repay the largest debt.
    const amount = BigInt(desk.window_cap).toString();
    invoke(C.tusd, ids.tusdIssuer, 'mint', { to: C.desk, amount });
    invoke(C.tusd, ids.tusdIssuer, 'mint', { to: C.liquidator, amount });
  });

  await step('backstop', backstop);

  await step('activate', () => {
    invoke(C.pool, ids.admin, 'set_status', { pool_status: 0 });
    const status = read(C.pool, 'get_config').status;
    if (status !== 0) throw new Error(`pool status ${status}, expected 0 (active)`);
  });

  state.deployedAt = new Date().toISOString();
  save();
  log('deploy.done', { out: 'deploy/testnet.json', ...C });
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
        log('deploy.faucet_retry', { account: n, error: String(e.stderr ?? e.message ?? e).split('\n')[0].slice(0, 200) });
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
      if (n > 120) throw new Error('faucet: too many claims, stopping');
    }
    invoke(comet, ids.admin, 'join_pool', {
      pool_amount_out: lpToMint.toString(),
      max_amounts_in: [haveB.toString(), haveU.toString()],
      user: A.admin,
    });
  }
  invoke(blend.backstopV2, ids.admin, 'deposit', { from: A.admin, pool_address: C.pool, amount: need.toString() });
}

/** One faucet account: create, claim, forward BLND and USDC to the admin. */
async function faucetClaim(name) {
  const A = state.accounts;
  let who;
  try {
    who = cli(['keys', 'address', name]);
  } catch {
    await cliAsync(['keys', 'generate', name, ...NET, '--fund']);
    who = cli(['keys', 'address', name]);
  }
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
  log('deploy.failed', { error: String(e.stderr ?? e.message ?? e).slice(0, 2000) });
  process.exit(1);
});
