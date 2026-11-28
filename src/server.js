// VarsityPay API — Phase 2 core. Node built-ins only.
// Food orders, vendors, users. Money moves only through the Phase 1
// Soroban escrow on Stellar testnet; this API holds no money and no
// user's secret key.
//
// State machine (off-chain order status):
//   created -> accepted -> funded -> preparing -> ready -> dispatched -> completed
//   created|accepted -> rejected (vendor, before funding)
//   created|accepted|funded -> cancelled (buyer; escrow refund if funded)
//   funded -> refunded (admin, escrow refund)
// Escrow status on-chain: 0 Funded, 1 Released, 2 Refunded.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadStore, saveStore } from "./store.js";
import {
  checkTrustline, enableUsdcPaymentsPrompt, escrowCancelOrder,
  escrowConfirmDelivery, escrowCreateOrder, escrowGetOrder,
  escrowRefundOrder, isStellarAddress, usdcToStroops, stroopsToUsdc,
} from "./stellar.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
export const config = JSON.parse(readFileSync(join(rootDir, "config.json"), "utf8"));
if (process.env.VARSITYPAY_CONFIG) Object.assign(config, JSON.parse(process.env.VARSITYPAY_CONFIG));

const TRANSITIONS = {
  accept: { from: ["created"], to: "accepted", role: "vendor" },
  reject: { from: ["created", "accepted"], to: "rejected", role: "vendor" },
  fund: { from: ["accepted"], to: "funded", role: "buyer" },
  preparing: { from: ["funded"], to: "preparing", role: "vendor" },
  ready: { from: ["preparing"], to: "ready", role: "vendor" },
  dispatched: { from: ["ready"], to: "dispatched", role: "vendor" },
  confirm: { from: ["dispatched"], to: "completed", role: "buyer" },
  cancel: { from: ["created", "accepted", "funded"], to: "cancelled", role: "buyer" },
  refund: { from: ["funded"], to: "refunded", role: "admin" },
};

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function err(res, status, code, message) {
  send(res, status, { error: code, message });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (Buffer.concat(chunks).length > 1024 * 1024) throw new Error("body too large");
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw Object.assign(new Error("invalid JSON body"), { status: 400 }); }
}

function publicOrder(order) {
  return {
    ...order,
    total_usdc: stroopsToUsdc(order.total_stroops, config.asset_decimals),
  };
}

export function createApp(store) {
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

  route("GET", /^\/health$/, async (_req, res) => {
    send(res, 200, { ok: true, network: config.network, escrow_contract: config.escrow_contract, asset: config.asset_code, issuer: config.asset_issuer });
  });

  // ---- Users ----
  route("POST", /^\/users$/, async (req, res) => {
    const body = await readBody(req);
    if (!body.id || typeof body.id !== "string") return err(res, 400, "INVALID_ID", "id is required, a string like 'buyer-1'.");
    if (!body.name || typeof body.name !== "string") return err(res, 400, "INVALID_NAME", "name is required.");
    if (!["buyer", "vendor", "admin"].includes(body.role)) return err(res, 400, "INVALID_ROLE", "role must be buyer, vendor or admin.");
    if (!isStellarAddress(body.stellar_address)) return err(res, 400, "INVALID_STELLAR_ADDRESS", "stellar_address must be a 56-character Stellar address starting with G.");
    if (store.users[body.id]) return err(res, 409, "USER_EXISTS", `user ${body.id} already exists.`);
    const user = { id: body.id, name: body.name, role: body.role, stellar_address: body.stellar_address, menu: body.role === "vendor" ? [] : undefined, available: body.role === "vendor" ? true : undefined };
    store.users[body.id] = user;
    saveStore(store);
    send(res, 201, user);
  });

  route("GET", /^\/users\/([^/]+)$/, async (_req, res, [id]) => {
    const user = store.users[decodeURIComponent(id)];
    if (!user) return err(res, 404, "NOT_FOUND", `no user ${id}.`);
    send(res, 200, user);
  });

  // ---- Vendors: menu, availability, USDC readiness ----
  route("GET", /^\/vendors\/([^/]+)\/menu$/, async (_req, res, [id]) => {
    const vendor = store.users[decodeURIComponent(id)];
    if (!vendor || vendor.role !== "vendor") return err(res, 404, "NOT_FOUND", `no vendor ${id}.`);
    send(res, 200, { vendor_id: vendor.id, available: vendor.available, items: vendor.menu });
  });

  route("POST", /^\/vendors\/([^/]+)\/menu$/, async (req, res, [id]) => {
    const vendor = store.users[decodeURIComponent(id)];
    if (!vendor || vendor.role !== "vendor") return err(res, 404, "NOT_FOUND", `no vendor ${id}.`);
    const body = await readBody(req);
    if (!Array.isArray(body.items) || body.items.length === 0) return err(res, 400, "INVALID_MENU", "items must be a non-empty list.");
    for (const item of body.items) {
      if (!item.id || !item.name) return err(res, 400, "INVALID_MENU", "each menu item needs id and name.");
      try { usdcToStroops(item.price_usdc, config.asset_decimals); } catch (e) { return err(res, 400, "INVALID_PRICE", `menu item ${item.id}: ${e.message}`); }
    }
    vendor.menu = body.items.map((i) => ({ id: i.id, name: i.name, price_usdc: String(i.price_usdc), available: i.available !== false }));
    saveStore(store);
    send(res, 200, { vendor_id: vendor.id, available: vendor.available, items: vendor.menu });
  });

  route("POST", /^\/vendors\/([^/]+)\/availability$/, async (req, res, [id]) => {
    const vendor = store.users[decodeURIComponent(id)];
    if (!vendor || vendor.role !== "vendor") return err(res, 404, "NOT_FOUND", `no vendor ${id}.`);
    const body = await readBody(req);
    if (typeof body.available !== "boolean") return err(res, 400, "INVALID_AVAILABILITY", "available must be true or false.");
    vendor.available = body.available;
    saveStore(store);
    send(res, 200, { vendor_id: vendor.id, available: vendor.available });
  });

  // The trustline check. Live Horizon lookup, no cache. A vendor only
  // shows as USDC-ready when the trustline really exists.
  route("GET", /^\/vendors\/([^/]+)\/usdc-ready$/, async (_req, res, [id]) => {
    const vendor = store.users[decodeURIComponent(id)];
    if (!vendor || vendor.role !== "vendor") return err(res, 404, "NOT_FOUND", `no vendor ${id}.`);
    const check = await checkTrustline(config, vendor.stellar_address);
    const out = { vendor_id: vendor.id, stellar_address: vendor.stellar_address, usdc_ready: check.ready, trustline: check };
    if (!check.ready) out.enable_usdc_payments = enableUsdcPaymentsPrompt(config, vendor.stellar_address);
    send(res, 200, out);
  });

  route("GET", /^\/users\/([^/]+)\/usdc-ready$/, async (_req, res, [id]) => {
    const user = store.users[decodeURIComponent(id)];
    if (!user) return err(res, 404, "NOT_FOUND", `no user ${id}.`);
    const check = await checkTrustline(config, user.stellar_address);
    const out = { user_id: user.id, stellar_address: user.stellar_address, usdc_ready: check.ready, trustline: check };
    if (!check.ready) out.enable_usdc_payments = enableUsdcPaymentsPrompt(config, user.stellar_address);
    send(res, 200, out);
  });

  // ---- Orders ----
  route("POST", /^\/orders$/, async (req, res) => {
    const body = await readBody(req);
    const buyer = store.users[body.buyer_id];
    const vendor = store.users[body.vendor_id];
    if (!buyer || buyer.role !== "buyer") return err(res, 400, "INVALID_BUYER", "buyer_id must be a registered buyer.");
    if (!vendor || vendor.role !== "vendor") return err(res, 400, "INVALID_VENDOR", "vendor_id must be a registered vendor.");
    if (!vendor.available) return err(res, 409, "VENDOR_UNAVAILABLE", `vendor ${vendor.id} is not available right now.`);
    if (!Array.isArray(body.items) || body.items.length === 0) return err(res, 400, "INVALID_ITEMS", "items must be a non-empty list of {menu_item_id, qty}.");
    let total = 0n;
    const lines = [];
    for (const line of body.items) {
      const item = vendor.menu.find((m) => m.id === line.menu_item_id);
      if (!item) return err(res, 400, "INVALID_ITEM", `menu item ${line.menu_item_id} is not on vendor ${vendor.id}'s menu.`);
      if (!item.available) return err(res, 409, "ITEM_UNAVAILABLE", `menu item ${item.name} is not available right now.`);
      const qty = Number(line.qty);
      if (!Number.isInteger(qty) || qty < 1) return err(res, 400, "INVALID_QTY", `qty for ${item.id} must be a whole number of 1 or more.`);
      const price = usdcToStroops(item.price_usdc, config.asset_decimals);
      total += price * BigInt(qty);
      lines.push({ menu_item_id: item.id, name: item.name, price_usdc: item.price_usdc, qty });
    }
    if (total <= 0n) return err(res, 400, "INVALID_TOTAL", "order total must be positive.");

    // TRUSTLINE CHECK — MUST. Both sides, live, before any order exists.
    // The vendor must be able to receive USDC, the buyer must be able
    // to receive a refund. If either is missing, the order is blocked
    // here in plain words, never later at release time.
    const vendorCheck = await checkTrustline(config, vendor.stellar_address);
    if (!vendorCheck.ready) {
      return send(res, 409, {
        error: "TRUSTLINE_MISSING",
        message: `Vendor ${vendor.name} cannot receive USDC yet. They need to enable USDC payments first by adding a trustline to the USDC issuer from their own Stellar wallet, then the order can be placed.`,
        party: "vendor", vendor_id: vendor.id, stellar_address: vendor.stellar_address,
        trustline: vendorCheck, enable_usdc_payments: enableUsdcPaymentsPrompt(config, vendor.stellar_address),
      });
    }
    const buyerCheck = await checkTrustline(config, buyer.stellar_address);
    if (!buyerCheck.ready) {
      return send(res, 409, {
        error: "TRUSTLINE_MISSING",
        message: `Buyer ${buyer.name} cannot receive a USDC refund yet. They need to enable USDC payments first by adding a trustline to the USDC issuer from their own Stellar wallet, then the order can be placed.`,
        party: "buyer", buyer_id: buyer.id, stellar_address: buyer.stellar_address,
        trustline: buyerCheck, enable_usdc_payments: enableUsdcPaymentsPrompt(config, buyer.stellar_address),
      });
    }

    const id = store.nextEscrowOrderId++;
    const order = {
      id, buyer_id: buyer.id, vendor_id: vendor.id, items: lines,
      total_stroops: total.toString(), status: "created",
      escrow_contract: config.escrow_contract, escrow_status: null,
      escrow_tx: null, created_at: new Date().toISOString(),
    };
    store.orders[id] = order;
    saveStore(store);
    send(res, 201, publicOrder(order));
  });

  route("GET", /^\/orders\/(\d+)$/, async (_req, res, [id]) => {
    const order = store.orders[id];
    if (!order) return err(res, 404, "NOT_FOUND", `no order ${id}.`);
    send(res, 200, publicOrder(order));
  });

  route("GET", /^\/orders$/, async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let list = Object.values(store.orders);
    if (url.searchParams.get("buyer_id")) list = list.filter((o) => o.buyer_id === url.searchParams.get("buyer_id"));
    if (url.searchParams.get("vendor_id")) list = list.filter((o) => o.vendor_id === url.searchParams.get("vendor_id"));
    if (url.searchParams.get("status")) list = list.filter((o) => o.status === url.searchParams.get("status"));
    send(res, 200, list.map(publicOrder));
  });

  route("GET", /^\/orders\/(\d+)\/escrow$/, async (_req, res, [id]) => {
    const order = store.orders[id];
    if (!order) return err(res, 404, "NOT_FOUND", `no order ${id}.`);
    if (order.escrow_status === null) return send(res, 200, { order_id: order.id, escrow: null, message: "this order has not been funded on-chain yet." });
    const onChain = await escrowGetOrder(config, order.id);
    send(res, 200, { order_id: order.id, escrow: onChain, escrow_contract: config.escrow_contract });
  });

  // Order actions: accept, reject, fund, preparing, ready, dispatched,
  // confirm, cancel, refund. Each checks the state machine first, then
  // the caller role, then (for money moves) the on-chain escrow.
  route("POST", /^\/orders\/(\d+)\/(accept|reject|fund|preparing|ready|dispatched|confirm|cancel|refund)$/, async (req, res, [id, action]) => {
    const order = store.orders[id];
    if (!order) return err(res, 404, "NOT_FOUND", `no order ${id}.`);
    const t = TRANSITIONS[action];
    if (!t.from.includes(order.status)) {
      return err(res, 409, "INVALID_TRANSITION", `cannot ${action} an order in status '${order.status}'. Allowed from: ${t.from.join(", ")}.`);
    }
    const body = await readBody(req).catch(() => ({}));
    const caller = store.users[body.caller_id];
    if (!caller) return err(res, 400, "INVALID_CALLER", "caller_id must be a registered user.");
    const expected = action === "refund" ? store.users[body.caller_id]?.role === "admin" : true;
    if (!expected) return err(res, 403, "FORBIDDEN", "only the admin can refund an order.");
    const party = t.role === "vendor" ? order.vendor_id : t.role === "buyer" ? order.buyer_id : null;
    if (party && caller.id !== party) return err(res, 403, "FORBIDDEN", `only ${party} (${t.role}) can ${action} this order.`);
    if (action === "refund" && caller.role !== "admin") return err(res, 403, "FORBIDDEN", "only an admin can refund an order.");

    try {
      if (action === "fund") {
        // Re-check trustlines fresh at funding time; a trustline could
        // have been removed since the order was created.
        const vendor = store.users[order.vendor_id];
        const buyer = store.users[order.buyer_id];
        const vc = await checkTrustline(config, vendor.stellar_address);
        if (!vc.ready) return err(res, 409, "TRUSTLINE_MISSING", `Vendor ${vendor.name} cannot receive USDC yet. They need to enable USDC payments first.`);
        const bc = await checkTrustline(config, buyer.stellar_address);
        if (!bc.ready) return err(res, 409, "TRUSTLINE_MISSING", `Buyer ${buyer.name} cannot receive a USDC refund yet. They need to enable USDC payments first.`);
        const r = await escrowCreateOrder(config, order.id, buyer.stellar_address, vendor.stellar_address, order.total_stroops);
        order.escrow_status = 0; order.escrow_tx = r.txHash;
      } else if (action === "confirm") {
        const r = await escrowConfirmDelivery(config, order.id);
        order.escrow_status = 1; order.escrow_tx = r.txHash;
      } else if (action === "cancel" && order.status === "funded") {
        const r = await escrowCancelOrder(config, order.id);
        order.escrow_status = 2; order.escrow_tx = r.txHash;
      } else if (action === "refund") {
        const r = await escrowRefundOrder(config, order.id);
        order.escrow_status = 2; order.escrow_tx = r.txHash;
      }
    } catch (e) {
      return err(res, 502, "ESCROW_FAILED", `escrow call failed, order status unchanged (${order.status}): ${e.message}`);
    }
    order.status = t.to;
    saveStore(store);
    send(res, 200, publicOrder(order));
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.pattern);
        if (m) return await r.handler(req, res, m.slice(1));
      }
      return err(res, 404, "NOT_FOUND", `no route ${req.method} ${url.pathname}.`);
    } catch (e) {
      const status = e.status || 500;
      return err(res, status, "SERVER_ERROR", e.message);
    }
  });
  return server;
}
