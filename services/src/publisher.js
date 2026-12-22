// NAV publisher: keeps the TBILL feed in the NAV oracle fresh.
//
// Rules (match contracts/nav-oracle):
// - Never publish sooner than `min_interval` (12h) after the last update.
// - A new NAV within the per-update caps is published as soon as allowed.
// - An unchanged NAV is re-attested (heartbeat) once it is `HEARTBEAT_AFTER` old (12h by
//   default: the earliest the oracle accepts, leaving 12h to notice and fix a failure
//   before Blend sees a price older than 24h).
// - A NAV move beyond the caps is NOT published or clamped, and the heartbeat stops:
//   the feed goes stale and the pool stops lending until the admin confirms the move
//   with `admin_set_nav`. Failing closed is deliberate.
import { pathToFileURL } from 'node:url';
import { Chain, arg, keypair, loadDeployment, log, sleep } from './chain.js';
import { beat } from './health.js';
import { accrualTarget } from './nav-source.js';
import { alert } from './alert.js';
import { CONTRACT_TTL_THRESHOLD, TTL_MARGIN, ensureTtl, footprintOf, networkIo } from './ttl.js';

/** Pure decision for one tick. All amounts bigint, times in seconds. */
export function decide({ now, last, feed, target, heartbeatAfter }) {
  const age = now - Number(last.timestamp);
  const minInterval = Number(feed.min_interval);
  if (age < minInterval) {
    return { action: 'wait', until: Number(last.timestamp) + minInterval, reason: 'min_interval' };
  }
  if (target !== last.price) {
    const prev = last.price;
    const tooLarge =
      target > prev
        ? (target - prev) * 10_000n > BigInt(feed.up_cap_bps) * prev
        : (prev - target) * 10_000n > BigInt(feed.down_cap_bps) * prev;
    if (tooLarge || target < BigInt(feed.min_price) || target > BigInt(feed.max_price)) {
      return { action: 'halt', nav: target, reason: 'move beyond caps or bounds: needs admin_set_nav' };
    }
    return { action: 'publish', nav: target, reason: 'new NAV' };
  }
  const hb = Math.max(heartbeatAfter, minInterval);
  if (age >= hb) return { action: 'publish', nav: last.price, reason: 'heartbeat' };
  return { action: 'wait', until: Number(last.timestamp) + hb, reason: 'heartbeat not due' };
}

async function main() {
  const d = loadDeployment();
  const chain = new Chain();
  const kp = keypair(process.env.PUBLISHER_IDENTITY ?? d.identities.publisher);
  const me = kp.publicKey();
  if (me !== d.accounts.publisher) throw new Error('identity is not the oracle publisher');
  const heartbeatAfter = Number(process.env.HEARTBEAT_AFTER ?? 12 * 3600);
  const apyBps = Number(process.env.NAV_APY_BPS ?? 450);
  const pollMs = Number(process.env.POLL_MS ?? 60_000);
  const { oracle, tbill } = d.contracts;
  log('publisher.start', { publisher: me, oracle, tbill, heartbeatAfter, apyBps });

  let lastHalt = 0;
  let lastHash = null;
  let errors = 0;
  for (;;) {
    try {
      const feed = await chain.read(me, oracle, 'feed', [arg.address(tbill)]);
      const last = await chain.read(me, oracle, 'last_nav', [arg.address(tbill)]);
      if (!feed || !last) throw new Error('feed or baseline NAV missing: admin must set them');
      const now = Math.floor(Date.now() / 1000);
      const target = accrualTarget({ last, now, apyBps });
      const step = decide({ now, last, feed, target, heartbeatAfter });
      log('publisher.tick', { action: step.action, reason: step.reason, nav: last.price, age: now - Number(last.timestamp) });
      beat('publisher', { action: step.action, nav: String(step.action === 'publish' ? step.nav : last.price), lastHash });
      if (step.action === 'publish') {
        const args = [arg.address(tbill), arg.i128(step.nav)];
        // Extend the oracle's entries first, in steps under the fee cap, so `set_nav` does
        // not have to: on testnet with high rent its own extension exceeds the fee limit.
        const keys = await footprintOf(chain, me, oracle, 'set_nav', args);
        const ext = await ensureTtl(networkIo(chain, kp), keys, CONTRACT_TTL_THRESHOLD + TTL_MARGIN);
        if (ext.length) {
          log('publisher.ttl_extended', { entries: ext.length, fee: ext.reduce((a, x) => a + x.fee, 0n) });
        }
        const r = await chain.send(kp, oracle, 'set_nav', args);
        log('publisher.published', { nav: step.nav, reason: step.reason, hash: r.hash });
        lastHash = r.hash;
      } else if (step.action === 'halt' && now - lastHalt > 3600) {
        lastHalt = now;
        log('publisher.HALT', { last: last.price, target: step.nav, reason: step.reason });
        const left = Number(feed.max_age) - (now - Number(last.timestamp));
        await alert(
          `NAV publisher halted: target ${step.nav} vs last ${last.price} is beyond the caps. ` +
            `Confirm with admin_set_nav; the price goes stale in ${Math.max(0, Math.round(left / 60))} min.`,
        );
      }
    } catch (err) {
      log('publisher.error', { error: String(err?.message ?? err) });
      errors += 1;
      if (errors === 10) await alert(`NAV publisher failing repeatedly: ${String(err?.message ?? err).slice(0, 200)}`);
      await sleep(pollMs);
      continue;
    }
    errors = 0;
    await sleep(pollMs);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Let systemd restart us on anything unexpected; stop promptly on SIGTERM.
  process.on('unhandledRejection', (e) => {
    log('publisher.crash', { error: String(e?.stack ?? e) });
    process.exit(1);
  });
  process.on('SIGTERM', () => {
    log('publisher.stop');
    process.exit(0);
  });
  main().catch((e) => {
    log('publisher.crash', { error: String(e?.stack ?? e) });
    process.exit(1);
  });
}
