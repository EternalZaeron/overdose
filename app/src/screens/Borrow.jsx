import { useState } from 'react';
import { useApp } from '../App.jsx';
import { ALL, C, REQ, arg, submit } from '../lib/chain.js';
import { position } from '../lib/blend.js';
import { amount, parseAmount, price } from '../lib/format.js';
import NavLadder from '../components/NavLadder.jsx';
import { AmountField, Result, Stat, TxLink, useAction } from '../components/ui.jsx';

export default function Borrow() {
  const { wallet, pool, me } = useApp();
  const p = pool && me ? position(me.positions, pool) : null;
  const authorized = me?.tbillAuthorized;
  const frozen = pool && !pool.poolAuthorized;

  return (
    <div className="screen">
      <div className="intro">
        <h1>Borrow dollars against a tokenized T-bill fund</h1>
        <p>
          Deposit TBILL, borrow tUSD against up to 90% of its net asset value, and keep earning
          the fund's yield. The fund's issuer decides who may hold TBILL, so first check that your
          account is on its list.
        </p>
      </div>

      <div className="columns">
        <div className="steps">
          <Step n={1} title="Connect a wallet" done={Boolean(wallet)}>
            {!wallet && <p>Use Freighter on Testnet, or a test key kept in this browser.</p>}
            {wallet && <p>Connected. TBILL in wallet: <b className="num">{amount(me?.tbill)}</b>, tUSD: <b className="num">{amount(me?.tusd)}</b></p>}
          </Step>

          <Step n={2} title="Issuer approval" done={authorized} blocked={!wallet}>
            {wallet && me && authorized && <p>The issuer has authorized this account to hold TBILL.</p>}
            {wallet && me && !authorized && (
              <p>
                This account is not authorized to hold TBILL yet. On testnet you can get approval and
                test funds from the <a href="#faucet">faucet</a>; on mainnet this is the fund's KYC.
              </p>
            )}
          </Step>

          <Step n={3} title="Deposit TBILL as collateral" blocked={!authorized || frozen}>
            <Deposit />
          </Step>

          <Step n={4} title="Borrow tUSD" blocked={!authorized || frozen || !p?.collateral}>
            <BorrowForm p={p} />
          </Step>
        </div>

        <aside className="panel" aria-label="Your position">
          <h2>Your position</h2>
          {!p && <p className="muted">Connect a wallet to see your position.</p>}
          {p && <PositionSummary p={p} />}
          {p && <Exit p={p} />}
        </aside>
      </div>

      {pool && (
        <section className="ladder-section">
          <h2>Where your loan stands</h2>
          <NavLadder
            marks={[
              ...(p?.nav ? [{ value: p.nav, label: 'NAV now', tone: 'nav' }] : []),
              ...(p?.liquidationNav ? [{ value: p.liquidationNav, label: 'Your liquidation price', tone: 'risk' }] : []),
              ...(!p?.liquidationNav && pool.nav ? [{ value: BigInt(pool.nav.price), label: 'NAV now', tone: 'nav' }] : []),
            ].filter((m, i, a) => a.findIndex((x) => x.label === m.label) === i)}
            danger={p?.liquidationNav}
            caption={caption(p)}
          />
        </section>
      )}
    </div>
  );
}

function caption(p) {
  if (!p?.liquidationNav) {
    return `The fund's NAV is published by the issuer's oracle, at most 0.25% higher per 12 hours and up to 10% lower. Borrow to see your liquidation price.`;
  }
  const drop = Number(((p.nav - p.liquidationNav) * 10000n) / p.nav) / 100;
  return drop > 0
    ? `Your loan is safe while the NAV stays above ${price(p.liquidationNav)}, a ${drop.toFixed(2)}% fall from today. Below that, the issuer-approved liquidator repays your debt from your TBILL.`
    : `Your position is below its liquidation price. A liquidator can repay your debt from your TBILL now.`;
}

function Step({ n, title, done, blocked, children }) {
  return (
    <section className={`step ${done ? 'done' : ''} ${blocked ? 'blocked' : ''}`} aria-disabled={blocked || undefined}>
      <h3>
        <span className="step-n" aria-hidden="true">{done ? '✓' : n}</span>
        {title}
      </h3>
      <div className="step-body">{children}</div>
    </section>
  );
}

const BORROW_LIMIT = {
  pool: () => 'limited by the pool\'s free liquidity',
  min_collateral: (p) => `needs at least $${amount(p.minCollateral)} of collateral value`,
};

function PositionSummary({ p }) {
  const tone = p.health === null ? '' : p.health < 1 ? 'risk' : p.health < 1.1 ? 'caution' : 'ok';
  return (
    <dl className="stats">
      <Stat label="Collateral" value={`${amount(p.collateral)} TBILL`} sub={p.nav ? `worth $${amount((p.collateral * p.nav) / 10_000_000n)}` : 'no fresh price'} />
      <Stat label="Debt" value={`${amount(p.debt)} tUSD`} sub="interest included" />
      <Stat
        label="Health"
        value={p.health === null ? '—' : p.health.toFixed(2)}
        sub={p.debt === 0n ? 'no debt' : p.nav === null ? 'unknown: the NAV is stale' : 'liquidation below 1.00'}
        tone={tone}
      />
      <Stat label="You can still borrow" value={`${amount(p.canBorrow)} tUSD`} sub={BORROW_LIMIT[p.limitedBy]?.(p)} />
    </dl>
  );
}

function Deposit() {
  const { wallet, me, refresh, record } = useApp();
  const [v, setV] = useState('');
  const [state, run] = useAction();
  const amt = parseAmount(v);
  const go = () => run(async () => {
    const r = await submit(wallet.address, wallet.sign, {
      contract: C.pool, method: 'submit',
      args: [arg.address(wallet.address), arg.address(wallet.address), arg.address(wallet.address), arg.vec([arg.request(REQ.SUPPLY_COLLATERAL, C.tbill, amt)])],
    });
    record(`Deposited ${amount(amt)} TBILL`, r);
    setV('');
    await refresh();
    return r;
  });
  return (
    <>
      <AmountField id="deposit" label="Amount to deposit" unit="TBILL" value={v} onChange={setV} max={me?.tbill ?? 0n} disabled={state.busy} />
      <button type="button" onClick={go} disabled={!amt || state.busy || amt > (me?.tbill ?? 0n)}>Deposit TBILL</button>
      <Result state={state} />
    </>
  );
}

function BorrowForm({ p }) {
  const { wallet, refresh, record } = useApp();
  const [v, setV] = useState('');
  const [state, run] = useAction();
  const amt = parseAmount(v);
  const go = () => run(async () => {
    const r = await submit(wallet.address, wallet.sign, {
      contract: C.pool, method: 'submit',
      args: [arg.address(wallet.address), arg.address(wallet.address), arg.address(wallet.address), arg.vec([arg.request(REQ.BORROW, C.tusd, amt)])],
    });
    record(`Borrowed ${amount(amt)} tUSD`, r);
    setV('');
    await refresh();
    return r;
  });
  return (
    <>
      <AmountField id="borrow" label="Amount to borrow" unit="tUSD" value={v} onChange={setV} max={p?.canBorrow ?? 0n} disabled={state.busy} />
      <button type="button" onClick={go} disabled={!amt || state.busy}>Borrow tUSD</button>
      <Result state={state} />
    </>
  );
}

function Exit({ p }) {
  const { wallet, me, pool, refresh, record } = useApp();
  const [state, run] = useAction();
  // Repay with a small margin for interest accrued until the transaction lands; Blend
  // refunds whatever is above the debt.
  const repay = p.debt === 0n ? 0n : p.debt + p.debt / 1000n + 1n;
  const short = repay > (me?.tusd ?? 0n) ? repay - (me?.tusd ?? 0n) : 0n;
  const frozen = !pool.poolAuthorized;
  const go = () => run(async () => {
    const reqs = [];
    if (repay > 0n) reqs.push(arg.request(REQ.REPAY, C.tusd, repay));
    if (p.collateral > 0n) reqs.push(arg.request(REQ.WITHDRAW_COLLATERAL, C.tbill, ALL));
    const r = await submit(wallet.address, wallet.sign, {
      contract: C.pool, method: 'submit',
      args: [arg.address(wallet.address), arg.address(wallet.address), arg.address(wallet.address), arg.vec(reqs)],
    });
    record('Repaid and withdrew everything', r);
    await refresh();
    return r;
  });
  if (p.debt === 0n && p.collateral === 0n) {
    return state.hash ? (
      <div className="exit">
        <h3>Position closed</h3>
        <p className="note ok">Debt repaid and TBILL back in your wallet. <TxLink hash={state.hash} /></p>
      </div>
    ) : null;
  }
  return (
    <div className="exit">
      <h3>Close the position</h3>
      <p>
        One transaction repays all {amount(p.debt)} tUSD and returns all {amount(p.collateral)} TBILL to
        your wallet.
      </p>
      {short > 0n && <p className="error">You need {amount(short)} more tUSD in your wallet to repay in full.</p>}
      {frozen && <p className="error">The issuer has frozen the pool, so TBILL cannot leave it right now.</p>}
      <button type="button" onClick={go} disabled={state.busy || short > 0n || frozen}>Repay and withdraw all</button>
      <Result state={state} />
    </div>
  );
}
