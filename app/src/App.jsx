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
import Logo from './components/Logo.jsx';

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
    let w;
    if (kind === 'freighter') {
      w = await connectFreighter();
    } else {
      w = localWallet(true);
      const info = await accountInfo(w.address);
      if (!info.exists) await friendbot(w.address);
    }
    setWallet(w);
    return w;
  };

  const disconnect = () => {
    if (wallet?.kind === 'local') forgetLocalWallet();
    setWallet(null);
  };

  const screen = SCREENS.find((s) => s.id === route) ?? SCREENS[0];
  const Screen = screen.el;
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    // Two thresholds so a scroll position near one of them cannot flip the bar back and forth.
    const on = () => setScrolled((was) => (was ? window.scrollY > 24 : window.scrollY > 64));
    on();
    window.addEventListener('scroll', on, { passive: true });
    return () => window.removeEventListener('scroll', on);
  }, []);
  const value = { wallet, pool, me, refresh, record, connect, disconnect, hasFreighter };

  return (
    <Ctx.Provider value={value}>
      <div className="shell">
        <header className={`bar ${scrolled ? 'floating' : ''}`}>
          <a className="home" href="#borrow" aria-label="Overdose, borrow">
            <Logo />
          </a>
          <nav aria-label="Screens">
            {SCREENS.map((s) => (
              <a key={s.id} href={`#${s.id}`} className={s.id === screen.id ? 'active' : ''} aria-current={s.id === screen.id ? 'page' : undefined} title={s.note}>
                {s.label}
              </a>
            ))}
            {/* A static page the server rewrites after every hourly run (services/scripts/proof.js). */}
            <a href="/proof/" title="A full liquidation on testnet every hour, every transaction listed">Hourly proof</a>
          </nav>
          <WalletBar />
        </header>
        <main>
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
        <footer className="foot">
          <span>Overdose lends against a tokenized T‑bill fund on Blend v2. Stellar testnet.</span>
          <span className="foot-links">
            <a href={explorer('contract', C.pool)} target="_blank" rel="noreferrer">Pool contract</a>
            <a href={explorer('contract', C.oracle)} target="_blank" rel="noreferrer">NAV oracle</a>
            <a href={explorer('contract', C.liquidator)} target="_blank" rel="noreferrer">Liquidator</a>
            <a href="/proof/">Hourly liquidation proof</a>
          </span>
        </footer>
      </div>
    </Ctx.Provider>
  );
}

/** Freighter or a test key. Used in the top bar and in step 1 of borrowing. */
export function ConnectButtons({ className = 'wallet' }) {
  const { connect, hasFreighter } = useApp();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const go = (kind) => async () => {
    setBusy(true);
    setErr(null);
    try {
      // Freighter takes a couple of seconds to answer whether it is installed, so the
      // buttons never change while it does: the check happens on click instead.
      if (kind === 'freighter' && !(hasFreighter ?? (await freighterAvailable()))) {
        window.open('https://www.freighter.app/', '_blank', 'noopener');
        setErr('Freighter is not installed in this browser. Install it, or use a test key.');
        return;
      }
      await connect(kind);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={className}>
      {err && <span className="error inline">{err}</span>}
      <button type="button" className="quiet" onClick={go('freighter')} disabled={busy}>
        Connect Freighter
      </button>
      <button type="button" onClick={go('local')} disabled={busy}>
        Use a test key
      </button>
    </div>
  );
}

function WalletBar() {
  const { wallet, disconnect } = useApp();
  if (wallet) {
    return (
      <div className="wallet">
        <span className="wallet-kind">{wallet.kind === 'freighter' ? 'Freighter' : 'Test key'}</span>
        <a className="mono-ish" href={explorer('account', wallet.address)} target="_blank" rel="noreferrer">{short(wallet.address)}</a>
        <button type="button" className="quiet" onClick={disconnect}>Disconnect</button>
      </div>
    );
  }
  return <ConnectButtons />;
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
