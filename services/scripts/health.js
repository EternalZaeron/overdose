// Exit 1 when the on-chain TBILL NAV is older than NAV_MAX_AGE (default 22 h) or cannot be
// read. Run by tbill-nav-check.timer; a failure triggers tbill-alert@.service.
import { Chain, arg, loadDeployment, log } from '../src/chain.js';

const maxAge = Number(process.env.NAV_MAX_AGE ?? 22 * 3600);
const d = loadDeployment();
try {
  const last = await new Chain().read(d.accounts.publisher, d.contracts.oracle, 'last_nav', [arg.address(d.contracts.tbill)]);
  const age = Math.floor(Date.now() / 1000) - Number(last.timestamp);
  log('health.nav', { nav: last.price, age, maxAge, ok: age <= maxAge });
  process.exit(age <= maxAge ? 0 : 1);
} catch (e) {
  log('health.error', { error: String(e?.message ?? e) });
  process.exit(1);
}
