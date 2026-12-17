// Exit 1 when the on-chain TBILL NAV is older than NAV_MAX_AGE (default 22 h) or cannot be
// read. Run by tbill-nav-check.timer every 15 minutes; a failure triggers tbill-alert@.service.
//
// Off-box dead-man switch: if HEALTHCHECK_URL is set (e.g. a healthchecks.io check with a
// 30-minute grace), every passing check pings it. If this server dies, the pings stop and
// that outside service raises the alarm, which no alert sent from this server can do.
import { Chain, arg, loadDeployment, log } from '../src/chain.js';

const maxAge = Number(process.env.NAV_MAX_AGE ?? 22 * 3600);
const ping = process.env.HEALTHCHECK_URL;
const d = loadDeployment();
let ok = false;
try {
  const last = await new Chain().read(d.accounts.publisher, d.contracts.oracle, 'last_nav', [arg.address(d.contracts.tbill)]);
  const age = Math.floor(Date.now() / 1000) - Number(last.timestamp);
  ok = age <= maxAge;
  log('health.nav', { nav: last.price, age, maxAge, ok });
} catch (e) {
  log('health.error', { error: String(e?.message ?? e) });
}
if (ping) {
  try {
    await fetch(ok ? ping : `${ping.replace(/\/$/, '')}/fail`, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    log('health.ping_failed', { error: String(e?.message ?? e) });
  }
}
process.exit(ok ? 0 : 1);
