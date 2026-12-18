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

// A refusal is shown as a short code in its row; what the code means is said once, under the list.
const codeOf = (s) => /#(\d+)/.exec(s.error ?? '')?.[1] ?? null;

function StepList({ steps }) {
  const reasons = new Map();
  for (const s of steps) if (s.result === 'refused') reasons.set(codeOf(s) ?? s.error, plainError(s.error));
  return (
    <>
      <ol className="txlist">
        {steps.map((s, i) => (
          <li key={i}>
            <span>
              <span className="actor">{s.actor}</span> {s.action}
              {s.result === 'refused' && (
                <em className="refused" title={plainError(s.error)}> refused{codeOf(s) ? `, #${codeOf(s)}` : ''}</em>
              )}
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
      {reasons.size > 0 && (
        <ul className="reasons">
          {[...reasons].map(([code, text]) => (
            <li key={code}>
              {/^\d+$/.test(code) && <b>#{code}</b>} {text.replace(/\s*\(error #\d+\)$/, '').replace(/^Error\(Contract, #\d+\)\s*/, '')}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
