// File-backed store. Node built-ins only, no database dependency.
// This is the testnet core store. A production deployment swaps this
// module for Postgres/Supabase with the same interface; nothing else
// in the API reads the data file directly.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.env.VARSITYPAY_DATA_DIR
  || join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const file = join(dir, "store.json");

function blank() {
  return { users: {}, orders: {}, nextEscrowOrderId: 2001 };
}

export function loadStore() {
  if (!existsSync(file)) return blank();
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return { ...blank(), ...data };
  } catch {
    return blank();
  }
}

export function saveStore(store) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(store, null, 2) + "\n", "utf8");
}

export function resetStore() {
  const store = blank();
  saveStore(store);
  return store;
}
