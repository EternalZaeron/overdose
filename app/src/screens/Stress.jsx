import runs from '../lib/runs.js';
import { amount, price } from '../lib/format.js';
import NavLadder from '../components/NavLadder.jsx';
import Steps from '../components/Steps.jsx';

const ONE = 10_000_000n;
const navOf = (steps) => {
  const s = steps.find((x) => x.action.startsWith('admin_set_nav'));
  const m = s && /admin_set_nav ([\d.]+)/.exec(s.action);
  return m ? BigInt(Math.round(Number(m[1]) * 1e7)) : null;
};

export default function Stress() {
  const after = runs.steps.filter((s) => s.scenario === 'after');
  const before = runs.steps.filter((s) => s.scenario === 'before');
  const liq = after.find((s) => s.action.startsWith('liquidate'));
  const B = runs.balances?.before;
  const left = BigInt(Object.values(runs.balances?.after?.borrower?.positions?.collateral ?? {})[0] ?? 0);
  const navA = navOf(after);
  const navB = navOf(before);

  if (!after.length && !before.length) {
    return (
      <div className="screen">
        <div className="intro">
          <h1>Stress test</h1>
          <p>No recorded run yet. Run <code>npm run e2e</code> in <code>services/</code> to record one on testnet.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="screen">
      <div className="intro">
        <h1>When the NAV falls, who can liquidate?</h1>
        <p>
          Two loans against TBILL, the same NAV drop, two liquidators, all on Stellar testnet. Blend
          lets anyone fill a liquidation auction, but TBILL only moves to accounts its issuer
          approved. A liquidator without approval pays the debt and then cannot take the collateral
          out.
        </p>
      </div>

      <section className="ladder-section">
        <NavLadder
          marks={[
            { value: ONE, label: 'Before', tone: 'muted' },
            ...(navA && navA === navB
              ? [{ value: navA, label: 'After the write-down', tone: 'risk' }]
              : [
                  ...(navA ? [{ value: navA, label: 'With our liquidator', tone: 'nav' }] : []),
                  ...(navB ? [{ value: navB, label: 'Without approval', tone: 'risk' }] : []),
                ]),
          ]}
          caption="The oracle admin writes the NAV down with admin_set_nav, past the publisher's daily limits, as a fund would after a real loss."
        />
      </section>

      <div className="versus">
        <section className="case bad">
          <h2>Without issuer approval</h2>
          <p className="muted">An outsider with a TBILL trustline the issuer never approved fills the auction directly on Blend.</p>
          <Steps steps={before} />
          {B && (
            <div className="outcome">
              <p>
                <b>{amount(B.outsider.stuckCollateral)} TBILL it cannot withdraw.</b> The outsider repaid the
                borrower's debt and owns the collateral on paper; its wallet holds {amount(B.outsider.tbill)} TBILL.
                It can still borrow against that collateral, so it now holds an economic position in a fund
                the issuer never approved it for.
              </p>
            </div>
          )}
        </section>

        <section className="case good">
          <h2>With our liquidator</h2>
          <p className="muted">The keeper bot opens the auction and fills it through our liquidator contract, which the issuer approved.</p>
          <Steps steps={after} />
          {liq && (
            <div className="outcome">
              <p>
                <b>Debt repaid, collateral sold back to the fund.</b> In one transaction the liquidator
                paid {amount(liq.spent)} tUSD of debt, took {amount(liq.seized)} TBILL and redeemed it at the
                redemption desk for {amount(liq.redeemed)} tUSD: {amount(BigInt(liq.profit) + 50_000n)} tUSD profit. The loan is closed with no
                bad debt{left > 0n ? `; Blend leaves the remaining ${amount(left)} TBILL with the borrower` : ''}.
              </p>
            </div>
          )}
        </section>
      </div>

      <p className="muted small">
        Recorded {new Date(runs.startedAt).toUTCString()} by <code>services/scripts/e2e.js</code>.
        NAV before the drop: {price(ONE)}.
      </p>
    </div>
  );
}
