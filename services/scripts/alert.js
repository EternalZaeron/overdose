// Alert for a unit that crashed or failed: `node scripts/alert.js <what>`.
// Called by tbill-alert@.service (OnFailure= of the timer check) and by the long-running
// units' ExecStopPost= when they stop for any reason other than a clean shutdown.
// A unit in a crash loop alerts at most once per ALERT_EVERY_MIN minutes (default 15).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { REPO } from '../src/chain.js';
import { alert } from '../src/alert.js';

const what = process.argv.slice(2).join(' ') || 'unknown unit';
const key = what.split(' ')[0];
const dir = process.env.ALERT_STATE_DIR ?? `${REPO}services/.state`;
const file = `${dir}/alerts.json`;
const every = Number(process.env.ALERT_EVERY_MIN ?? 15) * 60_000;
let seen = {};
try {
  seen = JSON.parse(readFileSync(file, 'utf8'));
} catch {
  // first alert
}
const now = Date.now();
if (now - (seen[key] ?? 0) >= every) {
  await alert(`${what} at ${new Date(now).toISOString()}`);
  seen[key] = now;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(seen));
  } catch {
    // read-only: alert anyway next time
  }
}
