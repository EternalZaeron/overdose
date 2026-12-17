import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { C, accountInfo, balance, explorer } from './lib/chain.js';
import { loadPool, loadPositions } from './lib/blend.js';
import { connectFreighter, forgetLocalWallet, freighterAvailable, friendbot, localWallet } from './lib/wallet.js';
import { short } from './lib/format.js';
import Borrow from './screens/Borrow.jsx';
import Lend from './screens/Lend.jsx';
import Issuer from './screens/Issuer.jsx';
import Stress from './screens/Stress.jsx';
import Faucet from './screens/Faucet.jsx';

const SCREENS = [
  { id: 'borrow', label: 'Borrow', note: 'Post TBILL, borrow tUSD', el: Borrow },
  { id: 'lend', label: 'Lend', note: 'Supply tUSD, earn interest', el: Lend },
  { id: 'issuer', label: 'Issuer', note: 'Who may hold TBILL', el: Issuer },
  { id: 'stress', label: 'Stress test', note: 'NAV falls: who can liquidate', el: Stress },
  { id: 'faucet', label: 'Get test funds', note: 'TBILL and tUSD for testnet', el: Faucet },
];

const Ctx = createContext(null);
export const useApp = () => useContext(Ctx);

function useHash() {
  const get = () => window.location.hash.slice(1) || 'borrow';
  const [h, setH] = useState(get);
  useEffect(() => {
    const on = () => setH(get());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return h;
}

export default function App() {
  const route = useHash();
  const [wallet, setWallet] = useState(() => localWallet());
  const [pool, setPool] = useState(null);
  const [poolError, setPoolError] = useState(null);
  const [me, setMe] = useState(null);
  const [activity, setActivity] = useState([]);
  const [hasFreighter, setHasFreighter] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const p = await loadPool();
      setPool(p);
      setPoolError(null);
      if (wallet) {
        const [info, pos, tbill, tusd] = await Promise.all([
          accountInfo(wallet.address),
          loadPositions(wallet.address),
          balance(C.tbill, wallet.address).catch(() => 0n),
          balance(C.tusd, wallet.address).catch(() => 0n),
        ]);
        setMe({ ...info, positions: pos, tbill, tusd });
      } else {
        setMe(null);
      }
    } catch (e) {
      setPoolError(e.message);
    }
  }, [wallet]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    freighterAvailable().then(setHasFreighter);
  }, []);

  const record = useCallback((label, r) => {
    setActivity((a) => [{ label, hash: r.hash, at: Date.now() }, ...a].slice(0, 8));
  }, []);

  const connect = async (kind) => {
    if (kind === 'freighter') {
      setWallet(await connectFreighter());
    } else {
      const w = localWallet(true);
      const info = await accountInfo(w.address);
      if (!info.exists) await friendbot(w.address);
      setWallet(w);
    }
  };

  const disconnect = () => {
    if (wallet?.kind === 'local') forgetLocalWallet();
    setWallet(null);
  };

  const screen = SCREENS.find((s) => s.id === route) ?? SCREENS[0];
  const Screen = screen.el;
  const value = { wallet, pool, me, refresh, record, connect, disconnect, hasFreighter };

  return (
    <Ctx.Provider value={value}>
      <div className="shell">
        <aside className="rail">
          <a className="brand" href="#borrow">
            <span className="brand-mark" aria-hidden="true" />
            <span>
              T-bill lending
              <small>On Blend v2, Stellar testnet</small>
            </span>
          </a>
          <nav aria-label="Screens">
            {SCREENS.map((s) => (
              <a key={s.id} href={`#${s.id}`} className={s.id === screen.id ? 'active' : ''} aria-current={s.id === screen.id ? 'page' : undefined}>
                {s.label}
                <small>{s.note}</small>
              </a>
            ))}
          </nav>
          <div className="rail-foot">
            <a href={explorer('contract', C.pool)} target="_blank" rel="noreferrer">Pool contract</a>
            <a href={explorer('contract', C.oracle)} target="_blank" rel="noreferrer">NAV oracle</a>
            <a href={explorer('contract', C.liquidator)} target="_blank" rel="noreferrer">Liquidator</a>
          </div>
        </aside>
        <main>
          <header className="top">
            <WalletBar />
          </header>
          {pool && !pool.poolAuthorized && <FrozenBanner />}
          {pool && !pool.nav && <StaleBanner />}
          {poolError && !pool && <p className="error">Cannot reach Stellar testnet: {poolError}</p>}
          <Screen />
          {activity.length > 0 && (
            <section className="activity" aria-label="Your transactions">
              <h3>Your transactions in this session</h3>
              <ul>
                {activity.map((a) => (
                  <li key={a.hash}>
                    <span>{a.label}</span>
                    <a href={explorer('tx', a.hash)} target="_blank" rel="noreferrer">{a.hash.slice(0, 10)}…</a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </main>
      </div>
    </Ctx.Provider>
  );
}

function WalletBar() {
  const { wallet, connect, disconnect, hasFreighter } = useApp();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const go = (kind) => async () => {
    setBusy(true);
    setErr(null);
    try {
      await connect(kind);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (wallet) {
    return (
      <div className="wallet">
        <span className="wallet-kind">{wallet.kind === 'freighter' ? 'Freighter' : 'Test key in this browser'}</span>
        <a className="mono-ish" href={explorer('account', wallet.address)} target="_blank" rel="noreferrer">{short(wallet.address)}</a>
        <button type="button" className="quiet" onClick={disconnect}>Disconnect</button>
      </div>
    );
  }
  return (
    <div className="wallet">
      {err && <span className="error inline">{err}</span>}
      {hasFreighter === false ? (
        <a className="wallet-install" href="https://www.freighter.app/" target="_blank" rel="noreferrer">Install Freighter</a>
      ) : (
        <button type="button" onClick={go('freighter')} disabled={busy || hasFreighter === null}>
          Connect Freighter
        </button>
      )}
      <button type="button" className={hasFreighter === false ? '' : 'quiet'} onClick={go('local')} disabled={busy}>
        Use a test key
      </button>
    </div>
  );
}

function FrozenBanner() {
  return (
    <div className="banner risk" role="status">
      <strong>The TBILL issuer has frozen this pool.</strong> TBILL cannot move in or out: deposits,
      withdrawals and liquidations are paused until the issuer lifts the freeze. Your loan and
      collateral are unchanged, and tUSD repayments still work.
    </div>
  );
}

function StaleBanner() {
  return (
    <div className="banner caution" role="status">
      <strong>The TBILL price is older than 24 hours.</strong> The oracle stops answering, so Blend
      pauses new borrowing and liquidations until the fund's NAV is published again.
    </div>
  );
}
