// VarsityPay API tests. Run: npm test (unit + API, no on-chain moves)
// Live end-to-end (real testnet escrow): npm run test:live
// Live tests need STELLAR_IDENTITY_DIR pointing at the Phase 1 test
// identities (contracts/.stellar-testnet) and the RPC forwarder.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTrustline, usdcToStroops, stroopsToUsdc } from "../src/stellar.js";
import { config } from "../src/server.js";

const API = "http://127.0.0.1:3199";
const BUYER_ADDR = "GDIQGWWUGKFRHU4C7SLONQIE6NDD43CVDR6JLRN4JEZKNR6RX3I2HEEH";
const VENDOR_ADDR = "GDXPOU3QWTNIXFL5ICJDPW5PB3WZJSJCUFI4VAJNIBRRHH347WFIJOXT";
const ADMIN_ADDR = "GBKMYWBULK5WVQ6VUNOYHYRZLHN2AKW7BOZZUZQ6OKSUILLRKJRMKRDM";
const NO_TRUSTLINE_ADDR = "G" + "A".repeat(55); // well-formed, no account on testnet

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function horizonBalance(addr) {
  const res = await fetch(`${config.horizon_url}/accounts/${addr}`);
  const account = await res.json();
  const line = (account.balances || []).find(
    (b) => b.asset_code === "USDC" && b.asset_issuer === config.asset_issuer,
  );
  return line ? line.balance : null;
}

let server;
test.before(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "varsitypay-api-test-"));
  server = spawn("node", ["src/index.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: "3199",
      VARSITYPAY_DATA_DIR: dataDir,
      STELLAR_IDENTITY_DIR: process.env.STELLAR_IDENTITY_DIR
        || new URL("../../contracts/.stellar-testnet", import.meta.url).pathname,
    },
    stdio: "pipe",
  });
  server.stdout.on("data", () => {});
  server.stderr.on("data", () => {});
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(API + "/health");
      if (res.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("API did not come up");
});

test.after(() => { server.kill(); });

test("amount conversion is exact integer math", () => {
  assert.equal(usdcToStroops("1.50").toString(), "15000000");
  assert.equal(usdcToStroops("10").toString(), "100000000");
  assert.equal(stroopsToUsdc("100000000"), "10.0");
  assert.throws(() => usdcToStroops("0.00000001"), /more decimals/);
  assert.throws(() => usdcToStroops("0"), /positive/);
  assert.throws(() => usdcToStroops("-5"), /positive decimal/);
});

test("trustline check: live Horizon, vendor and buyer ready, unknown account not ready", async () => {
  const vendor = await checkTrustline(config, VENDOR_ADDR);
  assert.equal(vendor.ready, true);
  assert.equal(vendor.asset, "USDC");
  const buyer = await checkTrustline(config, BUYER_ADDR);
  assert.equal(buyer.ready, true);
  const ghost = await checkTrustline(config, NO_TRUSTLINE_ADDR);
  assert.equal(ghost.ready, false);
  assert.equal(ghost.accountFound, false);
});

test("users: create, validate, fetch", async () => {
  const bad = await api("/users", { method: "POST", body: { id: "x", name: "X", role: "buyer", stellar_address: "not-an-address" } });
  assert.equal(bad.status, 400);
  const buyer = await api("/users", { method: "POST", body: { id: "buyer-1", name: "Test Buyer", role: "buyer", stellar_address: BUYER_ADDR } });
  assert.equal(buyer.status, 201);
  const vendor = await api("/users", { method: "POST", body: { id: "vendor-1", name: "Mama Test", role: "vendor", stellar_address: VENDOR_ADDR } });
  assert.equal(vendor.status, 201);
  const admin = await api("/users", { method: "POST", body: { id: "admin-1", name: "VP Admin", role: "admin", stellar_address: ADMIN_ADDR } });
  assert.equal(admin.status, 201);
  const dup = await api("/users", { method: "POST", body: { id: "buyer-1", name: "Again", role: "buyer", stellar_address: BUYER_ADDR } });
  assert.equal(dup.status, 409);
});

test("vendor menu and availability", async () => {
  const set = await api("/vendors/vendor-1/menu", { method: "POST", body: { items: [{ id: "plate-1", name: "Afang soup", price_usdc: "1.50" }, { id: "plate-2", name: "Jollof rice", price_usdc: "1.00" }] } });
  assert.equal(set.status, 200);
  assert.equal(set.data.items.length, 2);
  const badPrice = await api("/vendors/vendor-1/menu", { method: "POST", body: { items: [{ id: "x", name: "Bad", price_usdc: "free" }] } });
  assert.equal(badPrice.status, 400);
  const off = await api("/vendors/vendor-1/availability", { method: "POST", body: { available: false } });
  assert.equal(off.data.available, false);
  const blocked = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-1", qty: 1 }] } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error, "VENDOR_UNAVAILABLE");
  await api("/vendors/vendor-1/availability", { method: "POST", body: { available: true } });
});

test("vendor usdc-ready endpoint shows the badge, not a guess", async () => {
  const ready = await api("/vendors/vendor-1/usdc-ready");
  assert.equal(ready.status, 200);
  assert.equal(ready.data.usdc_ready, true);
  assert.equal(ready.data.trustline.asset, "USDC");
  assert.equal(ready.data.enable_usdc_payments, undefined);
});

test("order creation is BLOCKED when the vendor has no USDC trustline", async () => {
  await api("/users", { method: "POST", body: { id: "vendor-ghost", name: "Ghost Vendor", role: "vendor", stellar_address: NO_TRUSTLINE_ADDR } });
  await api("/vendors/vendor-ghost/menu", { method: "POST", body: { items: [{ id: "g1", name: "Ghost plate", price_usdc: "1.00" }] } });
  const blocked = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-ghost", items: [{ menu_item_id: "g1", qty: 1 }] } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error, "TRUSTLINE_MISSING");
  assert.equal(blocked.data.party, "vendor");
  assert.match(blocked.data.message, /cannot receive USDC yet/);
  assert.equal(blocked.data.enable_usdc_payments.operation, "ChangeTrust");
  assert.equal(blocked.data.enable_usdc_payments.issuer, config.asset_issuer);
});

test("order creation is BLOCKED when the buyer has no USDC trustline", async () => {
  await api("/users", { method: "POST", body: { id: "buyer-ghost", name: "Ghost Buyer", role: "buyer", stellar_address: NO_TRUSTLINE_ADDR } });
  const blocked = await api("/orders", { method: "POST", body: { buyer_id: "buyer-ghost", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-1", qty: 1 }] } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error, "TRUSTLINE_MISSING");
  assert.equal(blocked.data.party, "buyer");
});

test("order creation totals are computed server-side from the menu", async () => {
  const order = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-1", qty: 2 }] } });
  assert.equal(order.status, 201);
  assert.equal(order.data.total_usdc, "3.0");
  assert.equal(order.data.total_stroops, "30000000");
  assert.equal(order.data.status, "created");
  const badItem = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "nope", qty: 1 }] } });
  assert.equal(badItem.status, 400);
});

test("invalid transitions and wrong callers are blocked", async () => {
  const order = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-2", qty: 1 }] } });
  const id = order.data.id;
  const earlyConfirm = await api(`/orders/${id}/confirm`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(earlyConfirm.status, 409);
  const wrongAccepter = await api(`/orders/${id}/accept`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(wrongAccepter.status, 403);
  const ok = await api(`/orders/${id}/accept`, { method: "POST", body: { caller_id: "vendor-1" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, "accepted");
});

test("vendor reject ends an order before funding, no escrow involved", async () => {
  const order = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-2", qty: 1 }] } });
  const id = order.data.id;
  const rejected = await api(`/orders/${id}/reject`, { method: "POST", body: { caller_id: "vendor-1" } });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.data.status, "rejected");
  assert.equal(rejected.data.escrow_status, null);
  const dead = await api(`/orders/${id}/accept`, { method: "POST", body: { caller_id: "vendor-1" } });
  assert.equal(dead.status, 409);
});

// ---- Live end-to-end on Stellar testnet (real escrow, real test USDC) ----
const LIVE = process.env.RUN_LIVE === "1";

test("LIVE: full order flow, fund then confirm, vendor is paid on-chain", { timeout: 300000, skip: !LIVE }, async () => {
  const vendorBefore = await horizonBalance(VENDOR_ADDR);
  const order = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-2", qty: 1 }] } });
  assert.equal(order.status, 201);
  const id = order.data.id;
  assert.equal(order.data.total_usdc, "1.0");
  for (const [action, caller, want] of [
    ["accept", "vendor-1", "accepted"],
    ["fund", "buyer-1", "funded"],
    ["preparing", "vendor-1", "preparing"],
    ["ready", "vendor-1", "ready"],
    ["dispatched", "vendor-1", "dispatched"],
  ]) {
    const r = await api(`/orders/${id}/${action}`, { method: "POST", body: { caller_id: caller } });
    assert.equal(r.status, 200, `${action} failed: ${JSON.stringify(r.data)}`);
    assert.equal(r.data.status, want);
  }
  const escrowFunded = await api(`/orders/${id}/escrow`);
  assert.equal(escrowFunded.data.escrow.status, 0);
  const done = await api(`/orders/${id}/confirm`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(done.status, 200);
  assert.equal(done.data.status, "completed");
  assert.equal(done.data.escrow_status, 1);
  const escrowDone = await api(`/orders/${id}/escrow`);
  assert.equal(escrowDone.data.escrow.status, 1);
  const vendorAfter = await horizonBalance(VENDOR_ADDR);
  const paid = (parseFloat(vendorAfter) - parseFloat(vendorBefore)).toFixed(7);
  assert.equal(paid, "1.0000000", `vendor balance moved ${paid}, expected 1 USDC`);
});

test("LIVE: buyer cancel after funding refunds on-chain", { timeout: 300000, skip: !LIVE }, async () => {
  const buyerBefore = await horizonBalance(BUYER_ADDR);
  const order = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-2", qty: 2 }] } });
  const id = order.data.id;
  assert.equal(order.data.total_usdc, "2.0");
  await api(`/orders/${id}/accept`, { method: "POST", body: { caller_id: "vendor-1" } });
  const funded = await api(`/orders/${id}/fund`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(funded.status, 200);
  assert.equal(funded.data.escrow_status, 0);
  const cancelled = await api(`/orders/${id}/cancel`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.status, "cancelled");
  assert.equal(cancelled.data.escrow_status, 2);
  const escrow = await api(`/orders/${id}/escrow`);
  assert.equal(escrow.data.escrow.status, 2);
  const buyerAfter = await horizonBalance(BUYER_ADDR);
  const diff = (parseFloat(buyerAfter) - parseFloat(buyerBefore)).toFixed(7);
  assert.equal(diff, "0.0000000", `buyer balance moved ${diff}, expected 0 after fund+refund`);
});

test("LIVE: admin refund after funding refunds on-chain", { timeout: 300000, skip: !LIVE }, async () => {
  const order = await api("/orders", { method: "POST", body: { buyer_id: "buyer-1", vendor_id: "vendor-1", items: [{ menu_item_id: "plate-2", qty: 1 }] } });
  const id = order.data.id;
  await api(`/orders/${id}/accept`, { method: "POST", body: { caller_id: "vendor-1" } });
  const funded = await api(`/orders/${id}/fund`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(funded.status, 200);
  const buyerRefund = await api(`/orders/${id}/refund`, { method: "POST", body: { caller_id: "buyer-1" } });
  assert.equal(buyerRefund.status, 403, "only the admin may refund");
  const refunded = await api(`/orders/${id}/refund`, { method: "POST", body: { caller_id: "admin-1" } });
  assert.equal(refunded.status, 200, `refund failed: ${JSON.stringify(refunded.data)}`);
  assert.equal(refunded.data.status, "refunded");
  assert.equal(refunded.data.escrow_status, 2);
  const escrow = await api(`/orders/${id}/escrow`);
  assert.equal(escrow.data.escrow.status, 2);
});
