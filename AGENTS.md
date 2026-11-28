# Agent instructions

VarsityPay backend API (Phase 2). Node.js, built-ins only, no npm
dependencies. Run with `npm start`, test with `npm test`, live
testnet tests with `npm run test:live`.

## Layout

- `src/index.js` — entry point, starts the RPC forwarder then the server
- `src/server.js` — HTTP routes, validation, order state machine
- `src/stellar.js` — Horizon trustline checks, Soroban escrow calls
- `src/store.js` — file-backed store (`data/store.json`, gitignored)
- `config.json` — testnet config (escrow contract, USDC token, issuer)
- `scripts/rpc-forwarder.py` — local Soroban RPC forwarder (sandbox workaround, copied from Phase 1)
- `test/test.js` — API tests + live testnet end-to-end (gated by RUN_LIVE=1)

## Rules

- Money moves only through the Phase 1 escrow contract on Stellar
  testnet. This API holds no money and no user's secret key.
- The trustline check is a MUST: check vendor and buyer trustlines
  live on Horizon before creating an order and again before funding.
  Never create a trustline for someone else.
- Amounts are integer stroops (USDC has 7 decimals). Never use
  floating point for money.
- Testnet identities come from `STELLAR_IDENTITY_DIR` (Phase 1 test
  accounts). Never commit secrets; `data/` is gitignored.
