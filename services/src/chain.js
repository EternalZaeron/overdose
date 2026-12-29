// Thin layer over @stellar/stellar-sdk: simulate and send contract calls, encode args.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

export const REPO = fileURLToPath(new URL('../../', import.meta.url));

export const NETWORK = {
  rpcUrl: process.env.RPC_URL ?? 'https://soroban-testnet.stellar.org',
  passphrase: process.env.NETWORK_PASSPHRASE ?? Networks.TESTNET,
};

/** Addresses written by `npm run deploy` (no keys in it). */
/** deploy/testnet.json, or the file DEPLOYMENT names (relative to the repo), e.g. the proof pool's. */
export const DEPLOYMENT = process.env.DEPLOYMENT ?? 'deploy/testnet.json';

export function loadDeployment() {
  return JSON.parse(readFileSync(`${REPO}${DEPLOYMENT}`, 'utf8'));
}

// ----- keys: only from the stellar CLI's store (~/.config/stellar), kept in memory -----

export function keypair(identity) {
  const secret = execFileSync('stellar', ['keys', 'secret', identity], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return Keypair.fromSecret(secret);
}

// ----- ScVal arguments -----

export const arg = {
  address: (a) => new Address(a).toScVal(),
  i128: (v) => nativeToScVal(BigInt(v), { type: 'i128' }),
  u32: (v) => nativeToScVal(Number(v), { type: 'u32' }),
  addresses: (list) => xdr.ScVal.scvVec(list.map((a) => new Address(a).toScVal())),
  /** Blend `Request { request_type, address, amount }` (map keys in sorted order). */
  request: (requestType, address, amount) =>
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('address'), val: new Address(address).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(BigInt(amount), { type: 'i128' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('request_type'), val: nativeToScVal(Number(requestType), { type: 'u32' }) }),
    ]),
  vec: (items) => xdr.ScVal.scvVec(items),
  bool: (b) => xdr.ScVal.scvBool(Boolean(b)),
  /** SEP-40 / our `Asset::Stellar(address)`. */
  stellarAsset: (a) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(a).toScVal()]),
};

export const sym = (s) => xdr.ScVal.scvSymbol(s).toXDR('base64');

/** Contract error code from a simulation/host error message, e.g. "Error(Contract, #5)". */
export function contractErrorCode(message) {
  const m = /Error\(Contract, #(\d+)\)/.exec(String(message));
  return m ? Number(m[1]) : null;
}

/** A network hiccup worth retrying (not a contract or validation error). */
export function isTransient(err) {
  const m = String(err?.message ?? err) + String(err?.cause?.code ?? '') + String(err?.code ?? '');
  const status = err?.response?.status ?? err?.status;
  return (
    /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|timeout/i.test(m) ||
    // The public testnet RPC sheds load with this message during surges.
    /queue full|retry later/i.test(m) ||
    (status >= 500 && status < 600) ||
    status === 429
  );
}

/**
 * The RPC sits behind several replicas; one that lags can briefly answer "Account not found"
 * for an account that exists. Fetch the account with a few retries for that case too.
 */
export async function getAccount(server, address, attempts = 4) {
  for (let i = 1; ; i += 1) {
    try {
      return await withRetry(() => server.getAccount(address));
    } catch (err) {
      if (i >= attempts || !/Account not found/.test(String(err?.message))) throw err;
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

/** Run `fn`, retrying transient network errors with backoff (1 s, 2 s, 4 s, ...). */
export async function withRetry(fn, attempts = 5) {
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !isTransient(err)) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (i - 1)));
    }
  }
}

// Transactions are valid for TX_TIMEOUT seconds; we keep polling a little longer, so a
// submitted transaction is never reported as failed while it could still land.
const TX_TIMEOUT = 60;

export class Chain {
  constructor({ rpcUrl, passphrase } = NETWORK) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
    this.passphrase = passphrase;
  }

  async #tx(source, contractId, method, args, { simulateOnly = false } = {}) {
    // A simulation never checks the sequence number, so a read needs no account lookup.
    const account = simulateOnly ? new Account(source, '0') : await getAccount(this.server, source);
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(TX_TIMEOUT)
      .build();
  }

  /** An unsigned contract call from `source`, for simulation (no account lookup). */
  buildCall(source, contractId, method, args = []) {
    return this.#tx(source, contractId, method, args, { simulateOnly: true });
  }

  /** Submit a signed transaction and wait for it. Returns the transaction result. */
  async submit(signed, what) {
    const sent = await withRetry(() => this.server.sendTransaction(signed));
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new Error(`${what} not accepted: ${sent.status}`);
    return this.#wait(sent.hash, what);
  }

  /** Poll a submitted transaction until it lands or can no longer land. */
  async #wait(hash, what) {
    const deadline = Date.now() + (TX_TIMEOUT + 15) * 1000;
    for (;;) {
      let res;
      try {
        res = await this.server.getTransaction(hash);
      } catch (err) {
        if (!isTransient(err)) throw err;
        res = { status: 'NOT_FOUND' };
      }
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return res;
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`${what} failed on chain (${hash})`);
      if (Date.now() > deadline) throw new Error(`${what}: no result for ${hash} after its time bound; it did not land`);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  /**
   * Simulate a call. Returns { ok: true, value } or { ok: false, error, code } where
   * `code` is the contract error number when the failure is a contract error.
   */
  async simulate(source, contractId, method, args = []) {
    const tx = await this.#tx(source, contractId, method, args, { simulateOnly: true });
    const sim = await withRetry(() => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) {
      return { ok: false, error: sim.error, code: contractErrorCode(sim.error) };
    }
    return { ok: true, value: sim.result ? scValToNative(sim.result.retval) : undefined };
  }

  /** Read-only call that must succeed. */
  async read(source, contractId, method, args = []) {
    const r = await this.simulate(source, contractId, method, args);
    if (!r.ok) throw new Error(`${method} failed: ${r.error}`);
    return r.value;
  }

  /** Simulate, sign, submit and wait. Returns { hash, ledger, value }. */
  async send(kp, contractId, method, args = []) {
    const tx = await this.#tx(kp.publicKey(), contractId, method, args);
    const prepared = await withRetry(() => this.server.prepareTransaction(tx)); // throws on simulation error
    prepared.sign(kp);
    // Resubmitting the same signed transaction is safe: it can land at most once.
    const sent = await withRetry(() => this.server.sendTransaction(prepared));
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
      throw new Error(`${method} not accepted: ${sent.status}`);
    }
    const res = await this.#wait(sent.hash, method);
    return {
      hash: sent.hash,
      ledger: res.ledger,
      value: res.returnValue ? scValToNative(res.returnValue) : undefined,
    };
  }

  /** Classic operations (trustlines etc.) from `kp`. Returns { hash, ledger }. */
  async sendOps(kp, ops) {
    const account = await getAccount(this.server, kp.publicKey());
    const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase }).setTimeout(TX_TIMEOUT);
    for (const op of ops) b.addOperation(op);
    const tx = b.build();
    tx.sign(kp);
    const sent = await withRetry(() => this.server.sendTransaction(tx));
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') throw new Error(`classic tx ${sent.status}`);
    const res = await this.#wait(sent.hash, 'classic tx');
    return { hash: sent.hash, ledger: res.ledger };
  }

  async latestLedger() {
    return (await withRetry(() => this.server.getLatestLedger())).sequence;
  }
}

export const log = (event, fields = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }, (_, v) =>
    typeof v === 'bigint' ? v.toString() : v,
  ));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
