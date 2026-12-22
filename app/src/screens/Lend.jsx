import { useState } from 'react';
import { ConnectButtons, useApp } from '../App.jsx';
import { C, REQ, arg, submit } from '../lib/chain.js';
import { borrowApr, fromB, fromD, position, supplyApr, utilization } from '../lib/blend.js';
import { amount, parseAmount, pct } from '../lib/format.js';
import { AmountField, Result, Stat, useAction } from '../components/ui.jsx';

// What this browser has put in (net of withdrawals), to show interest earned. Blend itself
// only stores the current balance.
const principalKey = (a) => `tbill-lending.lend-principal.${a}`;
const getPrincipal = (a) => {
  const v = localStorage.getItem(principalKey(a));
  return v === null ? null : BigInt(v);
};
const setPrincipal = (a, v) => localStorage.setItem(principalKey(a), (v < 0n ? 0n : v).toString());

export default function Lend() {
  const { wallet, pool, me, refresh, record } = useApp();
  const [mode, setMode] = useState('supply');
  const [v, setV] = useState('');
  const [state, run] = useAction();
  const p = pool && me ? position(me.positions, pool) : null;
  const amt = parseAmount(v);
  const principal = wallet ? getPrincipal(wallet.address) : null;
  const earned = p && principal !== null ? p.supplied - principal : null;

  const go = () => run(async () => {
    const type = mode === 'supply' ? REQ.SUPPLY : REQ.WITHDRAW;
    const r = await submit(wallet.address, wallet.sign, {
      contract: C.pool, method: 'submit',
      args: [arg.address(wallet.address), arg.address(wallet.address), arg.address(wallet.address), arg.vec([arg.request(type, C.tusd, amt)])],
    });
    const base = principal ?? p?.supplied ?? 0n;
    if (mode === 'supply') setPrincipal(wallet.address, base + amt);
    else setPrincipal(wallet.address, p?.supplied ? base - (base * amt) / p.supplied : 0n);
    record(mode === 'supply' ? `Supplied ${amount(amt)} tUSD` : `Withdrew ${amount(amt)} tUSD`, r);
    setV('');
    await refresh();
    return r;
  });

  const r = pool?.tusd;
  const max = mode === 'supply' ? me?.tusd ?? 0n : p?.supplied ?? 0n;

  return (
    <div className="screen">
      <section className="hero plain">
        <div className="hero-copy">
          <p className="kicker">Supply side of the pool</p>
          <h1>Lend dollars to T‑bill holders</h1>
          <p className="lead">
            Supply tUSD and earn the interest borrowers pay. Every loan is backed by TBILL worth more
            than the debt. When a loan goes under, a liquidator the fund's issuer approved repays it
            and sells the TBILL back to the fund in the same transaction, so the debt is paid in cash.
          </p>
        </div>
        <div className="card" aria-label="Lend">
          <h2>Lend</h2>
          <p className="card-sub">Your tUSD goes into the Blend pool and earns the supply rate.</p>
          <div className="segmented" role="tablist" aria-label="Supply or withdraw">
            {['supply', 'withdraw'].map((m) => (
              <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? 'on' : ''} onClick={() => { setMode(m); setV(''); }}>
                {m === 'supply' ? 'Supply' : 'Withdraw'}
              </button>
            ))}
          </div>
          {!wallet && (
            <>
              <p className="muted">Connect a wallet to supply tUSD.</p>
              <ConnectButtons className="connect" />
            </>
          )}
          {wallet && (
            <>
              <AmountField id="lend" label={mode === 'supply' ? 'Amount to supply' : 'Amount to withdraw'} unit="tUSD" value={v} onChange={setV} max={max} disabled={state.busy} />
              <button type="button" onClick={go} disabled={!amt || state.busy || amt > max}>
                {mode === 'supply' ? 'Supply tUSD' : 'Withdraw tUSD'}
              </button>
              <Result state={state} />
              {mode === 'withdraw' && <p className="note">You can withdraw what is not lent out right now; the rest frees up as borrowers repay.</p>}
            </>
          )}
          {p && (
            <dl className="card-stats" aria-label="Your deposit">
              <Stat label="Supplied, with interest" value={`${amount(p.supplied, 4)} tUSD`} />
              <Stat
                label="Interest earned"
                value={earned === null ? '—' : `${amount(earned, 4)} tUSD`}
                sub={earned === null ? 'counted for deposits made in this browser' : 'since your first deposit here'}
              />
              <Stat label="In your wallet" value={`${amount(me.tusd)} tUSD`} />
            </dl>
          )}
        </div>
      </section>

      {r && (
        <section className="frame" aria-label="The pool">
          <h2>The pool right now</h2>
          <dl className="stats wide">
            <Stat label="Supply rate" value={pct(supplyApr(r, pool.config.bstop_rate), supplyApr(r, pool.config.bstop_rate) < 1000n ? 3 : 2)} sub="per year, variable" tone={supplyApr(r, pool.config.bstop_rate) >= 1000n ? 'ok' : undefined /* violet only from 0.01% */} />
            <Stat label="Borrow rate" value={pct(borrowApr(r))} sub="per year, variable" />
            <Stat label="Supplied" value={`${amount(fromB(r.data.b_supply, r), 0)} tUSD`} />
            <Stat label="Borrowed" value={`${amount(fromD(r.data.d_supply, r), 0)} tUSD`} sub={`${pct(utilization(r), 1)} of supply`} />
          </dl>
        </section>
      )}
    </div>
  );
}
