// Wallets: Freighter, or a throwaway testnet key kept in this browser for people who
// don't have Freighter installed. The throwaway key never leaves localStorage.
import * as freighter from '@stellar/freighter-api';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { PASSPHRASE } from './chain.js';

const LOCAL_KEY = 'tbill-lending.testnet-key';

export async function freighterAvailable() {
  const r = await freighter.isConnected().catch(() => ({ isConnected: false }));
  return Boolean(r.isConnected);
}

export async function connectFreighter() {
  const access = await freighter.requestAccess();
  if (access.error) throw new Error(access.error.message ?? String(access.error));
  const net = await freighter.getNetworkDetails();
  if (!net.error && net.networkPassphrase !== PASSPHRASE) {
    throw new Error('Freighter is on another network. Switch it to Testnet and connect again.');
  }
  return {
    kind: 'freighter',
    address: access.address,
    sign: async (txXdr) => {
      const r = await freighter.signTransaction(txXdr, { networkPassphrase: PASSPHRASE, address: access.address });
      if (r.error) throw new Error(r.error.message ?? 'Freighter did not sign.');
      return r.signedTxXdr;
    },
  };
}

export function localWallet(create = false) {
  let secret = localStorage.getItem(LOCAL_KEY);
  if (!secret && !create) return null;
  if (!secret) {
    secret = Keypair.random().secret();
    localStorage.setItem(LOCAL_KEY, secret);
  }
  const kp = Keypair.fromSecret(secret);
  return {
    kind: 'local',
    address: kp.publicKey(),
    sign: async (txXdr) => {
      const tx = TransactionBuilder.fromXDR(txXdr, PASSPHRASE);
      tx.sign(kp);
      return tx.toXDR();
    },
  };
}

export function forgetLocalWallet() {
  localStorage.removeItem(LOCAL_KEY);
}

export async function friendbot(address) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`);
  if (!r.ok && r.status !== 400) throw new Error('Friendbot did not fund the account. Try again in a minute.');
}
