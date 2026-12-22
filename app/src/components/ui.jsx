import { useState } from 'react';
import { explorer } from '../lib/chain.js';
import { amount as fmt, parseAmount } from '../lib/format.js';

/** Runs an on-chain action; shows progress, the resulting transaction or the error. */
export function useAction() {
  const [state, setState] = useState({ busy: false, error: null, hash: null });
  const run = async (fn) => {
    setState({ busy: true, error: null, hash: null });
    try {
      const r = await fn();
      setState({ busy: false, error: null, hash: r?.hash ?? null });
      return r;
    } catch (e) {
      setState({ busy: false, error: explain(e), hash: null });
      return null;
    }
  };
  return [state, run];
}

// Blend pool errors a user can run into, in plain words.
// Codes from the PoolError enum in the deployed pool wasm.
const POOL_ERRORS = {
  1205: 'Blend refused: this would leave the position below the required health. Borrow less or add TBILL.',
  1206: 'Blend refused: the pool is not active right now.',
  1207: 'Blend refused: the pool does not have that much tUSD free to lend.',
  1208: 'Blend refused: this account already uses the maximum number of positions.',
  1210: 'Blend refused: the oracle has no fresh TBILL price (it is older than 24 hours).',
  1212: 'Blend refused: a liquidation auction is open on this position.',
  1220: 'Blend refused: this deposit would pass the TBILL supply cap.',
  1223: 'Blend refused: the reserve is disabled.',
  1224: 'Blend refused: the collateral would fall below the pool minimum of 1 dollar.',
};

export function explain(e) {
  if (e?.code && POOL_ERRORS[e.code]) return POOL_ERRORS[e.code];
  const m = String(e?.message ?? e);
  if (/trustline entry is missing|not authorized|TrustlineMissing/i.test(e?.raw ?? m)) return 'The TBILL issuer has not authorized this account (or the pool) to hold TBILL.';
  if (/rejected/i.test(m)) return 'You declined the signature in your wallet.';
  return m.length > 220 ? `${m.slice(0, 220)}…` : m;
}

export function Result({ state }) {
  if (state.busy) return <p className="note" role="status">Waiting for testnet…</p>;
  if (state.error) return <p className="error" role="alert">{state.error}</p>;
  if (state.hash) {
    return (
      <p className="note ok" role="status">
        Done. <TxLink hash={state.hash} />
      </p>
    );
  }
  return null;
}

export function TxLink({ hash, children }) {
  if (!hash) return null;
  return (
    <a href={explorer('tx', hash)} target="_blank" rel="noreferrer" className="tx">
      {children ?? `${hash.slice(0, 8)}…${hash.slice(-4)}`}
    </a>
  );
}

/** Amount input with an optional "max" helper. Calls onChange with the raw text. */
export function AmountField({ id, label, unit, value, onChange, max, disabled }) {
  const parsed = parseAmount(value);
  const over = max !== undefined && parsed !== null && parsed > max;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className={`amount ${over ? 'over' : ''}`}>
        <input id={id} inputMode="decimal" autoComplete="off" placeholder="0.00" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
        <span className="unit">{unit}</span>
      </div>
      {max !== undefined && (
        <button type="button" className="link" disabled={disabled || max <= 0n} onClick={() => onChange(fmt(max, 7).replace(/,/g, ''))}>
          {over ? 'More than available: ' : 'Available: '}
          {fmt(max)} {unit}
        </button>
      )}
    </div>
  );
}

export function Stat({ label, value, sub, tone }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <dt>{label}</dt>
      <dd>
        {value}
        {sub && <small>{sub}</small>}
      </dd>
    </div>
  );
}

