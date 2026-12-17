// Operator alerts: always logged at journald priority "alert" (the <1> prefix), and POSTed
// as {"text": ...} to ALERT_WEBHOOK_URL when it is set (Slack/Discord/ntfy-style hooks).
import { hostname } from 'node:os';

export async function alert(text) {
  const line = `TBILL lending on ${hostname()}: ${text}`;
  console.log(`<1>${line}`);
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: line }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.log(`<3>alert webhook HTTP ${res.status}`);
  } catch (e) {
    console.log(`<3>alert webhook failed: ${e?.message ?? e}`);
  }
}

/** Alert at most once per `everyMs` for the same key (a stuck condition repeats each ledger). */
export function throttled(everyMs = 60 * 60 * 1000, send = alert) {
  const last = new Map();
  return async (key, text, now = Date.now()) => {
    if (now - (last.get(key) ?? -Infinity) < everyMs) return false;
    last.set(key, now);
    await send(text);
    return true;
  };
}
