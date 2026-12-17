// The recorded testnet run (services/scripts/e2e.js → deploy/e2e-run.json), if there is one.
const found = import.meta.glob('../../../deploy/e2e-run.json', { eager: true, import: 'default' });
const run = Object.values(found)[0] ?? { steps: [], balances: {} };
export default run;

/** Recorded simulation errors in plain words; TBILL is a Stellar Asset Contract. */
export function plainError(err) {
  if (!err) return 'error';
  if (/#11\b/.test(err)) return 'the TBILL token does not let an unapproved account hold it (error #11)';
  if (/#13\b/.test(err)) return 'no TBILL trustline (error #13)';
  return err;
}
