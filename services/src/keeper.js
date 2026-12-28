// Liquidation keeper.
//
// Every ledger:
// 1. Reads new pool events (`borrow`, `new_auction`) and remembers the borrowers in
//    services/.state/keeper.json. The scan pages through the RPC's 10k-ledger windows
//    until it reaches the latest ledger, so a cold start or a long outage misses nobody.
// 2. For each open auction, simulates `liquidator.liquidate`. The contract reverts unless
//    the desk pays spend + profit, so a successful simulation IS the profitability check;
//    only then is the transaction sent. An auction no one can clear for 500 ledgers is
//    deleted (`del_auction`) so a fresh one can be opened.
// 3. Every HEALTH_EVERY ledgers, for each borrower without an auction, asks Blend for the
//    smallest liquidation percent it accepts (binary search over simulations) and opens
//    that auction. Blend decides whether the position is liquidatable: no health maths here.
// 4. Every HEALTH_EVERY ledgers, checks that the issuer still authorizes the pool. If the
//    issuer froze the pool, Blend would keep lending while liquidations fail, so the keeper
//    puts the pool on ice (`set_status(2)`: no new borrowing; repay and fills still work)
//    and takes it back off when the issuer unfreezes. This needs the pool admin key
//    (GUARDIAN_IDENTITY); without it the keeper only alerts.
//
// One borrower's failure never stops the pass over the others.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scValToNative } from '@stellar/stellar-sdk';
import { throttled } from './alert.js';
import { Chain, REPO, arg, keypair, loadDeployment, log, sleep, sym } from './chain.js';
import { beat } from './health.js';

/** Liquidator contract error codes (contracts/liquidator). */
export const LIQ_ERRORS = {
  1: 'BadConfig',
  2: 'BadArgs',
  3: 'NoAuction',
  4: 'UnsupportedAuction',
  5: 'NotProfitable',
  6: 'FillFailed',
  7: 'RedeemFailed',
};

/** Blend v2 pool error codes the keeper reacts to (pool/src/errors.rs). */
export const POOL_ERRORS = {
  InvalidLiquidation: 1211, // e.g. the position is healthy
  AuctionInProgress: 1212,
  InvalidLiqTooLarge: 1213,
  InvalidLiqTooSmall: 1214,
};

/** Blend auction timing, in ledgers since the auction's `block`. */
export const LOT_FULL_AT = 200; // lot grows 0 -> 100% until here
export const BID_GONE_AT = 400; // bid shrinks 100% -> 0 until here
export const STALE_AT = 500; // anyone may delete the auction from here

/**
 * What to do after a failed liquidation simulation, given the auction's age.
 * 'wait': expected now, retry next ledger. 'forget': the auction is gone. 'alert': a human
 * should look (the keeper keeps retrying anyway).
 */
export function onLiquidateError(code, age) {
  switch (LIQ_ERRORS[code]) {
    case 'NotProfitable':
      // The lot is worth less than the debt early on; by 300 ledgers a healthy setup pays.
      return age > LOT_FULL_AT + 100 ? 'alert' : 'wait';
    case 'FillFailed':
      // Blend refuses a fill in the auction's first ledger; later it means a freeze,
      // a clawback, or a budget too small for the debt.
      return age <= 1 ? 'wait' : 'alert';
    case 'NoAuction':
      return 'forget';
    default:
      return 'alert'; // RedeemFailed (stale NAV, desk quota, freeze), UnsupportedAuction, ...
  }
}

/** Result of one `new_auction` simulation, for the percent search. */
export function classifyAuctionSim(sim) {
  if (sim.ok) return 'ok';
  if (sim.code === POOL_ERRORS.InvalidLiqTooSmall) return 'small';
  if (sim.code === POOL_ERRORS.InvalidLiqTooLarge) return 'large';
  return 'no'; // healthy, auction already open, ...
}

/**
 * Smallest liquidation percent Blend accepts, or null.
 *
 * Blend accepts a partial liquidation p only if the health factor afterwards lands in
 * [1.03, 1.15]; that health factor grows with p, so the accepted percents are one
 * interval: binary search for its lower end (the kindest liquidation for the borrower).
 * Deep under water no partial percent restores 1.03, and only a full (100%) liquidation
 * is accepted. `tryPct(p)` returns 'ok' | 'small' | 'large' | 'no'.
 */
export async function findAuctionPercent(tryPct) {
  const seen = new Map();
  const at = async (p) => {
    if (!seen.has(p)) seen.set(p, await tryPct(p));
    return seen.get(p);
  };
  let lo = 1;
  let hi = 99;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = await at(mid);
    if (r === 'no') return null;
    if (r === 'small') lo = mid + 1;
    else {
      if (r === 'ok') found = mid;
      hi = mid - 1;
    }
  }
  if (found !== null) return found;
  return (await at(100)) === 'ok' ? 100 : null;
}

/** The filler of a Blend `fill_auction` event (data: [filler, percent, auction]), or null. */
export function fillerOf(ev) {
  try {
    const data = scValToNative(ev.value);
    return Array.isArray(data) && typeof data[0] === 'string' ? data[0] : null;
  } catch {
    return null;
  }
}

/** Ledger a getEvents paging cursor points at ("<toid>-<index>", toid = ledger << 32 | ...). */
export function cursorLedger(cursor) {
  return Number(BigInt(String(cursor).split('-')[0]) >> 32n);
}

/**
 * Collect borrower addresses from pool events, from `state.cursor` up to `latest`.
 *
 * The RPC scans at most ~10k ledgers per request and then returns fewer events than the
 * limit, with a cursor at the end of the window it scanned: keep paging until the cursor
 * reaches the latest ledger. Re-reading a ledger is harmless (a set of addresses), so the
 * saved cursor errs on the early side.
 */
export async function scanEvents(server, pool, state, latest, { lookback = 100_000, limit = 200 } = {}) {
  if (state.cursor > latest) {
    // The network was reset (testnet): ledger numbers start over.
    log('keeper.cursor_reset', { cursor: state.cursor, latest });
    state.cursor = 0;
    state.borrowers = [];
  }
  const start = Math.max(state.cursor + 1, latest - lookback, 1);
  if (start > latest) return;
  const users = new Set(state.borrowers);
  const filters = [
    {
      type: 'contract',
      contractIds: [pool],
      topics: [
        [sym('borrow'), '*', '*'],
        [sym('new_auction'), '*', '*'],
        // A filler that does not repay in the same transaction takes over the liquidated
        // debt with the lot as its collateral: it becomes a borrower without a `borrow`.
        // It is in the event data (filler, percent, auction), not in a topic.
        [sym('fill_auction'), '*', '*'],
      ],
    },
  ];
  let req = { startLedger: start, filters, limit };
  let scanned = start - 1;
  for (;;) {
    const res = await server.getEvents(req);
    for (const ev of res.events) {
      const who = scValToNative(ev.topic[2]);
      if (typeof who === 'string') users.add(who);
      if (scValToNative(ev.topic[0]) === 'fill_auction') {
        const filler = fillerOf(ev);
        if (filler) users.add(filler);
      }
    }
    const at = cursorLedger(res.cursor);
    // A full page may stop in the middle of a ledger: count only the ledgers before it.
    scanned = Math.max(scanned, res.events.length === limit ? at - 1 : at);
    if (at >= latest || res.cursor === req.cursor) break;
    req = { cursor: res.cursor, filters, limit };
  }
  state.borrowers = [...users];
  state.cursor = Math.min(scanned, latest);
}

const STATE = process.env.KEEPER_STATE ?? `${REPO}services/.state/keeper.json`;
const FRESH = { cursor: 0, borrowers: [], icedByKeeper: false };
const loadState = () => {
  try {
    return { ...FRESH, ...JSON.parse(readFileSync(STATE, 'utf8')) };
  } catch {
    return { ...FRESH };
  }
};
const saveState = (s) => {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 2));
  renameSync(`${STATE}.tmp`, STATE);
};

/** Blend maps (u32 index -> amount) come back as an object or a Map. */
const entries = (m) => (m instanceof Map ? [...m.entries()] : Object.entries(m ?? {}));

// Blend pool statuses (pool/src/pool/status.rs).
const ADMIN_ACTIVE = 0;
const ADMIN_ON_ICE = 2;
const FROZEN = [4, 5];

async function main() {
  const d = loadDeployment();
  const chain = new Chain();
  const kp = keypair(process.env.KEEPER_IDENTITY ?? d.identities.operator);
  const me = kp.publicKey();
  if (me !== d.accounts.operator) throw new Error('identity is not the liquidator operator');
  const guardianId = process.env.GUARDIAN_IDENTITY ?? d.identities.guardian;
  const guardian = guardianId ? keypair(guardianId) : null;
  const { pool, liquidator, tbill, tusd } = d.contracts;
  const minProfit = BigInt(process.env.MIN_PROFIT ?? 0); // the contract's bps floor applies too
  const healthEvery = Number(process.env.HEALTH_EVERY ?? 12); // ledgers (~1 min)
  const alert = throttled(Number(process.env.ALERT_EVERY_MS ?? 60 * 60 * 1000));
  const state = loadState();

  const reserves = await chain.read(me, pool, 'get_reserve_list'); // index -> asset
  const poolAdmin = await chain.read(me, pool, 'get_admin');
  const canIce = Boolean(guardian) && guardian.publicKey() === poolAdmin;
  log('keeper.start', { operator: me, pool, liquidator, borrowers: state.borrowers.length, guardian: canIce });
  if (!canIce) await alert('guardian', 'keeper has no pool admin key: an issuer freeze will only be alerted, not acted on');

  /** Issuer freeze of the pool -> pool on ice, and back. */
  async function guardPool() {
    const authorized = await chain.read(me, tbill, 'authorized', [arg.address(pool)]);
    const status = Number((await chain.read(me, pool, 'get_config')).status);
    if (!authorized && !FROZEN.includes(status) && status !== ADMIN_ON_ICE) {
      if (!canIce) {
        await alert('pool-frozen', 'issuer froze the pool: borrowing must be stopped (no guardian key)');
        return;
      }
      const r = await chain.send(guardian, pool, 'set_status', [arg.u32(ADMIN_ON_ICE)]);
      state.icedByKeeper = true;
      log('keeper.pool_iced', { hash: r.hash });
      await alert('pool-iced', `issuer froze the pool: pool put on ice (${r.hash})`);
    } else if (authorized && state.icedByKeeper && status === ADMIN_ON_ICE) {
      const r = await chain.send(guardian, pool, 'set_status', [arg.u32(ADMIN_ACTIVE)]);
      state.icedByKeeper = false;
      log('keeper.pool_reactivated', { hash: r.hash });
      await alert('pool-iced', `issuer unfroze the pool: pool active again (${r.hash})`);
    } else if (state.icedByKeeper && status !== ADMIN_ON_ICE) {
      state.icedByKeeper = false; // someone else changed the status since: leave it alone
    }
  }

  async function handleAuction(user, auction, ledger, budget) {
    const age = ledger - Number(auction.block);
    const args = [arg.address(user), arg.u32(100), arg.i128(budget), arg.i128(minProfit)];
    const sim = await chain.simulate(me, liquidator, 'liquidate', args);
    if (sim.ok) {
      const r = await chain.send(kp, liquidator, 'liquidate', args);
      log('keeper.liquidated', { user, age, ...r.value, hash: r.hash, ledger: r.ledger });
      return;
    }
    const name = LIQ_ERRORS[sim.code] ?? sim.error;
    if (onLiquidateError(sim.code, age) === 'alert') {
      log('keeper.liquidate_refused', { user, age, error: name });
      await alert(`liq:${user}:${name}`, `cannot liquidate ${user} (auction age ${age}): ${name}`);
    }
    if (age >= STALE_AT) {
      // Nobody can clear it: delete it so the next health pass opens a fresh one.
      const del = [arg.u32(0), arg.address(user)];
      if ((await chain.simulate(me, pool, 'del_auction', del)).ok) {
        const r = await chain.send(kp, pool, 'del_auction', del);
        log('keeper.auction_deleted', { user, age, hash: r.hash });
      }
    }
  }

  async function checkPosition(user) {
    const pos = await chain.read(me, pool, 'get_positions', [arg.address(user)]);
    const held = (m) => entries(m).filter(([, v]) => BigInt(v) > 0n).map(([i]) => reserves[Number(i)]);
    const debt = held(pos.liabilities);
    if (debt.length === 0) return 'no_debt';
    // The lot takes every collateral the borrower has: Blend refuses a partial lot that
    // would need more than it holds.
    const auctionArgs = (pct) => [
      arg.u32(0),
      arg.address(user),
      arg.addresses(debt),
      arg.addresses(held(pos.collateral)),
      arg.u32(pct),
    ];
    const pct = await findAuctionPercent(async (p) =>
      classifyAuctionSim(await chain.simulate(me, pool, 'new_auction', auctionArgs(p))),
    );
    if (pct === null) return 'healthy';
    const r = await chain.send(kp, pool, 'new_auction', auctionArgs(pct));
    log('keeper.auction_started', { user, pct, hash: r.hash, ledger: r.ledger });
    return 'auction';
  }

  let lastLedger = 0;
  let lastHealth = 0;
  for (;;) {
    let ledger;
    try {
      ledger = await chain.latestLedger();
    } catch (err) {
      log('keeper.rpc_error', { error: String(err?.message ?? err) });
      await sleep(5_000);
      continue;
    }
    if (ledger === lastLedger) {
      await sleep(1_000);
      continue;
    }
    lastLedger = ledger;
    const checkHealth = ledger - lastHealth >= healthEvery;
    if (checkHealth) lastHealth = ledger;

    try {
      await scanEvents(chain.server, pool, state, ledger);
    } catch (err) {
      log('keeper.scan_error', { error: String(err?.message ?? err) });
    }
    if (checkHealth) {
      try {
        await guardPool();
      } catch (err) {
        log('keeper.guard_error', { error: String(err?.message ?? err) });
      }
    }
    let budget = 0n;
    try {
      budget = BigInt(await chain.read(me, tusd, 'balance', [arg.address(liquidator)]));
    } catch (err) {
      log('keeper.budget_error', { error: String(err?.message ?? err) });
    }

    const keep = [];
    for (const user of state.borrowers) {
      keep.push(user);
      try {
        const auction = await chain.simulate(me, pool, 'get_auction', [arg.u32(0), arg.address(user)]);
        if (auction.ok) await handleAuction(user, auction.value, ledger, budget);
        else if (checkHealth && (await checkPosition(user)) === 'no_debt') keep.pop(); // repaid: forget
      } catch (err) {
        log('keeper.user_error', { user, error: String(err?.message ?? err) });
      }
    }
    state.borrowers = keep;
    saveState(state);
    beat('keeper', { ledger, borrowers: keep.length });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Let systemd restart us on anything unexpected; stop promptly on SIGTERM.
  process.on('unhandledRejection', (e) => {
    log('keeper.crash', { error: String(e?.stack ?? e) });
    process.exit(1);
  });
  process.on('SIGTERM', () => {
    log('keeper.stop');
    process.exit(0);
  });
  main().catch((e) => {
    log('keeper.crash', { error: String(e?.stack ?? e) });
    // Wait a little so a flapping RPC does not turn into a tight restart loop.
    setTimeout(() => process.exit(1), 5000);
  });
}
