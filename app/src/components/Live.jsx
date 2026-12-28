import { useEffect, useState } from 'react';
import { useApp } from '../App.jsx';
import { C, explorer } from '../lib/chain.js';
import { loadHealth } from '../lib/faucet.js';
import { price } from '../lib/format.js';

// How old a heartbeat may be before the service counts as down: a few of its own cycles.
const LIMIT_S = { keeper: 300, publisher: 600, ttl: 3 * 3600 };

function since(iso, now) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${(s / 3600).toFixed(1)} h ago`;
}

/**
 * What runs behind the pool, as of now: the NAV on chain and how old it is, and the
 * heartbeats the keeper, publisher and TTL guard leave after every pass.
 */
export default function Live() {
  const { pool } = useApp();
  const [health, setHealth] = useState(null);
  const [down, setDown] = useState(false);
  // The hourly liquidation on the proof pool (services/scripts/proof.js), newest run first.
  const [proof, setProof] = useState(undefined);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let stop = false;
    const get = () => loadHealth()
      .then((h) => !stop && (setHealth(h), setDown(false)))
      .catch(() => !stop && setDown(true));
    const getProof = () => fetch('/proof/index.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : null))
      .then((runs) => !stop && setProof(Array.isArray(runs) ? runs : null))
      .catch(() => !stop && setProof(null));
    get();
    getProof();
    const t = setInterval(() => (get(), getProof()), 30_000);
    const c = setInterval(() => setNow(Date.now()), 5_000);
    return () => {
      stop = true;
      clearInterval(t);
      clearInterval(c);
    };
  }, []);

  const nav = pool?.nav;
  const navAgeH = nav ? (now / 1000 - Number(nav.timestamp)) / 3600 : null;
  const s = health?.services ?? {};
  // null while loading: a neutral dot, not a red one.
  const alive = (name) => (health === null && !down ? null : Boolean(s[name]) && (now - Date.parse(s[name].at)) / 1000 < LIMIT_S[name]);

  const items = [
    {
      name: 'NAV on chain',
      ok: pool ? nav != null : null,
      text: !pool ? 'loading…' : nav ? `${price(BigInt(nav.price))}, signed ${navAgeH < 1 ? `${Math.round(navAgeH * 60)} min` : `${navAgeH.toFixed(1)} h`} ago` : 'stale: Blend pauses new loans',
      note: 'expires after 24 h',
      href: explorer('contract', C.oracle),
    },
    {
      name: 'NAV publisher',
      ok: alive('publisher'),
      text: s.publisher ? `checked ${since(s.publisher.at, now)}` : null,
      note: 're-signs every 12 h',
    },
    {
      name: 'Liquidation keeper',
      ok: alive('keeper'),
      text: s.keeper ? `watched ${s.keeper.borrowers} borrower${s.keeper.borrowers === 1 ? '' : 's'} ${since(s.keeper.at, now)}` : null,
      note: 'every ledger',
    },
    {
      name: 'Storage guard',
      ok: alive('ttl'),
      text: s.ttl ? `kept ${s.ttl.entries} entries live ${since(s.ttl.at, now)}` : null,
      note: 'testnet rent',
    },
  ];
  const last = proof?.[0];
  const day = proof?.filter((r) => now - Date.parse(r.finishedAt) < 24 * 3600_000) ?? [];
  items.push({
    name: 'Hourly liquidation',
    // A run every hour that takes ~20 min: older than 2 h means one was missed.
    ok: proof === undefined ? null : Boolean(last?.ok) && now - Date.parse(last.finishedAt) < 2 * 3600_000,
    text: proof === undefined ? null : last
      ? `${last.ok ? 'liquidated' : 'last run failed'} ${since(last.finishedAt, now)}`
      : 'no run yet',
    note: proof ? `${day.filter((r) => r.ok).length}/${day.length} in 24 h, no bad debt` : 'every hour on testnet',
    href: '/proof/',
    same: true,
  });

  return (
    <section className="live" aria-label="System status">
      <h2 className="live-title">Running now</h2>
      <ul>
        {items.map((it) => (
          <li key={it.name} className={it.ok === null ? '' : it.ok ? 'up' : 'down'}>
            <span className="live-dot" aria-hidden="true" />
            <span className="live-name">
              {it.href ? (it.same ? <a href={it.href}>{it.name}</a> : <a href={it.href} target="_blank" rel="noreferrer">{it.name}</a>) : it.name}
            </span>
            <span className="live-text">{it.text ?? (down ? 'status unavailable' : health === null ? 'loading…' : 'no heartbeat yet')}</span>
            <span className="live-note">{it.note}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
