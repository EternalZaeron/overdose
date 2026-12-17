import { plainError } from '../lib/runs.js';
import { TxLink } from './ui.jsx';

// Trustlines, mints and the lender's deposit set the scene; the rest is the story.
const isSetup = (s) => /^(trustline|mint |authorize |supply 50,000)/.test(s.action);

export default function Steps({ steps }) {
  const setup = steps.filter(isSetup);
  const main = steps.filter((s) => !isSetup(s));
  return (
    <>
      {setup.length > 0 && (
        <details className="setup">
          <summary>Setup: {setup.length} transactions (trustlines, issuer approval, test tokens)</summary>
          <StepList steps={setup} />
        </details>
      )}
      <StepList steps={main} />
    </>
  );
}

function StepList({ steps }) {
  return (
    <ol className="txlist">
      {steps.map((s, i) => (
        <li key={i}>
          <span>
            <span className="actor">{s.actor}</span> {s.action}
            {s.result === 'refused' && <em className="refused"> refused: {plainError(s.error)}</em>}
            {s.result === 'ok' && <em className="ok"> succeeds</em>}
          </span>
          {s.hash ? (
            <TxLink hash={s.hash} />
          ) : (
            <span className="muted">{s.result ? 'simulation' : /friendbot/.test(s.action) ? 'friendbot' : ''}</span>
          )}
        </li>
      ))}
    </ol>
  );
}
