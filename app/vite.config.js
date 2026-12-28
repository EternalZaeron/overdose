import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The app reads the deployed addresses and the recorded e2e run straight from ../deploy.
// /api goes to the faucet service (services/src/faucet.js). By default that is the public
// testnet faucet at overdose.pw, because only the issuer's keys can approve a TBILL holder;
// set FAUCET_URL=http://localhost:8790 to use a faucet you run yourself.
const faucet = { target: process.env.FAUCET_URL ?? 'https://overdose.pw', changeOrigin: true };
export default defineConfig({
  plugins: [react()],
  // /proof is the hourly liquidation page our server publishes (services/scripts/proof.js).
  server: { fs: { allow: ['..'] }, proxy: { '/api': faucet, '/proof': faucet } },
  preview: { proxy: { '/api': faucet, '/proof': faucet } },
});
