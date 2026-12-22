import { useEffect, useState } from 'react';
import { useApp } from '../App.jsx';
import { C, D, HORIZON_URL, TBILL, arg, balance, explorer, read } from '../lib/chain.js';
import { amount, short } from '../lib/format.js';
import Steps from '../components/Steps.jsx';
import runs from '../lib/runs.js';

const CONTRACTS = [
  { id: C.pool, name: 'Blend pool', why: 'Holds the collateral. Without approval, nobody can deposit TBILL.' },
  { id: C.liquidator, name: 'Our liquidator', why: 'Takes collateral in liquidations and redeems it at the fund.' },
  { id: C.desk, name: 'Redemption desk', why: "The fund's redemption window: buys TBILL back for tUSD at NAV." },
];

const RB = runs.balances ?? {};
const NAMES = {
  [D.accounts.admin]: 'Deployer',
  [D.accounts.publisher]: 'NAV publisher',
  [D.accounts.operator]: 'Liquidation keeper',
  ...(RB.after ? { [RB.after.borrower.address]: 'Stress test: borrower liquidated by our liquidator' } : {}),
  ...(RB.before ? { [RB.before.borrower.address]: 'Stress test: borrower filled by the outsider' } : {}),
  ...(RB.before ? { [RB.before.outsider.address]: 'Stress test: outsider without approval' } : {}),
  ...(RB.freeze ? { [RB.freeze.borrower.address]: 'Freeze test: borrower' } : {}),
};

async function loadHolders() {
  const url = `${HORIZON_URL}/accounts?asset=${TBILL.code}:${TBILL.issuer}&limit=200`;
  const r = await fetch(url).then((x) => x.json());
  return (r._embedded?.records ?? []).map((a) => {
    const line = a.balances.find((b) => b.asset_code === TBILL.code && b.asset_issuer === TBILL.issuer);
    return { address: a.account_id, authorized: line.is_authorized, balance: line.balance };
  });
}

async function loadAsset() {
  const r = await fetch(`${HORIZON_URL}/assets?asset_code=${TBILL.code}&asset_issuer=${TBILL.issuer}`).then((x) => x.json());
  return r._embedded?.records?.[0]?.flags ?? null;
}

// The rest of the trustlines sit behind a button: the count above is the point.
const HOLDERS_SHOWN = 6;

export default function Issuer() {
  const { pool } = useApp();
  const [contracts, setContracts] = useState(null);
  const [holders, setHolders] = useState(null);
  const [flags, setFlags] = useState(null);
  const [err, setErr] = useState(null);
  const [allHolders, setAllHolders] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const [cs, hs, fl] = await Promise.all([
          Promise.all(CONTRACTS.map(async (c) => ({
            ...c,
            authorized: await read(C.tbill, 'authorized', [arg.address(c.id)]),
            balance: await balance(C.tbill, c.id),
          }))),
          loadHolders(),
          loadAsset(),
        ]);
        setContracts(cs);
        setHolders(hs);
        setFlags(fl);
      } catch (e) {
        setErr(e.message);
      }
    })();
  }, [pool?.poolAuthorized]);

  const freeze = runs.steps.filter((s) => s.scenario === 'freeze');
  const approved = holders?.filter((h) => h.authorized).length;

  return (
    <div className="screen">
      <div className="intro">
        <h1>The issuer stays in control of TBILL</h1>
        <p>
          TBILL is a regulated fund share. Its issuer approves every account that may hold it, can
          freeze any holder, and can claw tokens back. This pool works inside those rules: it asks
          the issuer for approval instead of working around it.
        </p>
      </div>

      {err && <p className="error">Could not load issuer data: {err}</p>}

      {flags && (
        <dl className="flags" aria-label="TBILL asset controls">
          <Flag on={flags.auth_required} label="Approval required" text="New holders need the issuer's approval before they can receive TBILL." />
          <Flag on={flags.auth_revocable} label="Freeze" text="The issuer can freeze any holder, the pool included." />
          <Flag on={flags.auth_clawback_enabled} label="Clawback" text="The issuer can take TBILL back from any holder." />
        </dl>
      )}

      <section>
        <h2>Contracts the issuer approved</h2>
        <table className="table">
          <thead>
            <tr><th>Contract</th><th>Role</th><th className="r">TBILL held</th><th>Status</th></tr>
          </thead>
          <tbody>
            {(contracts ?? CONTRACTS).map((c) => (
              <tr key={c.id}>
                <td><a href={explorer('contract', c.id)} target="_blank" rel="noreferrer">{c.name}</a></td>
                <td className="muted">{c.why}</td>
                <td className="r num">{c.balance === undefined ? '…' : amount(c.balance)}</td>
                <td><Status v={c.authorized} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Accounts holding a TBILL trustline</h2>
        <p className="muted">{holders ? `${approved} of ${holders.length} approved by the issuer.` : 'Loading from Horizon…'}</p>
        {holders && (
          <table className="table">
            <thead>
              <tr><th>Account</th><th className="r">TBILL</th><th>Status</th></tr>
            </thead>
            <tbody>
              {(allHolders ? holders : holders.slice(0, HOLDERS_SHOWN)).map((h) => (
                <tr key={h.address}>
                  <td>
                    <a href={explorer('account', h.address)} target="_blank" rel="noreferrer">{short(h.address)}</a>
                    {NAMES[h.address] && <span className="muted"> {NAMES[h.address]}</span>}
                  </td>
                  <td className="r num">{Number(h.balance).toLocaleString('en-US', { maximumFractionDigits: 2 })}</td>
                  <td><Status v={h.authorized} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {holders && holders.length > HOLDERS_SHOWN && (
          <button type="button" className="quiet more" onClick={() => setAllHolders((v) => !v)}>
            {allHolders ? 'Show fewer' : `Show all ${holders.length} accounts`}
          </button>
        )}
      </section>

      <section className="freeze">
        <h2>If the issuer freezes the pool</h2>
        <p>
          Right now the pool is <b>{pool ? (pool.poolAuthorized ? 'approved' : 'frozen') : '…'}</b>.
          A freeze stops TBILL moving in or out of the pool. Here is what each part of the product does then:
        </p>
        <ul className="plain">
          <li><b>TBILL stops moving.</b> The token itself refuses deposits into the pool and withdrawals from it. Loans and collateral stay where they are, and borrowers can still repay tUSD.</li>
          <li><b>Liquidations wait.</b> The collateral cannot leave the pool, so our liquidator reverts rather than buy TBILL it cannot redeem, and the keeper retries after the freeze lifts.</li>
          <li><b>Borrowing stops.</b> Blend does not see the freeze by itself, so the keeper on our server watches for it and puts the pool on ice: no new loans against collateral that cannot be liquidated, while repaying still works. When the issuer lifts the freeze the keeper reactivates the pool. The run below shows both.</li>
        </ul>
        {freeze.length > 0 && (
          <>
            <h3>Recorded on testnet</h3>
            <Steps steps={freeze} />
          </>
        )}
      </section>
    </div>
  );
}

function Flag({ on, label, text }) {
  return (
    <div className={`flag ${on ? 'on' : 'off'}`}>
      <dt>{label}: {on ? 'on' : 'off'}</dt>
      <dd>{text}</dd>
    </div>
  );
}

function Status({ v }) {
  if (v === undefined) return <span className="muted">…</span>;
  return v ? <span className="pill ok">Approved</span> : <span className="pill risk">Not approved</span>;
}
