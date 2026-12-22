// Heartbeats: each long-running service writes one small public file after every pass,
// and the faucet serves them at GET /api/health so the app can show that the system is
// alive. Nothing secret goes in here: times, counts and public transaction hashes.
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { REPO, log } from './chain.js';

export const HEALTH_DIR = process.env.HEALTH_DIR ?? `${REPO}services/.health`;
const NAMES = new Set(['keeper', 'publisher', 'ttl']);

/** Record that `name` finished a pass. Never throws: a heartbeat must not stop a service. */
export function beat(name, data = {}, dir = HEALTH_DIR) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const file = `${dir}/${name}.json`;
    writeFileSync(`${file}.tmp`, JSON.stringify({ at: new Date().toISOString(), ...data }), { mode: 0o644 });
    renameSync(`${file}.tmp`, file);
  } catch (err) {
    log('health.write_error', { name, error: String(err?.message ?? err) });
  }
}

/** All heartbeats, keyed by service; unknown or unreadable files are skipped. */
export function readHealth(dir = HEALTH_DIR) {
  const out = {};
  let files = [];
  try {
    files = readdirSync(dir);
  } catch {
    return out;
  }
  for (const f of files) {
    const name = f.replace(/\.json$/, '');
    if (!f.endsWith('.json') || !NAMES.has(name)) continue;
    try {
      out[name] = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
    } catch {
      // Half-written or removed between list and read: skip until the next pass.
    }
  }
  return out;
}
