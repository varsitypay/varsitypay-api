// Stellar helpers: Horizon trustline checks and Soroban escrow calls.
// The API never holds a user's secret key and never creates a trustline
// for anyone. Escrow calls are made with the stellar CLI using testnet
// identities supplied via STELLAR_IDENTITY_DIR (Phase 1 test accounts,
// testnet only). In production the buyer/vendor sign with their own
// wallets and the API only builds the call; the signing identities
// below exist solely so the testnet end-to-end flow can be exercised.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function usdcToStroops(amountUsdc, decimals = 7) {
  // Integer math only: "1.50" -> 15000000. Rejects anything that is not
  // an exact multiple of the smallest unit.
  const s = String(amountUsdc).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("amount must be a positive decimal number");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error("amount has more decimals than the token allows");
  const stroops = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals));
  if (stroops <= 0n) throw new Error("amount must be positive");
  return stroops;
}

export function stroopsToUsdc(stroops, decimals = 7) {
  const n = BigInt(stroops);
  const base = 10n ** BigInt(decimals);
  return `${n / base}.${String(n % base).padStart(decimals, "0")}`.replace(/0+$/, "").replace(/\.$/, ".0");
}

export function isStellarAddress(addr) {
  return typeof addr === "string" && /^G[A-Z0-9]{55}$/.test(addr);
}

// Live Horizon check: does this account hold a trustline to the
// configured USDC issuer? Returns { ready, accountFound, balance,
// limit, asset, issuer }. A missing account (404) is not ready.
export async function checkTrustline(config, stellarAddress) {
  const url = `${config.horizon_url}/accounts/${stellarAddress}`;
  let res;
  try {
    res = await fetch(url, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw new Error(`could not reach Horizon: ${err.message}`);
  }
  if (res.status === 404 || res.status === 400) {
    // 404: no such account. 400: Horizon rejects the account id
    // (e.g. a well-formed-looking address with a bad checksum).
    // Either way there is no trustline to find.
    return { ready: false, accountFound: false, balance: null, limit: null, asset: config.asset_code, issuer: config.asset_issuer };
  }
  if (!res.ok) throw new Error(`Horizon returned ${res.status}`);
  const account = await res.json();
  const line = (account.balances || []).find(
    (b) => b.asset_code === config.asset_code && b.asset_issuer === config.asset_issuer,
  );
  if (!line) {
    return { ready: false, accountFound: true, balance: null, limit: null, asset: config.asset_code, issuer: config.asset_issuer };
  }
  return { ready: true, accountFound: true, balance: line.balance, limit: line.limit, asset: config.asset_code, issuer: config.asset_issuer };
}

// The prompt the frontend shows when a vendor has no trustline.
// The vendor signs the ChangeTrust themselves, from their own wallet.
// The API never signs it and never asks for their secret.
export function enableUsdcPaymentsPrompt(config, stellarAddress) {
  return {
    title: "Enable USDC payments",
    message: "This account cannot receive USDC yet. Add a trustline to the USDC issuer from your own Stellar wallet, then come back and try again. The API cannot do this for you.",
    asset: config.asset_code,
    issuer: config.asset_issuer,
    operation: "ChangeTrust",
    stellarAddress,
    note: "A trustline needs a 0.5 XLM reserve in the account. On testnet, Friendbot gives free test XLM.",
  };
}

function stellarEnv() {
  const env = { ...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH}` };
  if (process.env.STELLAR_IDENTITY_DIR) env.STELLAR_CONFIG_HOME = process.env.STELLAR_IDENTITY_DIR;
  return env;
}

function extractTxHash(output) {
  const m = String(output).match(/\b[0-9a-f]{64}\b/);
  return m ? m[0] : null;
}

async function invoke(config, sourceIdentity, fn, args, send) {
  const cliArgs = [
    "contract", "invoke",
    "--id", config.escrow_contract,
    "--source-account", sourceIdentity,
    "--network", config.network,
    "--rpc-url", config.rpc_url,
    "--network-passphrase", config.network_passphrase,
  ];
  if (send) cliArgs.push("--send=yes");
  cliArgs.push("--", fn, ...args);
  let out;
  try {
    out = await execFileAsync("stellar", cliArgs, { env: stellarEnv(), timeout: 180000, maxBuffer: 1024 * 1024 });
  } catch (err) {
    const detail = [err.stdout, err.stderr, err.message].filter(Boolean).join("\n").slice(0, 2000);
    throw new Error(`stellar contract invoke ${fn} failed: ${detail}`);
  }
  return { stdout: out.stdout || "", stderr: out.stderr || "", txHash: extractTxHash(out.stdout || "") };
}

export async function escrowGetOrder(config, orderId) {
  const { stdout } = await invoke(config, "vp-buyer", "get_order", ["--order-id", String(orderId)], false);
  const jsonStart = stdout.indexOf("{");
  if (jsonStart === -1) throw new Error(`get_order returned no JSON: ${stdout.slice(0, 500)}`);
  const parsed = JSON.parse(stdout.slice(jsonStart));
  return { orderId, buyer: parsed.buyer, vendor: parsed.vendor, amount: parsed.amount, status: Number(parsed.status) };
}

export async function escrowCreateOrder(config, orderId, buyer, vendor, amountStroops) {
  const r = await invoke(config, "vp-buyer", "create_order", [
    "--order-id", String(orderId),
    "--buyer", buyer,
    "--vendor", vendor,
    "--amount", String(amountStroops),
  ], true);
  const onChain = await escrowGetOrder(config, orderId);
  if (onChain.status !== 0) throw new Error(`escrow order ${orderId} is not Funded after create (status ${onChain.status})`);
  return { ...r, onChain };
}

export async function escrowConfirmDelivery(config, orderId) {
  const r = await invoke(config, "vp-buyer", "confirm_delivery", ["--order-id", String(orderId)], true);
  const onChain = await escrowGetOrder(config, orderId);
  if (onChain.status !== 1) throw new Error(`escrow order ${orderId} is not Released after confirm (status ${onChain.status})`);
  return { ...r, onChain };
}

export async function escrowCancelOrder(config, orderId) {
  const r = await invoke(config, "vp-buyer", "cancel_order", ["--order-id", String(orderId)], true);
  const onChain = await escrowGetOrder(config, orderId);
  if (onChain.status !== 2) throw new Error(`escrow order ${orderId} is not Refunded after cancel (status ${onChain.status})`);
  return { ...r, onChain };
}

export async function escrowRefundOrder(config, orderId) {
  const r = await invoke(config, "vp-admin", "refund_order", ["--order-id", String(orderId)], true);
  const onChain = await escrowGetOrder(config, orderId);
  if (onChain.status !== 2) throw new Error(`escrow order ${orderId} is not Refunded after refund (status ${onChain.status})`);
  return { ...r, onChain };
}
