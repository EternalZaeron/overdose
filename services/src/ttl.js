// Keeps ledger entries live by extending their TTL ourselves, in steps that fit the fee cap.
//
// Our contracts extend their own storage on every write once the TTL drops below a threshold
// (30 days). On a network whose rent is high (testnet when its state is near the target
// size) that one extension can cost more than a transaction may pay at all: the total fee is
// a uint32 in stroops (~429 XLM). The contract call then cannot be submitted, and for the NAV
// oracle that means the price goes stale and Blend stops the pool.
//
// The way out is to extend the entries before the call, with ExtendFootprintTTL, split into
// steps whose resource fee fits under `maxFee`. Above the threshold the contract's own
// `extend_ttl` does nothing, so the call itself is cheap again.
import { Account, Operation, SorobanDataBuilder, TransactionBuilder, BASE_FEE, rpc } from '@stellar/stellar-sdk';
import { getAccount, withRetry } from './chain.js';

export const DAY_LEDGERS = 17_280;
/** The threshold our contracts use (`TTL_THRESHOLD` in nav-oracle, redemption-desk, liquidator). */
export const CONTRACT_TTL_THRESHOLD = 30 * DAY_LEDGERS;
/** Stay this far above the threshold so the contract never extends in between our checks. */
export const TTL_MARGIN = 2 * 3600 / 5; // ~2 h of ledgers
/** Resource-fee cap per extension transaction, well under the uint32 total-fee limit. */
export const MAX_EXTEND_FEE = 3_000_000_000n; // 300 XLM
/** Smallest step worth a transaction; below this a fee over the cap is an error. */
export const MIN_STEP = 720; // ~1 h

/**
 * Bring every entry to at least `target` ledgers of TTL.
 * io = { ttls(keys) -> [{ key, ttlLeft }], quote(key, extendTo) -> bigint fee, extend(key, extendTo) }
 * Returns the extensions made: [{ key, extendTo, fee }].
 */
export async function ensureTtl(io, keys, target, { maxFee = MAX_EXTEND_FEE, minStep = MIN_STEP } = {}) {
  const done = [];
  for (const { key, ttlLeft: start } of await io.ttls(keys)) {
    let ttl = start;
    while (ttl < target) {
      let step = target - ttl;
      let fee = await io.quote(key, ttl + step);
      while (fee > maxFee) {
        if (step <= minStep) {
          throw new Error(`extending one entry by ${step} ledgers costs ${fee} stroops, over the cap ${maxFee}`);
        }
        step = Math.max(minStep, Math.floor(step / 2));
        fee = await io.quote(key, ttl + step);
      }
      await io.extend(key, ttl + step);
      done.push({ key, extendTo: ttl + step, fee });
      ttl += step;
    }
  }
  return done;
}

/** The ledger entries a contract call touches (read-only and read-write), from a simulation. */
export async function footprintOf(chain, source, contractId, method, args) {
  const tx = await chain.buildCall(source, contractId, method, args);
  const sim = await withRetry(() => chain.server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} simulation failed: ${sim.error}`);
  return [...sim.transactionData.getReadOnly(), ...sim.transactionData.getReadWrite()];
}

/** Real network io for `ensureTtl`, paid by `kp`. */
export function networkIo(chain, kp) {
  const server = chain.server;
  const build = async (key, extendTo, source) => {
    const account = source ?? (await getAccount(server, kp.publicKey()));
    return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: chain.passphrase })
      .setSorobanData(new SorobanDataBuilder().setReadOnly([key]).build())
      .addOperation(Operation.extendFootprintTtl({ extendTo }))
      .setTimeout(60)
      .build();
  };
  const simulate = async (tx) => {
    const sim = await withRetry(() => server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new Error(`TTL extension simulation failed: ${sim.error}`);
    return sim;
  };
  return {
    async ttls(keys) {
      const [latest, res] = await Promise.all([chain.latestLedger(), withRetry(() => server.getLedgerEntries(...keys))]);
      const byKey = new Map(res.entries.map((e) => [e.key.toXDR('base64'), e.liveUntilLedgerSeq]));
      return keys
        .map((key) => ({ key, liveUntil: byKey.get(key.toXDR('base64')) }))
        .filter((e) => e.liveUntil !== undefined) // classic entries (accounts, trustlines) have no TTL
        .map(({ key, liveUntil }) => ({ key, ttlLeft: liveUntil - latest }));
    },
    async quote(key, extendTo) {
      const sim = await simulate(await build(key, extendTo, new Account(kp.publicKey(), '0')));
      return BigInt(sim.minResourceFee);
    },
    async extend(key, extendTo) {
      const tx = await build(key, extendTo);
      const prepared = rpc.assembleTransaction(tx, await simulate(tx)).build();
      prepared.sign(kp);
      await chain.submit(prepared, 'extend TTL');
    },
  };
}
