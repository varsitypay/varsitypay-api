# VarsityPay API — Phase 2: Food Orders, Vendors, Users

Phase 2 of the VarsityPay core, api second. One repo at a time:
contracts, then api, then web. This folder is the `varsitypay-api`
repo content. Do NOT push to GitHub from here — build locally only.

## What it is

A backend API (Node.js, built-ins only, no npm dependencies) for
food orders on the UNIUYO campus marketplace. Users, vendor menus and
availability, order creation and the full order status flow:
created → accepted → funded → preparing → ready → dispatched →
completed, with vendor reject, buyer cancel and admin refund.

Money moves only through the Phase 1 Soroban escrow contract on
Stellar testnet. This API holds no money and no user's secret key.

## USDC trustline check — MUST

USDC is an issued asset: an account must hold a trustline to the
issuer before it can receive USDC. Phase 1 found this the hard way —
the first live release failed until the vendor added a trustline.

- Before any order is created, the API checks the vendor's AND the
  buyer's Stellar account live on Horizon for a USDC trustline to the
  configured issuer. If either is missing, order creation is blocked
  with `409 TRUSTLINE_MISSING` and a plain-words message saying who
  needs to enable USDC payments and how.
- The same check runs again at funding time, in case a trustline was
  removed after the order was created.
- `GET /vendors/:id/usdc-ready` (and `/users/:id/usdc-ready`) shows
  whether an account is USDC-ready. It only returns true when the
  trustline really exists on Horizon — no cache, no guess.
- When a trustline is missing, the response includes an
  `enable_usdc_payments` prompt: the vendor/buyer signs a ChangeTrust
  transaction from their OWN wallet. The API never creates a
  trustline for someone else and never asks for their secret.
  A trustline needs a 0.5 XLM reserve (free on testnet via Friendbot).

## Signing — read this before assuming the API signs for users

The escrow contract requires the buyer's signature to create/fund and
confirm, and the admin's signature to refund. In production the
buyer/admin sign with their own wallets and the API only builds the
call. For this testnet core, so the end-to-end flow can actually be
exercised, the API invokes the escrow with the stellar CLI using the
Phase 1 test identities (`STELLAR_IDENTITY_DIR`, testnet only,
`vp-buyer` for buyer actions, `vp-admin` for refunds). The API still
checks that the caller in the request is the order's recorded
buyer/vendor/admin before invoking. There is no password/session auth
yet — caller identity is the recorded user id, and that is a known
limit to fix before any real users touch this.

## Run it

```sh
npm start
# listens on port 3100 (config.json, or PORT env)
# needs STELLAR_IDENTITY_DIR for any escrow call, e.g.
#   STELLAR_IDENTITY_DIR=../contracts/.stellar-testnet
# The server starts scripts/rpc-forwarder.py itself if the local
# Soroban RPC is not already up (sandbox workaround: the stellar CLI
# ignores the egress proxy). On a normal machine set
# VARSITYPAY_NO_FORWARDER=1 and point config.rpc_url at the real RPC.
```

## Config

`config.json` (testnet): escrow contract
`CCAUF75IDUZRKZNJATBL3AYPIT3C5JXXB3NH4NMXAUZYYXFZTXVLQSKK`,
test USDC token contract
`CC2TKN3UYLICLVYJ7HB5NGT4A6VKXF7DSVYBGSCKH23TWVZWMSUI5YU4`,
issuer
`GBKMYWBULK5WVQ6VUNOYHYRZLHN2AKW7BOZZUZQ6OKSUILLRKJRMKRDM`
(test asset only, NOT Circle USDC). Mainnet Circle USDC is a config
change later, not a code change.

## Endpoints

| Method | Path | What it does |
|---|---|---|
| GET | /health | ok, network, escrow contract, asset, issuer |
| POST | /users | create a buyer, vendor or admin (stellar_address required) |
| GET | /users/:id | one user |
| GET | /vendors/:id/menu | vendor menu + availability |
| POST | /vendors/:id/menu | set the menu (prices in USDC, e.g. "1.50") |
| POST | /vendors/:id/availability | set available true/false |
| GET | /vendors/:id/usdc-ready | live trustline check + enable prompt if missing |
| GET | /users/:id/usdc-ready | same, for any user (buyer refund check) |
| POST | /orders | create an order (trustline checks MUST pass; total computed server-side from the menu) |
| GET | /orders | list, filter by buyer_id, vendor_id, status |
| GET | /orders/:id | one order |
| GET | /orders/:id/escrow | live on-chain escrow state for the order |
| POST | /orders/:id/accept | vendor accepts (created → accepted) |
| POST | /orders/:id/reject | vendor rejects before funding |
| POST | /orders/:id/fund | buyer funds the escrow on-chain (accepted → funded) |
| POST | /orders/:id/preparing | vendor (funded → preparing) |
| POST | /orders/:id/ready | vendor (preparing → ready) |
| POST | /orders/:id/dispatched | vendor (ready → dispatched) |
| POST | /orders/:id/confirm | buyer confirms delivery, escrow releases to vendor (dispatched → completed) |
| POST | /orders/:id/cancel | buyer cancels (escrow refund if funded) |
| POST | /orders/:id/refund | admin refunds a funded order on-chain |

Every action takes `{ "caller_id": "<user id>" }` and checks the
caller is the order's buyer/vendor/admin for that action. Wrong
caller → 403, wrong state → 409.

## Tests

```sh
npm test          # API + trustline checks, no on-chain money moves
npm run test:live # everything above, plus real testnet escrow flows
```

Live tests use the Phase 1 test accounts (buyer 90.00001 test USDC,
vendor 10 test USDC at the start of Phase 2) and tiny amounts
(1–2 test USDC). They verify balances move on Horizon, not just in
the API's own store.

## Test results

28 Nov 2026, `npm test` then `npm run test:live`: **13 passed, 0 failed**
(10 API/trustline tests + 3 live testnet end-to-end tests, 64 seconds).

- Trustline check live on Horizon: vendor and buyer ready, unknown
  account not ready.
- Order creation blocked with `409 TRUSTLINE_MISSING` when the vendor
  has no trustline, and when the buyer has none. Both responses carry
  the plain-words message and the `enable_usdc_payments` ChangeTrust
  prompt. One bug found and fixed during testing: Horizon returns 400
  (not 404) for a checksum-invalid address, and the check now treats
  that as not-ready instead of throwing.
- Order totals computed server-side from the menu (2 x 1.50 USDC =
  3.00 USDC = 30,000,000 stroops). Invalid transitions and wrong
  callers blocked (403/409). Vendor reject before funding ends an
  order with no escrow involved.
- LIVE, escrow order 2004: 1 USDC, created → accepted → funded →
  preparing → ready → dispatched → confirmed, escrow status 1
  Released, vendor balance 10 → 11 test USDC on Horizon.
- LIVE, escrow order 2005: 2 USDC, funded then buyer-cancelled,
  escrow status 2 Refunded, buyer balance unchanged after fund+refund.
- LIVE, escrow order 2006: 1 USDC, funded then admin-refunded
  (buyer refund attempt correctly got 403 first), escrow status 2.
- Final balances verified independently on Horizon after the run:
  buyer 89.00001 test USDC (was 90.00001, paid 1 to the vendor, the
  2 + 1 USDC test orders refunded in full), vendor 11.00000, which
  reconciles exactly with the three live orders.

## Files

- `src/server.js` — routes, validation, order state machine
- `src/stellar.js` — Horizon trustline checks, escrow calls
- `src/store.js` — file-backed store (`data/store.json`)
- `src/index.js` — entry point
- `scripts/rpc-forwarder.py` — local Soroban RPC forwarder
- `test/test.js` — tests
- `config.json`, `package.json`, `AGENTS.md`
