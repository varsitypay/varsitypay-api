// Entry point. Starts the local Soroban RPC forwarder first (the
// stellar CLI in this sandbox ignores the egress proxy; see
// scripts/rpc-forwarder.py), then the API server.
// On a normal machine with direct internet, set RPC_URL to the real
// Soroban RPC endpoint and VARSITYPAY_NO_FORWARDER=1.
import { spawn } from "node:child_process";
import { loadStore } from "./store.js";
import { createApp, config } from "./server.js";

async function rpcUp(url) {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }), signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch { return false; }
}

async function ensureForwarder() {
  if (process.env.VARSITYPAY_NO_FORWARDER === "1") return;
  if (await rpcUp(config.rpc_url)) return;
  const child = spawn("python3", ["scripts/rpc-forwarder.py"], { cwd: new URL("..", import.meta.url).pathname, detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await rpcUp(config.rpc_url)) return;
  }
  throw new Error("RPC forwarder did not come up on " + config.rpc_url);
}

const store = loadStore();
await ensureForwarder();
const server = createApp(store);
const port = Number(process.env.PORT || config.port);
server.listen(port, () => {
  console.log(JSON.stringify({ ok: true, service: "varsitypay-api", port, network: config.network, escrow_contract: config.escrow_contract }));
});
