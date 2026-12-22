#!/usr/bin/env python3
"""Minimal fake OpenAI-compatible /chat/completions server for tests.

Usage: [FAKE_DELAY=seconds] fake_openai.py PORT LOGFILE [REQUIRED_TOKEN]
Each request is appended to LOGFILE as one JSON line:
  {"path", "auth", "content_type", "body"}
"""
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(sys.argv[1])
LOG = sys.argv[2]
TOKEN = sys.argv[3] if len(sys.argv) > 3 else None
DELAY = float(os.environ.get("FAKE_DELAY", "0"))  # seconds before answering a POST


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        auth = self.headers.get("Authorization")
        if not self.path.endswith("/models"):
            return self._send(404, {"error": {"message": "not found: " + self.path}})
        if TOKEN and auth != "Bearer " + TOKEN:
            return self._send(401, {"error": {"message": "Invalid API key"}})
        self._send(200, {"object": "list", "data": [
            {"id": "text-only-model", "object": "model"},
            {"id": "vision-test", "object": "model"},
        ]})

    def do_POST(self):
        if DELAY:
            time.sleep(DELAY)
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length).decode()
        auth = self.headers.get("Authorization")
        with open(LOG, "a") as f:
            f.write(json.dumps({
                "path": self.path,
                "auth": auth,
                "content_type": self.headers.get("Content-Type"),
                "body": raw,
            }) + "\n")
        if not self.path.endswith("/chat/completions"):
            return self._send(404, {"error": {"message": "not found: " + self.path}})
        if TOKEN and auth != "Bearer " + TOKEN:
            return self._send(401, {"error": {"message": "Invalid API key"}})
        body = json.loads(raw)
        parts = body["messages"][0]["content"]
        url = [p for p in parts if p["type"] == "image_url"][0]["image_url"]["url"]
        mime = url.split(";")[0][5:]
        self._send(200, {
            "choices": [{"message": {"role": "assistant",
                                     "content": '"A red square (%s, %d base64 chars, model %s)."' % (mime, len(url), body["model"])}}]
        })


HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
