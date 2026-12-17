import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The app reads the deployed addresses and the recorded e2e run straight from ../deploy.
// /api goes to the faucet service (services/src/faucet.js).
export default defineConfig({
  plugins: [react()],
  server: {
    fs: { allow: ['..'] },
    proxy: { '/api': process.env.FAUCET_URL ?? 'http://localhost:8790' },
  },
  preview: {
    proxy: { '/api': process.env.FAUCET_URL ?? 'http://localhost:8790' },
  },
});
