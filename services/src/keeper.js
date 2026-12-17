// Liquidation keeper.
//
// 1. Finds borrowers from the pool's `borrow` events (and auctions from `new_auction`),
//    remembering them in services/.state/keeper.json.
// 2. Every HEALTH_EVERY ledgers, for each borrower without an auction, simulates
//    `new_auction` at 100%, 75%, 50%, 25%; the first one Blend accepts is sent. Blend
//    itself decides whether the position is liquidatable, so there is no health maths here
//    to get wrong.
// 3. Every ledger, for each open auction, simulates `liquidator.liquidate`. The contract
//    reverts unless the desk pays spend + profit, so a successful simulation IS the
//    profitability check; only then is the transaction sent.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { scValToNative } from '@stellar/stellar-sdk';
import { Chain, REPO, arg, keypair, loadDeployment, log, sleep, sym } from './chain.js';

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

/** What to do after a failed liquidation simulation. */
export function onLiquidateError(code) {
  switch (LIQ_ERRORS[code]) {
    case 'NotProfitable':
    case 'FillFailed': // e.g. the auction's first ledger, or not enough budget yet
      return 'wait';
    case 'NoAuction':
      return 'forget';
    default:
      return 'alert'; // RedeemFailed (stale NAV, desk cap, freeze), UnsupportedAuction, ...
  }
}

export const AUCTION_PERCENTS = [100, 75, 50, 25];

const STATE = `${REPO}services/.state/keeper.json`;
const loadState = () => {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8'));
  } catch {
    return { cursor: 0, borrowers: [] };
  }
};
const saveState = (s) => {
  mkdirSync(`${REPO}services/.state`, { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

/** Collect borrower addresses from pool events since the cursor. */
async function scanEvents(chain, pool, state) {
  const latest = await chain.latestLedger();
  // Testnet RPC keeps about a week of events.
  const start = Math.max(state.cursor + 1, latest - 100_000);
  if (start > latest) return;
  let cursor;
  const users = new Set(state.borrowers);
  for (;;) {
    const req = cursor
      ? { cursor, filters: [], limit: 200 }
      : { startLedger: start, filters: [], limit: 200 };
    req.filters = [
      {
        type: 'contract',
        contractIds: [pool],
        topics: [
          [sym('borrow'), '*', '*'],
          [sym('new_auction'), '*', '*'],
        ],
      },
    ];
    const res = await chain.server.getEvents(req);
    for (const ev of res.events) {
      const who = scValToNative(ev.topic[2]);
      if (typeof who === 'string') users.add(who);
    }
    if (res.events.length < 200) break;
    cursor = res.cursor;
  }
  state.borrowers = [...users];
  state.cursor = latest;
}

async function main() {
  const d = loadDeployment();
  const chain = new Chain();
  const kp = keypair(process.env.KEEPER_IDENTITY ?? d.identities.operator);
  const me = kp.publicKey();
  if (me !== d.accounts.operator) throw new Error('identity is not the liquidator operator');
  const { pool, liquidator, tbill, tusd } = d.contracts;
  const minProfit = BigInt(process.env.MIN_PROFIT ?? 0); // the contract's bps floor applies too
  const healthEvery = Number(process.env.HEALTH_EVERY ?? 12); // ledgers (~1 min)
  const state = loadState();
  log('keeper.start', { operator: me, pool, liquidator, borrowers: state.borrowers.length });

  let lastLedger = 0;
  let lastHealth = 0;
  for (;;) {
    try {
      const ledger = await chain.latestLedger();
      if (ledger === lastLedger) {
        await sleep(1_000);
        continue;
      }
      lastLedger = ledger;
      await scanEvents(chain, pool, state);
      saveState(state);

      const checkHealth = ledger - lastHealth >= healthEvery;
      if (checkHealth) lastHealth = ledger;
      const budget = await chain.read(me, tusd, 'balance', [arg.address(liquidator)]);

      for (const user of state.borrowers) {
        const auction = await chain.simulate(me, pool, 'get_auction', [arg.u32(0), arg.address(user)]);
        if (auction.ok) {
          // Open auction: try to liquidate this ledger.
          const args = [arg.address(user), arg.u32(100), arg.i128(budget), arg.i128(minProfit)];
          const sim = await chain.simulate(me, liquidator, 'liquidate', args);
          if (sim.ok) {
            const r = await chain.send(kp, liquidator, 'liquidate', args);
            log('keeper.liquidated', { user, ...r.value, hash: r.hash, ledger: r.ledger });
          } else if (onLiquidateError(sim.code) === 'alert') {
            log('keeper.ALERT', { user, error: LIQ_ERRORS[sim.code] ?? sim.error });
          }
        } else if (checkHealth) {
          // No auction: start one if Blend says the position is liquidatable.
          for (const pct of AUCTION_PERCENTS) {
            const args = [
              arg.u32(0),
              arg.address(user),
              arg.addresses([tusd]),
              arg.addresses([tbill]),
              arg.u32(pct),
            ];
            if ((await chain.simulate(me, pool, 'new_auction', args)).ok) {
              const r = await chain.send(kp, pool, 'new_auction', args);
              log('keeper.auction_started', { user, pct, hash: r.hash, ledger: r.ledger });
              break;
            }
          }
        }
      }
    } catch (err) {
      log('keeper.error', { error: String(err?.message ?? err) });
      await sleep(5_000);
    }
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
    process.exit(1);
  });
}
