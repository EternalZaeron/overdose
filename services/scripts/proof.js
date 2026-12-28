// Hourly proof on testnet: one full liquidation on the proof pool, published as a page.
//
//   DEPLOYMENT=deploy/proof-testnet.json PROOF_DIR=/var/lib/tbill-proof/public node scripts/proof.js
//
// The proof pool is a second, independent deployment of the same contracts (its own oracle,
// pool, redemption desk, liquidator, TBILL issuer and keys; see deploy.js). It exists so the
// NAV can be written down every hour without touching the pool people use in the app.
//
// Each run: a fresh borrower posts TBILL and borrows; the oracle admin writes the NAV down to
// $0.90; the keeper (a child process) opens the auction and liquidates through our liquidator,
// which redeems the seized TBILL at the desk; the NAV goes back to $1. All of it is
// services/scripts/e2e.js `after`. This script runs it, keeps the desk and the liquidator
// funded, and writes into PROOF_DIR:
//   runs/<time>.json, runs/<time>.md   every transaction of that run
//   latest.json                        the last run
//   index.json                         the last 500 runs, newest first
//   badge.json                         a shields.io endpoint badge
//   index.html                         the page at overdose.pw/proof/
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Chain, DEPLOYMENT, REPO, arg, keypair, loadDeployment, log } from '../src/chain.js';

if (!process.env.DEPLOYMENT || DEPLOYMENT === 'deploy/testnet.json') {
  throw new Error('proof.js writes the NAV down: run it on the proof pool (DEPLOYMENT=deploy/proof-testnet.json), never the app pool');
}
const DIR = process.env.PROOF_DIR ?? `${REPO}services/.proof`;
const COLLATERAL = process.env.PROOF_COLLATERAL ?? '2000'; // TBILL per run
const KEEP = 500;
const ONE = 10_000_000n;
const TOP_UP_BELOW = 50_000n * ONE; // tUSD
const TOP_UP_TO = 250_000n * ONE;

const d = loadDeployment();
const C = d.contracts;
const chain = new Chain();

const write = (file, text) => {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
};
const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

/** The desk pays for every liquidation and the liquidator fronts the repayment: keep both funded. */
async function topUps() {
  const issuer = keypair(d.identities.tusdIssuer);
  const me = issuer.publicKey();
  for (const [name, id] of [['desk', C.desk], ['liquidator', C.liquidator]]) {
    const have = BigInt(await chain.read(me, C.tusd, 'balance', [arg.address(id)]));
    if (have >= TOP_UP_BELOW) continue;
    const r = await chain.send(issuer, C.tusd, 'mint', [arg.address(id), arg.i128(TOP_UP_TO - have)]);
    log('proof.top_up', { name, have: have.toString(), minted: (TOP_UP_TO - have).toString(), hash: r.hash });
  }
}

function runE2e(out) {
  const r = spawnSync(process.execPath, ['scripts/e2e.js', 'after'], {
    cwd: `${REPO}services`,
    env: { ...process.env, E2E_OUT: out, E2E_KEEPER_UNIT: 'none', E2E_COLLATERAL: COLLATERAL },
    stdio: ['ignore', 'inherit', 'inherit'],
    timeout: 50 * 60_000,
  });
  return r.status === 0;
}

function summary(stamp, run, ok) {
  const step = (prefix) => run?.steps?.find((s) => s.scenario === 'after' && s.action.startsWith(prefix));
  const liq = step('liquidate');
  const auction = step('new_auction');
  return {
    id: stamp,
    startedAt: run?.startedAt ?? null,
    finishedAt: run?.finishedAt ?? new Date().toISOString(),
    ok: ok && !run?.error && !!liq,
    error: run?.error ?? (ok ? null : 'the run did not finish'),
    borrow: run?.steps?.find((s) => s.scenario === 'after' && s.action.startsWith('supply'))?.hash ?? null,
    navDown: step('admin_set_nav')?.hash ?? null,
    auction: auction?.hash ?? null,
    auctionPct: auction ? Number(auction.action.match(/(\d+)%/)?.[1]) || null : null,
    liquidation: liq?.hash ?? null,
    age: liq?.age ?? null,
    spent: liq?.spent ?? null,
    seized: liq?.seized ?? null,
    redeemed: liq?.redeemed ?? null,
    profit: liq?.profit ?? null,
    badDebt: run?.balances?.after ? Object.keys(run.balances.after.liquidator?.positions?.liabilities ?? {}).length > 0 : null,
  };
}

const fmt = (v) => {
  if (v == null) return '—';
  const n = BigInt(v);
  const s = (n < 0n ? -n : n);
  const frac = (s % ONE).toString().padStart(7, '0').slice(0, 2);
  return `${n < 0n ? '-' : ''}${(s / ONE).toLocaleString('en-US')}.${frac}`;
};
const tx = (h, label) => (h ? `<a href="https://stellar.expert/explorer/testnet/tx/${h}">${label}</a>` : '—');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function page(runs) {
  const day = runs.filter((r) => Date.parse(r.finishedAt) > Date.now() - 24 * 3600_000);
  const passed = day.filter((r) => r.ok).length;
  const rows = runs.slice(0, 200).map((r) => `<tr class="${r.ok ? 'ok' : 'bad'}">
<td>${esc(r.finishedAt.slice(0, 16).replace('T', ' '))}</td>
<td>${r.ok ? 'liquidated' : `failed${r.error ? `: ${esc(r.error.slice(0, 120))}` : ''}`}</td>
<td>${tx(r.borrow, 'borrow')} · ${tx(r.navDown, 'NAV $0.90')} · ${tx(r.auction, `auction ${r.auctionPct ?? ''}%`)} · ${tx(r.liquidation, 'liquidate + redeem')}</td>
<td class="n">${r.age ?? '—'}</td><td class="n">${fmt(r.spent)}</td><td class="n">${fmt(r.redeemed)}</td><td class="n">${fmt(r.profit)}</td>
<td><a href="runs/${r.id}.md">all txs</a></td></tr>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Overdose: hourly liquidation proof on testnet</title>
<style>
body{margin:0;background:#07080b;color:#d8dbe3;font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1180px;margin:0 auto;padding:40px 24px 64px}
h1{font-size:28px;margin:0 0 8px;color:#fff;font-weight:650}
p{max-width:78ch;color:#a9aebb}
a{color:#b9c4ff}
.big{font-size:18px;color:#fff;margin:20px 0}
table{width:100%;border-collapse:collapse;margin-top:24px;font-size:14px}
th,td{padding:8px 10px;border-bottom:1px solid #1c1f27;text-align:left;vertical-align:top}
th{color:#8a90a0;font-weight:500}
td.n{text-align:right;font-variant-numeric:tabular-nums}
tr.bad td{color:#ff9a9a}
</style></head><body><main>
<h1>Hourly liquidation proof</h1>
<p>Every hour a server runs one full liquidation on Stellar testnet: a fresh borrower posts ${Number(COLLATERAL).toLocaleString('en-US')} TBILL and borrows 84% of it in tUSD, the oracle admin writes the fund's NAV down to $0.90, our keeper opens the Blend auction, and our issuer-approved liquidator fills it, repays, withdraws the TBILL and redeems it at the desk in one transaction. Then the NAV goes back to $1.</p>
<p>This runs on a separate proof pool (same contracts, its own oracle, pool, desk, liquidator and TBILL issuer) so the hourly NAV write-down never touches the pool people use in the <a href="/">app</a>. Code: <a href="https://github.com/EternalZaeron/overdose/blob/main/services/scripts/proof.js">services/scripts/proof.js</a>. Contracts: ${[['pool', C.pool], ['liquidator', C.liquidator], ['desk', C.desk], ['oracle', C.oracle]].map(([n, id]) => `${n} <a href="https://stellar.expert/explorer/testnet/contract/${id}"><code>${esc(id.slice(0, 8))}…</code></a>`).join(', ')}.</p>
<div class="big">Last 24 hours: ${passed} of ${day.length} runs liquidated with no bad debt.</div>
<p>Amounts in tUSD. "Ledgers" is how far into the auction the liquidator filled. Machine-readable: <a href="index.json">index.json</a>, <a href="latest.json">latest.json</a>.</p>
<table><thead><tr><th>Finished (UTC)</th><th>Result</th><th>Transactions</th><th>Ledgers</th><th>Debt repaid</th><th>Desk paid</th><th>Profit</th><th></th></tr></thead>
<tbody>
${rows}
</tbody></table></main></body></html>
`;
}

function publish(runs) {
  const latest = runs[0];
  const day = runs.filter((r) => Date.parse(r.finishedAt) > Date.now() - 24 * 3600_000);
  const passed = day.filter((r) => r.ok).length;
  write(`${DIR}/index.json`, `${JSON.stringify(runs, null, 1)}\n`);
  write(`${DIR}/latest.json`, `${JSON.stringify(latest, null, 2)}\n`);
  write(`${DIR}/badge.json`, JSON.stringify({
    schemaVersion: 1,
    label: 'hourly testnet liquidation',
    message: `${passed}/${day.length} passed (24h)`,
    color: latest.ok && passed === day.length ? 'brightgreen' : latest.ok ? 'yellow' : 'red',
  }));
  write(`${DIR}/index.html`, page(runs));
}

async function main() {
  mkdirSync(`${DIR}/runs`, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  try {
    await topUps();
  } catch (e) {
    log('proof.top_up_failed', { error: String(e?.message ?? e) }); // the run says whether it mattered
  }
  const ok = runE2e(`${DIR}/runs/${stamp}`);
  const run = readJson(`${DIR}/runs/${stamp}.json`, null);
  const s = summary(stamp, run, ok);
  const runs = [s, ...readJson(`${DIR}/index.json`, [])].slice(0, KEEP);
  publish(runs);
  log('proof.done', s);
  if (!s.ok) process.exitCode = 1;
}

if (process.argv[2] === '--page') publish(readJson(`${DIR}/index.json`, [])); // re-render only
else await main();
