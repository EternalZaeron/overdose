# App

React + Vite front end for the testnet deployment in `deploy/testnet.json`. It talks to
Stellar testnet directly (Soroban RPC and Horizon) and to the faucet service for test funds.

```sh
# terminal 1: the faucet (needs the issuer identities in your stellar CLI)
cd services && npm install && npm run faucet
# terminal 2: the app
cd app && npm install && npm run dev      # http://localhost:5173
```

Without the faucet the app still works for reading the pool, the issuer view and the stress
test; only "Get test funds" needs it, and it says so when the faucet does not answer.

Where the app finds the faucet:

- `VITE_FAUCET_URL=https://faucet.example.com` at build or dev time: the browser calls it
  directly (the faucet must allow the app's origin, `FAUCET_CORS_ORIGIN`).
- Otherwise the same origin's `/api`: the dev server proxies it to `FAUCET_URL` (default
  `http://localhost:8790`); in production a reverse proxy does
  (`services/ops/Caddyfile.example`).

```sh
VITE_FAUCET_URL=https://faucet.example.com npm run build   # static files in dist/
```

Wallets: Freighter on Testnet, or "Use a test key", which keeps a throwaway testnet key in
this browser's localStorage and funds it with Friendbot.

| Screen | Reads | Writes (signed by your wallet) |
|---|---|---|
| Borrow | your position, health, liquidation price | deposit TBILL, borrow tUSD, repay and withdraw all in one transaction |
| Lend | rates and utilization from the pool's reserve data | supply and withdraw tUSD |
| Issuer | TBILL flags and holders (Horizon), approvals of pool, desk, liquidator | none |
| Stress test | the recorded run in `deploy/e2e-run.json` | none |
| Get test funds | faucet limits | trustlines; the faucet signs the approval and the tokens |
