// The faucet service (services/src/faucet.js). Empty base: same origin, i.e. the dev
// server's /api proxy or the reverse proxy in front of the built app.
export const FAUCET = (import.meta.env.VITE_FAUCET_URL ?? '').replace(/\/$/, '');
export const FAUCET_HOST = FAUCET ? new URL(FAUCET).host : null;

/** Ask the faucet to approve `address` and send it test TBILL and tUSD. */
export async function claimTestFunds(address) {
  let r;
  try {
    r = await fetch(`${FAUCET}/api/faucet`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }),
    });
  } catch {
    const e = new Error('The faucet did not answer. Nothing was sent; try again in a minute.');
    e.offline = true;
    throw e;
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? `Faucet answered ${r.status}`);
  return body;
}

/** Heartbeats of the keeper, NAV publisher and TTL guard; null when the faucet is down. */
export async function loadHealth() {
  const r = await fetch(`${FAUCET}/api/health`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`health ${r.status}`);
  return r.json();
}
