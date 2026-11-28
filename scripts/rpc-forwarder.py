#!/usr/bin/env python3
"""Local forwarder for Stellar Soroban RPC.
The stellar CLI in this sandbox tries a direct TCP connection to the
RPC host and ignores the egress proxy, so it fails with Connect.
This forwarder listens on 127.0.0.1 and forwards JSON-RPC POSTs to
https://soroban-testnet.stellar.org by shelling out to curl, which
uses the egress proxy correctly. Point the CLI at it with:
  --rpc-url http://127.0.0.1:8765
Testnet only. No keys, no secrets, it only relays RPC calls.
"""
import json, subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = "https://soroban-testnet.stellar.org"

class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(n)
        try:
            out = subprocess.run(
                ["curl", "-s", "-m", "120", UPSTREAM, "-X", "POST",
                 "-H", "Content-Type: application/json",
                 "-d", "@-"],
                input=body, capture_output=True, timeout=130,
            ).stdout
            if not out:
                raise RuntimeError("empty upstream response")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
        except Exception as e:
            msg = json.dumps({"error": str(e)}).encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
    def log_message(self, *a):
        pass

if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8765), H).serve_forever()
