// Faucet for judges: authorizes an address for TBILL (as the issuer) and sends it test TBILL
// and tUSD. The issuer keys stay on this server (stellar CLI identities); the browser only
// sends its address.
//
//   npm run faucet          # listens on FAUCET_PORT (default 8790)
//
// POST /api/faucet {address}  → { hashes: {authorize, tbill, tusd}, tbill, tusd }
// GET  /api/faucet/status     → limits and today's usage
//
// Limits: one claim per address per FAUCET_ADDRESS_COOLDOWN seconds (default 24 h), at
// most FAUCET_IP_DAILY claims per client IP per UTC day (default 3), at most
// FAUCET_DAILY_CAP claims per UTC day (default 200), one claim at a time (the issuer
// account signs everything, so parallel claims would collide on its sequence number) and
// at most FAUCET_QUEUE waiting. The address must already hold TBILL and tUSD trustlines:
// the app creates them with the user's own wallet first.
//
// The faucet never re-approves an address it approved before and the issuer has since
// revoked: an issuer's freeze stands. A claim is written to disk before its first
// transaction and after each one, and a retry after a partial failure resumes it instead
// of minting twice.
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Horizon, StrKey } from '@stellar/stellar-sdk';
import { Chain, REPO, arg, keypair, loadDeployment, log } from './chain.js';
import { readHealth } from './health.js';

const ONE = 10_000_000n;
export const LIMITS = {
  tbill: BigInt(process.env.FAUCET_TBILL ?? 1_000n * ONE),
  tusd: BigInt(process.env.FAUCET_TUSD ?? 2_000n * ONE),
  cooldown: Number(process.env.FAUCET_ADDRESS_COOLDOWN ?? 24 * 3600),
  dailyCap: Number(process.env.FAUCET_DAILY_CAP ?? 200),
  ipDaily: Number(process.env.FAUCET_IP_DAILY ?? 3),
  queue: Number(process.env.FAUCET_QUEUE ?? 20),
};
// Behind a reverse proxy (Caddy) the client IP is the last X-Forwarded-For entry it adds.
const TRUST_PROXY = process.env.FAUCET_TRUST_PROXY === '1';
const HORIZON_URL = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
// The faucet runs as its own user (ops/tbill-faucet.service) with its own state directory.
const STATE_DIR = process.env.FAUCET_STATE_DIR ?? `${REPO}services/.state`;
const STATE_FILE = `${STATE_DIR}/faucet.json`;

const dayOf = (now) => new Date(now * 1000).toISOString().slice(0, 10);

/** Pure limit check, exported for tests. Returns null when the claim may go ahead. */
export function refusal(state, address, now, limits = LIMITS, ip = null) {
  if (!StrKey.isValidEd25519PublicKey(address)) return { status: 400, error: 'Not a Stellar account address (G…).' };
  if (state.pending?.[address]) return null; // an interrupted claim is finished, not refused
  const day = dayOf(now);
  if ((state.days?.[day] ?? 0) >= limits.dailyCap) return { status: 429, error: 'The faucet has handed out its daily limit. Try again after 00:00 UTC.' };
  if (ip && (state.ips?.[day]?.[ip] ?? 0) >= limits.ipDaily) {
    return { status: 429, error: 'This network has claimed several times today. Try again after 00:00 UTC.' };
  }
  const last = state.addresses?.[address];
  if (last && now - last < limits.cooldown) {
    const hours = Math.ceil((limits.cooldown - (now - last)) / 3600);
    return { status: 429, error: `This address already claimed. Try again in ${hours} h.` };
  }
  return null;
}

export function recordClaim(state, address, now, ip = null) {
  const day = dayOf(now);
  state.addresses = { ...(state.addresses ?? {}), [address]: now };
  state.days = { [day]: (state.days?.[day] ?? 0) + 1 }; // keep only today
  if (ip) state.ips = { [day]: { ...(state.ips?.[day] ?? {}), [ip]: (state.ips?.[day]?.[ip] ?? 0) + 1 } };
  if (state.pending) delete state.pending[address];
  return state;
}

/**
 * Did the issuer revoke an approval the faucet gave? Only if the faucet approved this
 * address for this TBILL (a testnet reset brings a new TBILL contract and starts over),
 * it is not authorized now, and its TBILL trustline was not re-created since the
 * approval (a new trustline starts unauthorized under AUTH_REQUIRED: that is not a
 * revocation). `trustlineCreatedAt` is the unix time of the latest trustline_created
 * effect, or null if unknown.
 */
export function revokedByIssuer(state, tbill, address, authorizedNow, trustlineCreatedAt = null) {
  if (authorizedNow) return false;
  const approvedAt = state.approved?.[tbill]?.[address];
  if (!approvedAt) return false;
  return !(trustlineCreatedAt && trustlineCreatedAt > approvedAt);
}

/** Older state kept approvals flat ({address: time}); they were all for the current TBILL. */
export function migrateApproved(state, tbill) {
  const a = state.approved ?? {};
  const flat = Object.entries(a).filter(([, v]) => typeof v === 'number');
  if (flat.length) {
    const nested = Object.fromEntries(Object.entries(a).filter(([, v]) => typeof v !== 'number'));
    nested[tbill] = { ...(nested[tbill] ?? {}), ...Object.fromEntries(flat) };
    state.approved = nested;
  }
  return state;
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { addresses: {}, days: {} };
  }
}
function saveState(state) {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
  // Write-then-rename: a crash never leaves a half-written file.
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

async function main() {
  const d = loadDeployment();
  const C = d.contracts;
  const chain = new Chain();
  const horizon = new Horizon.Server(HORIZON_URL);
  const tbillIssuer = keypair(d.identities.tbillIssuer);
  const tusdIssuer = keypair(d.identities.tusdIssuer);
  const port = Number(process.env.FAUCET_PORT ?? 8790);
  // Loopback only: the reverse proxy (or the Vite dev server) is the way in, so the
  // X-Forwarded-For it sets can be trusted for the per-IP limit.
  const host = process.env.FAUCET_HOST ?? '127.0.0.1';
  const origin = process.env.FAUCET_CORS_ORIGIN ?? '*';
  let state = migrateApproved(loadState(), C.tbill);
  let queue = Promise.resolve();
  let waiting = 0;

  async function hasTrustlines(address) {
    const acc = await horizon.loadAccount(address).catch(() => null);
    if (!acc) return { exists: false };
    // AUTH_REQUIRED: SAC set_authorized leaves no Horizon effect, but trustline creation does.
    const created = await horizon.effects().forAccount(address).order('desc').limit(200).call()
      .then((r) => r.records.find((e) => e.type === 'trustline_created' && e.asset_code === 'TBILL' && e.asset_issuer === d.accounts.tbillIssuer))
      .catch(() => null);
    const tbillCreatedAt = created ? Math.floor(Date.parse(created.created_at) / 1000) : null;
    const has = (code, issuer) => acc.balances.some((b) => b.asset_code === code && b.asset_issuer === issuer);
    return { exists: true, tbillCreatedAt, tbill: has('TBILL', d.accounts.tbillIssuer), tusd: has('TUSD', d.accounts.tusdIssuer) };
  }

  const balance = async (token, address) => BigInt(await chain.read(d.accounts.admin, token, 'balance', [arg.address(address)]));

  async function claim(address, ip) {
    const now = Math.floor(Date.now() / 1000);
    const no = refusal(state, address, now, LIMITS, ip);
    if (no) return no;
    const t = await hasTrustlines(address);
    if (!t.exists) return { status: 400, error: 'This account does not exist on testnet yet. Fund it with Friendbot first.' };
    if (!t.tbill || !t.tusd) return { status: 400, error: 'Add the TBILL and tUSD trustlines from your wallet first.' };
    const authorized = await chain.read(d.accounts.admin, C.tbill, 'authorized', [arg.address(address)]);
    if (revokedByIssuer(state, C.tbill, address, authorized, t.tbillCreatedAt)) {
      return { status: 403, error: 'The TBILL issuer has revoked this address. The faucet will not approve it again.' };
    }

    // Resume an interrupted claim, or start one. Balances before the mints make each mint
    // idempotent: a retry skips a mint whose tokens already arrived.
    state.pending ??= {};
    const p = (state.pending[address] ??= {
      started: now,
      tbillBefore: String(await balance(C.tbill, address)),
      tusdBefore: String(await balance(C.tusd, address)),
      hashes: {},
    });
    saveState(state);
    const step = async (name, done, run) => {
      if (p.hashes[name] || (await done())) return;
      p.hashes[name] = (await run()).hash;
      saveState(state);
    };
    await step('authorize', async () => authorized, async () => {
      const r = await chain.send(tbillIssuer, C.tbill, 'set_authorized', [arg.address(address), arg.bool(true)]);
      state.approved = { ...(state.approved ?? {}), [C.tbill]: { ...(state.approved?.[C.tbill] ?? {}), [address]: now } };
      return r;
    });
    await step('tbill', async () => (await balance(C.tbill, address)) >= BigInt(p.tbillBefore) + LIMITS.tbill,
      () => chain.send(tbillIssuer, C.tbill, 'mint', [arg.address(address), arg.i128(LIMITS.tbill)]));
    await step('tusd', async () => (await balance(C.tusd, address)) >= BigInt(p.tusdBefore) + LIMITS.tusd,
      () => chain.send(tusdIssuer, C.tusd, 'mint', [arg.address(address), arg.i128(LIMITS.tusd)]));
    const hashes = p.hashes;
    state = recordClaim(state, address, now, ip);
    saveState(state);
    log('faucet.claim', { address, ...hashes });
    return { status: 200, body: { hashes, tbill: LIMITS.tbill.toString(), tusd: LIMITS.tusd.toString() } };
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': origin, 'access-control-allow-headers': 'content-type' });
    res.end(JSON.stringify(body));
  };

  createServer((req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    if (req.method === 'GET' && req.url === '/api/faucet/status') {
      const day = new Date().toISOString().slice(0, 10);
      return send(res, 200, {
        tbill: LIMITS.tbill.toString(), tusd: LIMITS.tusd.toString(), cooldownHours: LIMITS.cooldown / 3600,
        dailyCap: LIMITS.dailyCap, usedToday: state.days?.[day] ?? 0, ok: true,
      });
    }
    if (req.method === 'GET' && req.url === '/api/health') {
      return send(res, 200, { now: new Date().toISOString(), services: readHealth() });
    }
    if (req.method !== 'POST' || req.url !== '/api/faucet') return send(res, 404, { error: 'Not found' });
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1024) req.destroy();
    });
    req.on('end', () => {
      let address;
      try {
        address = String(JSON.parse(body).address ?? '');
      } catch {
        return send(res, 400, { error: 'Send JSON: {"address": "G…"}' });
      }
      if (waiting >= LIMITS.queue) return send(res, 503, { error: 'The faucet is busy. Try again in a minute.' });
      const ip = TRUST_PROXY
        ? String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim() || req.socket.remoteAddress
        : req.socket.remoteAddress;
      // One claim at a time.
      waiting += 1;
      queue = queue.then(async () => {
        try {
          const r = await claim(address, ip);
          send(res, r.status, r.body ?? { error: r.error });
        } catch (e) {
          log('faucet.error', { address, error: String(e?.message ?? e) });
          send(res, 502, { error: 'The faucet transaction failed on testnet. Try again in a minute: it resumes where it stopped.' });
        } finally {
          waiting -= 1;
        }
      });
    });
  }).listen(port, host, () => log('faucet.start', { host, port, ...Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, String(v)])) }));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    log('faucet.crash', { error: String(e?.stack ?? e) });
    process.exit(1);
  });
}
