#!/usr/bin/env python3
"""
Pipeline board — local helper
=============================
Serves pipeline-board.html and reads/writes pipeline.json, so the board works in
ANY browser (Firefox, Safari, Chrome, Edge). Nothing leaves your machine: it only
listens on 127.0.0.1 (localhost).

USE
---
1. Keep this file next to pipeline-board.html, inside your Google Drive folder.
2. Open a terminal in that folder and run:   python3 server.py
3. It opens http://localhost:8000 in your default browser. That's it.
4. pipeline.json is created in this folder and synced by Drive to your other PC.
   On the other PC, run this same script from the synced folder.

Stop the helper with Ctrl+C. Your data stays in pipeline.json.

No pip installs. Needs Python 3.7+ (pre-installed on most Macs/Linux; on Windows
get it from python.org and tick "Add Python to PATH").
"""

import http.server
import socketserver
import json
import os
import sys
import tempfile
import threading
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
HTML = "public/index.html"  # board now lives in public/ (URL path)
HTML_FILE = os.path.join(HERE, "public", "index.html")
DATA = os.path.join(HERE, "pipeline.json")
LOCK = threading.Lock()
PORT = int(os.environ.get("PORT", sys.argv[1] if len(sys.argv) > 1 else 8000))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=HERE, **kwargs)

    # quieter logs
    def log_message(self, fmt, *args):
        if "/api/" in (self.path or ""):
            return
        sys.stderr.write("  %s\n" % (fmt % args))

    def _json(self, code, payload):
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/api/leads":
            with LOCK:
                if os.path.exists(DATA):
                    with open(DATA, "rb") as f:
                        data = f.read().strip() or b"[]"
                else:
                    data = b"[]"
            return self._json(200, data)
        if path == "/":
            self.path = "/" + HTML
        return super().do_GET()

    def do_PUT(self):
        if self.path.split("?")[0] != "/api/leads":
            return self.send_error(405, "Method not allowed")
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length else b"[]"
        try:
            parsed = json.loads(body)
            if not isinstance(parsed, list):
                raise ValueError("expected a list of leads")
        except Exception as e:
            return self._json(400, {"error": "Invalid JSON: %s" % e})
        with LOCK:
            # atomic write (temp file in same dir, then replace) — safe for Drive sync
            fd, tmp = tempfile.mkstemp(dir=HERE, prefix=".pipeline_", suffix=".tmp")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(json.dumps(parsed, indent=2, ensure_ascii=False).encode("utf-8"))
                os.replace(tmp, DATA)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
        return self._json(200, {"ok": True, "count": len(parsed)})

    do_POST = do_PUT


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    if not os.path.exists(HTML_FILE):
        print("!  Could not find %s next to this script." % HTML)
        print("   Make sure public/index.html exists, then run again.")
        sys.exit(1)

    port = PORT
    for _ in range(20):  # find a free port if 8000 is busy
        try:
            httpd = Server(("127.0.0.1", port), Handler)
            break
        except OSError:
            port += 1
    else:
        print("!  Couldn't find a free port near %d." % PORT)
        sys.exit(1)

    url = "http://localhost:%d/" % port
    print("\n  Pipeline board is running.")
    print("  Open:   %s" % url)
    print("  Data:   %s" % DATA)
    print("  (Listening on localhost only — nothing is exposed to the network.)")
    print("  Press Ctrl+C to stop.\n")
    threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  Stopped. Your data is saved in pipeline.json.")
        httpd.shutdown()


if __name__ == "__main__":
    main()
