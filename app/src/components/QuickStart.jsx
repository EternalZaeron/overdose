import { useState } from 'react';
import { useApp } from '../App.jsx';
import { C, REQ, TBILL, TUSD, accountInfo, arg, balance, submit, trustOps } from '../lib/chain.js';
import { claimTestFunds } from '../lib/faucet.js';
import { amount } from '../lib/format.js';
import { TxLink, explain } from './ui.jsx';
import { forgetLocalWallet, friendbot } from '../lib/wallet.js';

const DEPOSIT = 1_000n * 10_000_000n;

const STEPS = [
  { id: 'key', label: 'Account with testnet XLM (Friendbot)' },
  { id: 'trust', label: 'Trustlines for TBILL and tUSD' },
  { id: 'faucet', label: 'Issuer approves you and sends TBILL and tUSD' },
  { id: 'deposit', label: 'Deposit TBILL as collateral' },
  { id: 'borrow', label: 'Borrow tUSD against half of it' },
];

/**
 * The whole borrower path in one click, for someone who wants to see it work before
 * reading anything: a throwaway key (or the connected wallet), the faucet, a deposit and a
 * loan, each a real testnet transaction shown as it lands.
 */
export default function QuickStart() {
  const { wallet, connect, refresh, record } = useApp();
  const [done, setDone] = useState({});
  const [current, setCurrent] = useState(null);
  const [error, setError] = useState(null);
  const finished = Boolean(done.borrow);

  const mark = (id, info) => setDone((d) => ({ ...d, [id]: info ?? {} }));

  // A test key that has run the demo has no TBILL left and its faucet claim is spent for
  // 24 hours, so running again starts from a new key. Freighter accounts are kept.
  const fresh = finished && wallet?.kind === 'local';

  const run = async () => {
    setError(null);
    setDone({});
    let step = 'key';
    try {
      setCurrent(step);
      if (fresh) forgetLocalWallet();
      const w = wallet && !fresh ? wallet : await connect('local');
      if (!(await accountInfo(w.address)).exists) await friendbot(w.address);
      mark('key', { note: w.kind === 'freighter' ? 'your Freighter account' : null });

      step = 'trust';
      setCurrent(step);
      let info = await accountInfo(w.address);
      const missing = [!info.tbillLine && TBILL, !info.tusdLine && TUSD].filter(Boolean);
      if (missing.length) {
        const r = await submit(w.address, w.sign, trustOps(missing));
        record('Added TBILL and tUSD trustlines', r);
        mark('trust', { hash: r.hash });
      } else mark('trust', { note: 'already there' });

      step = 'faucet';
      setCurrent(step);
      let tbill = await balance(C.tbill, w.address).catch(() => 0n);
      if (!info.tbillAuthorized || tbill < DEPOSIT) {
        try {
          const got = await claimTestFunds(w.address);
          mark('faucet', { hash: got.hashes.tbill ?? got.hashes.authorize });
        } catch (e) {
          // Claimed before: go on with what the account already holds.
          info = await accountInfo(w.address);
          tbill = await balance(C.tbill, w.address).catch(() => 0n);
          if (!info.tbillAuthorized || tbill === 0n) throw e;
          mark('faucet', { note: 'claimed earlier' });
        }
        tbill = await balance(C.tbill, w.address);
      } else mark('faucet', { note: 'already approved' });

      step = 'deposit';
      setCurrent(step);
      const dep = tbill < DEPOSIT ? tbill : DEPOSIT;
      const me = w.address;
      const call = (type, token, amt) => ({
        contract: C.pool, method: 'submit',
        args: [arg.address(me), arg.address(me), arg.address(me), arg.vec([arg.request(type, token, amt)])],
      });
      const d = await submit(me, w.sign, call(REQ.SUPPLY_COLLATERAL, C.tbill, dep));
      record(`Deposited ${amount(dep)} TBILL`, d);
      mark('deposit', { hash: d.hash, note: `${amount(dep, 0)} TBILL` });

      step = 'borrow';
      setCurrent(step);
      const loan = dep / 2n;
      const b = await submit(me, w.sign, call(REQ.BORROW, C.tusd, loan));
      record(`Borrowed ${amount(loan)} tUSD`, b);
      mark('borrow', { hash: b.hash, note: `${amount(loan, 0)} tUSD` });
      setCurrent(null);
      await refresh();
    } catch (e) {
      setCurrent(null);
      setError({ step, message: explain(e) });
    }
  };

  return (
    <div className="quick">
      <div className="quick-head">
        <div>
          <h2>Try it in a minute</h2>
          <p>
            {wallet?.kind === 'freighter' ? 'Your Freighter account' : 'A throwaway test key'} borrows
            against the fund on testnet. Each transaction is linked as it lands.
          </p>
        </div>
        <button type="button" className="quick-go" onClick={run} disabled={current !== null}>
          <span>{current ? 'Running…' : fresh ? 'Run again with a new key' : finished ? 'Run it again' : 'Run the demo'}</span>
          <span className="quick-meta">4 transactions, ~40 s</span>
        </button>
      </div>
      {(current || error || Object.keys(done).length > 0) && (
        <ol className="quick-steps">
          {STEPS.map((s) => {
            const d = done[s.id];
            const state = d ? 'done' : current === s.id ? 'now' : error?.step === s.id ? 'failed' : '';
            return (
              <li key={s.id} className={state}>
                <span>{s.label}</span>
                <span className="quick-out">
                  {d?.note && <span className="muted">{d.note}</span>}
                  {d?.hash && <TxLink hash={d.hash} />}
                  {state === 'now' && <span className="muted">waiting for testnet…</span>}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {error && <p className="error" role="alert">{error.message}</p>}
      {finished && (
        <p className="quick-next">
          Your loan is below. Now see what happens when the NAV falls and someone has to
          liquidate: <a href="#stress">the stress test</a>.
        </p>
      )}
    </div>
  );
}
