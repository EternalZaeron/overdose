// Testnet access from the browser: reads by simulation, writes signed by the user's wallet.
import {
  Account, Address, Asset, BASE_FEE, Contract, Horizon, Networks, Operation, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} from '@stellar/stellar-sdk';
import deployment from '../../../deploy/testnet.json';

export const D = deployment;
export const C = deployment.contracts;
export const RPC_URL = 'https://soroban-testnet.stellar.org';
export const HORIZON_URL = 'https://horizon-testnet.stellar.org';
export const PASSPHRASE = Networks.TESTNET;
export const server = new rpc.Server(RPC_URL);
export const horizon = new Horizon.Server(HORIZON_URL);
export const TBILL = new Asset('TBILL', D.accounts.tbillIssuer);
export const TUSD = new Asset('TUSD', D.accounts.tusdIssuer);
export const ONE = 10_000_000n;
export const explorer = (kind, id) => `https://stellar.expert/explorer/testnet/${kind}/${id}`;

export const arg = {
  address: (a) => new Address(a).toScVal(),
  i128: (v) => nativeToScVal(BigInt(v), { type: 'i128' }),
  u32: (v) => nativeToScVal(Number(v), { type: 'u32' }),
  addresses: (list) => xdr.ScVal.scvVec(list.map((a) => new Address(a).toScVal())),
  asset: (a) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(a).toScVal()]),
  /** Blend Request { request_type, address, amount } (keys sorted). */
  request: (type, address, amount) => xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('address'), val: new Address(address).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: nativeToScVal(BigInt(amount), { type: 'i128' }) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('request_type'), val: nativeToScVal(Number(type), { type: 'u32' }) }),
  ]),
  vec: (items) => xdr.ScVal.scvVec(items),
};

// Blend request types used here.
export const REQ = { SUPPLY: 0, WITHDRAW: 1, SUPPLY_COLLATERAL: 2, WITHDRAW_COLLATERAL: 3, BORROW: 4, REPAY: 5 };
/** "All of it": Blend caps withdrawals at the position and refunds over-repayment. */
export const ALL = 100_000_000_000_000_000_000n;

// Reads need a source account in the envelope but never touch it; any valid key works.
const READER = D.accounts.admin;

/** Simulate a contract call and return its decoded value. Throws on a contract error. */
export async function read(contract, method, args = []) {
  const tx = new TransactionBuilder(new Account(READER, '0'), { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new ContractError(sim.error);
  return scValToNative(sim.result.retval);
}

export class ContractError extends Error {
  constructor(raw) {
    const m = /Error\(Contract, #(\d+)\)/.exec(raw);
    super(m ? `contract error #${m[1]}` : raw.split('\n')[0]);
    this.code = m ? Number(m[1]) : null;
    this.raw = raw;
  }
}

/**
 * Build, simulate, sign with `sign(xdr) → signedXdr`, send and wait.
 * `ops` is either a contract call {contract, method, args} or a list of classic operations.
 */
export async function submit(source, sign, ops) {
  const account = await server.getAccount(source);
  const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE }).setTimeout(120);
  const isCall = !Array.isArray(ops);
  if (isCall) b.addOperation(new Contract(ops.contract).call(ops.method, ...ops.args));
  else ops.forEach((op) => b.addOperation(op));
  let tx = b.build();
  if (isCall) {
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ContractError(sim.error);
    tx = rpc.assembleTransaction(tx, sim).build();
  }
  const signed = TransactionBuilder.fromXDR(await sign(tx.toXDR()), PASSPHRASE);
  let sent = await server.sendTransaction(signed);
  // The RPC is busy: resend the same signed transaction (same hash, so it cannot land twice).
  for (let i = 0; sent.status === 'TRY_AGAIN_LATER' && i < 5; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    sent = await server.sendTransaction(signed);
  }
  if (sent.status === 'ERROR') throw new Error(`Testnet rejected the transaction (${sent.errorResult?.result().switch().name ?? 'error'}).`);
  if (sent.status === 'TRY_AGAIN_LATER') throw new Error('Testnet is busy and did not accept the transaction. Nothing was sent: try again.');
  const res = await waitFor(signed, sent.hash);
  return { hash: sent.hash, ledger: res.ledger, value: res.returnValue ? scValToNative(res.returnValue) : undefined };
}

/**
 * Wait until the transaction lands or its time bound has passed: only then is "not found"
 * final. Giving up earlier would report a failure for a transaction that still lands.
 */
async function waitFor(tx, hash) {
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0) * 1000;
  const deadline = (maxTime || Date.now() + 120_000) + 15_000;
  for (;;) {
    const res = await server.getTransaction(hash).catch(() => ({ status: 'NOT_FOUND' }));
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return res;
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`Transaction ${hash.slice(0, 8)}… failed on testnet.`);
    if (Date.now() > deadline) throw new Error(`Transaction ${hash.slice(0, 8)}… did not land before its time limit, so it will not land. Nothing changed: try again.`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

export const trustOps = (assets) => assets.map((asset) => Operation.changeTrust({ asset }));

/** Classic account state: exists, trustlines and their authorization. */
export async function accountInfo(address) {
  const acc = await horizon.loadAccount(address).catch(() => null);
  if (!acc) return { exists: false };
  const line = (a) => acc.balances.find((b) => b.asset_code === a.code && b.asset_issuer === a.issuer);
  const t = line(TBILL);
  const u = line(TUSD);
  return {
    exists: true,
    xlm: acc.balances.find((b) => b.asset_type === 'native')?.balance,
    tbillLine: Boolean(t),
    tbillAuthorized: Boolean(t?.is_authorized),
    tusdLine: Boolean(u),
  };
}

export const balance = async (token, who) => BigInt(await read(token, 'balance', [arg.address(who)]));
