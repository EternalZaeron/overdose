import { useState } from 'react';
import { ConnectButtons, useApp } from '../App.jsx';
import { ALL, C, REQ, arg, submit } from '../lib/chain.js';
import { position } from '../lib/blend.js';
import { amount, parseAmount, price } from '../lib/format.js';
import { explorer } from '../lib/chain.js';
import NavLadder from '../components/NavLadder.jsx';
import QuickStart from '../components/QuickStart.jsx';
import Live from '../components/Live.jsx';
import { AmountField, Result, Stat, TxLink, useAction } from '../components/ui.jsx';

export default function Borrow() {
  const { wallet, pool, me } = useApp();
  const p = pool && me ? position(me.positions, pool) : null;
  const authorized = me?.tbillAuthorized;
  const frozen = pool && !pool.poolAuthorized;

  return (
    <div className="screen">
      <section className="hero has-quick">
        <span className="hero-ribbon top" aria-hidden="true" />
        <span className="hero-ribbon bottom" aria-hidden="true" />
        <div className="hero-copy">
          <LiveBadge nav={pool?.nav} />
          <h1>Borrow dollars against a T‑bill fund.</h1>
          <p className="lead">
            Keep the fund and borrow against it. Everyone who can end up holding it, the
            liquidator included, is someone the issuer approved.
          </p>
          <QuickStart />
          <Proof />
        </div>
        <div className="card" aria-label="Borrow">
          <h2>Borrow</h2>
          <p className="card-sub">Or step by step: four transactions, each one you sign.</p>
          <div className="steps">
            <Step n={1} title="Connect a wallet" done={Boolean(wallet)}>
              {!wallet && (
                <>
                  <p>Freighter on Testnet, or a test key kept in this browser.</p>
                  <ConnectButtons className="connect" />
                </>
              )}
              {wallet && <p>TBILL in wallet <b className="num">{amount(me?.tbill)}</b>, tUSD <b className="num">{amount(me?.tusd)}</b></p>}
            </Step>

            <Step n={2} title="Issuer approval" done={authorized} blocked={!wallet}>
              {wallet && !me && <p>Checking with the issuer…</p>}
              {wallet && me && authorized && <p>The issuer has approved this account to hold TBILL.</p>}
              {wallet && me && !authorized && (
                <p>
                  Not approved yet. On testnet the <a href="#faucet">faucet</a> approves you and sends
                  test funds; on mainnet this is the fund's KYC.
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
        </div>
      </section>

      <Live />

      <section className="frame position" aria-label="Your position">
        <div className="position-top">
          <div>
            <h2>Where your loan stands</h2>
            {!p && <p className="muted">{wallet ? 'Loading your position…' : 'Connect a wallet to see your collateral, debt and liquidation price.'}</p>}
            {p && <PositionSummary p={p} />}
          </div>
          {p && <Exit p={p} />}
        </div>
        {pool && (
          <NavLadder
            marks={[
              ...(p?.nav ? [{ value: p.nav, label: 'NAV now', tone: 'nav' }] : []),
              ...(p?.liquidationNav ? [{ value: p.liquidationNav, label: 'Your liquidation price', tone: 'risk' }] : []),
              ...(!p?.liquidationNav && pool.nav ? [{ value: BigInt(pool.nav.price), label: 'NAV now', tone: 'nav' }] : []),
            ].filter((m, i, a) => a.findIndex((x) => x.label === m.label) === i)}
            danger={p?.liquidationNav}
            caption={caption(p)}
          />
        )}
      </section>
    </div>
  );
}

const TX = {
  stuck: 'c3489abb19ce7af7fc9ee1d440f8304a7a30d453705daf88c68473926ac99931',
  liquidated: '34688292bbf31144b4273bb85d6364aa42bdb596cd3ea4769e02257b32b24ec9',
};

/** Live marker above the headline: the NAV on chain and how fresh it is. */
function LiveBadge({ nav }) {
  const ageH = nav ? (Date.now() / 1000 - Number(nav.timestamp)) / 3600 : null;
  const age = ageH === null ? null : ageH < 1 ? `${Math.max(1, Math.round(ageH * 60))} min` : `${ageH.toFixed(1)} h`;
  return (
    <a className={`live-badge ${nav === undefined ? '' : nav ? 'up' : 'down'}`} href="#stress">
      <span className="live-dot" aria-hidden="true" />
      {nav === undefined ? 'Stellar testnet' : nav ? `Live on Stellar testnet, NAV signed ${age} ago` : 'Stellar testnet: the NAV is stale, new loans are paused'}
    </a>
  );
}

/** What the testnet run proved, each figure linked to its transaction or its tests. */
function Proof() {
  return (
    <div className="proof">
      <ul>
        <li><a className="proof-live" href="/proof/"><span className="live-dot" aria-hidden="true" /><span>Liquidated on testnet <b>every hour</b></span></a></li>
        <li><a href={explorer('tx', TX.stuck)} target="_blank" rel="noreferrer"><b>750 TBILL</b> stuck without approval</a></li>
        <li><a href={explorer('tx', TX.liquidated)} target="_blank" rel="noreferrer"><b>+107.25 tUSD</b> with ours</a></li>
        <li><a href="https://github.com/EternalZaeron/overdose#security-testing" target="_blank" rel="noreferrer"><b>101</b> contract tests</a></li>
      </ul>
    </div>
  );
}

function caption(p) {
  if (!p?.liquidationNav) {
    return `The fund's NAV is published by the issuer's oracle, at most 0.1% higher and 1% lower per update, at most every 12 hours. Borrow to see your liquidation price.`;
  }
  if (p.nav == null) {
    return `The NAV price is stale, so the pool has paused new loans. Your loan is liquidated if the NAV falls below ${price(p.liquidationNav)}.`;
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
      {!blocked && <div className="step-body">{children}</div>}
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
    <dl className="stats wide">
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
