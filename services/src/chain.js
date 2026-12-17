// Thin layer over @stellar/stellar-sdk: simulate and send contract calls, encode args.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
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
export function loadDeployment() {
  return JSON.parse(readFileSync(`${REPO}deploy/testnet.json`, 'utf8'));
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

export class Chain {
  constructor({ rpcUrl, passphrase } = NETWORK) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
    this.passphrase = passphrase;
  }

  async #tx(source, contractId, method, args) {
    const account = await this.server.getAccount(source);
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(60)
      .build();
  }

  /**
   * Simulate a call. Returns { ok: true, value } or { ok: false, error, code } where
   * `code` is the contract error number when the failure is a contract error.
   */
  async simulate(source, contractId, method, args = []) {
    const tx = await this.#tx(source, contractId, method, args);
    const sim = await this.server.simulateTransaction(tx);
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
    const prepared = await this.server.prepareTransaction(tx); // throws on simulation error
    prepared.sign(kp);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
      throw new Error(`${method} not accepted: ${sent.status}`);
    }
    const res = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`${method} failed on chain: ${res.status} (${sent.hash})`);
    }
    return {
      hash: sent.hash,
      ledger: res.ledger,
      value: res.returnValue ? scValToNative(res.returnValue) : undefined,
    };
  }

  /** Classic operations (trustlines etc.) from `kp`. Returns { hash, ledger }. */
  async sendOps(kp, ops) {
    const account = await this.server.getAccount(kp.publicKey());
    const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.passphrase }).setTimeout(60);
    for (const op of ops) b.addOperation(op);
    const tx = b.build();
    tx.sign(kp);
    const sent = await this.server.sendTransaction(tx);
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') throw new Error(`classic tx ${sent.status}`);
    const res = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`classic tx failed: ${res.status} (${sent.hash})`);
    return { hash: sent.hash, ledger: res.ledger };
  }

  async latestLedger() {
    return (await this.server.getLatestLedger()).sequence;
  }
}

export const log = (event, fields = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...fields }, (_, v) =>
    typeof v === 'bigint' ? v.toString() : v,
  ));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
