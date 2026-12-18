import { useEffect, useState } from 'react';
import { ConnectButtons, useApp } from '../App.jsx';
import { TBILL, TUSD, submit, trustOps } from '../lib/chain.js';
import { friendbot } from '../lib/wallet.js';
import { amount } from '../lib/format.js';
import { Result, TxLink, useAction } from '../components/ui.jsx';

// The faucet service (services/src/faucet.js). Empty: same origin, i.e. the dev server's
// /api proxy or a reverse proxy in front of the built app.
const FAUCET = (import.meta.env.VITE_FAUCET_URL ?? '').replace(/\/$/, '');
const FAUCET_HOST = FAUCET ? new URL(FAUCET).host : null;

export default function Faucet() {
  const { wallet, me, refresh, record } = useApp();
  const [limits, setLimits] = useState(null);
  const [offline, setOffline] = useState(false);
  const [trust, runTrust] = useAction();
  const [fund, runFund] = useAction();
  const [claim, runClaim] = useAction();
  const [got, setGot] = useState(null);

  const [check, setCheck] = useState(0);
  useEffect(() => {
    let stop = false;
    fetch(`${FAUCET}/api/faucet/status`, { signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((l) => !stop && (setLimits(l), setOffline(false)))
      .catch(() => !stop && setOffline(true));
    return () => {
      stop = true;
    };
  }, [got, check]);
  // While the faucet is down, look again every 30 seconds.
  useEffect(() => {
    if (!offline) return undefined;
    const t = setInterval(() => setCheck((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [offline]);

  const needsTrust = me?.exists && (!me.tbillLine || !me.tusdLine);

  const addTrust = () => runTrust(async () => {
    const assets = [!me.tbillLine && TBILL, !me.tusdLine && TUSD].filter(Boolean);
    const r = await submit(wallet.address, wallet.sign, trustOps(assets));
    record('Added TBILL and tUSD trustlines', r);
    await refresh();
    return r;
  });

  const addXlm = () => runFund(async () => {
    await friendbot(wallet.address);
    await refresh();
    return null;
  });

  const ask = () => runClaim(async () => {
    let r;
    try {
      r = await fetch(`${FAUCET}/api/faucet`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: wallet.address }),
      });
    } catch {
      setOffline(true);
      throw new Error('The faucet did not answer. Nothing was sent; try again in a minute.');
    }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error ?? `Faucet answered ${r.status}`);
    setGot(body);
    await refresh();
    return { hash: body.hashes.tbill ?? body.hashes.tusd ?? null };
  });

  return (
    <div className="screen">
      <section className="hero plain">
        <div className="hero-copy">
          <p className="kicker">Testnet only</p>
          <h1>Get test funds</h1>
          <p className="lead">
            The faucet plays the fund's issuer: it approves your account to hold TBILL and sends you
            {limits ? ` ${amount(BigInt(limits.tbill), 0)} TBILL and ${amount(BigInt(limits.tusd), 0)} tUSD` : ' test TBILL and tUSD'}.
            The tokens have no value.
          </p>
          {limits && (
            <p className="muted">
              One claim per address every {limits.cooldownHours} hours, {limits.dailyCap} claims a day for
              everyone; {limits.usedToday} used today.
            </p>
          )}
          {offline && (
            <div className="banner caution faucet-down" role="status">
              {FAUCET_HOST ? (
                <p>The faucet at {FAUCET_HOST} is not answering. This page checks again every 30 seconds.</p>
              ) : (
                <p>
                  No faucet is answering. Running the app locally? Start one with <code>npm run faucet</code> in{' '}
                  <code>services/</code> (it needs the issuer keys), or build the app with <code>VITE_FAUCET_URL</code>{' '}
                  set to the hosted faucet.
                </p>
              )}
              <p>Everything else works without it: the pool, the issuer view and the recorded stress test.</p>
              <button type="button" className="quiet" onClick={() => setCheck((n) => n + 1)}>Check again</button>
            </div>
          )}
        </div>
        <div className="card" aria-label="Faucet">
          <h2>Faucet</h2>
          <p className="card-sub">Four steps. The last one is signed by the issuer, not by you.</p>
          <ol className="checklist">
            <li className={wallet ? 'done' : ''}>
              <h3>Connect a wallet</h3>
              {!wallet && <ConnectButtons className="connect" />}
            </li>
            <li className={me?.exists ? 'done' : ''}>
              <h3>Testnet XLM for fees</h3>
              {wallet && me && !me.exists && (
                <>
                  <button type="button" onClick={addXlm} disabled={fund.busy}>Fund with Friendbot</button>
                  <Result state={fund} />
                </>
              )}
              {me?.exists && <p className="muted">{Number(me.xlm).toLocaleString('en-US', { maximumFractionDigits: 0 })} XLM</p>}
            </li>
            <li className={me?.exists && !needsTrust ? 'done' : ''}>
              <h3>Trustlines for TBILL and tUSD</h3>
              <p className="muted">Your wallet signs this: it lets your account hold the two tokens.</p>
              {needsTrust && <button type="button" onClick={addTrust} disabled={trust.busy}>Add trustlines</button>}
              <Result state={trust} />
            </li>
            <li className={got ? 'done' : ''}>
              <h3>Issuer approval and tokens</h3>
              <button type="button" onClick={ask} disabled={!me?.exists || needsTrust || claim.busy || offline}>Get TBILL and tUSD</button>
              {claim.error && <p className="error" role="alert">{claim.error}</p>}
              {claim.busy && <p className="note">The issuer is signing three transactions…</p>}
              {got && (
                <p className="note ok">
                  Sent.{' '}
                  {got.hashes.authorize && <><TxLink hash={got.hashes.authorize}>approval</TxLink>, </>}
                  {got.hashes.tbill && <><TxLink hash={got.hashes.tbill}>TBILL</TxLink>, </>}
                  {got.hashes.tusd && <TxLink hash={got.hashes.tusd}>tUSD</TxLink>}.{' '}
                  Now <a href="#borrow">borrow against it</a>.
                </p>
              )}
            </li>
          </ol>
        </div>
      </section>
    </div>
  );
}
