#!/usr/bin/env python3
"""Local dev server with live reload.

Serves the repo like `python3 -m http.server`, and reloads open pages
whenever a file in the repo changes (edits, new images, git pulls). If this
script itself changes, the server restarts and open pages reload once it's
back up.

Usage (from the repo root):
  python3 tools/dev-server.py [port=8000] [host=127.0.0.1]

Loopback only by default: the site is only reachable from this machine.
The reload hook is injected into HTML responses on the fly; nothing in
the repo is modified, so the deployed site never carries it.
"""
import os
import sys
import time
import threading
import subprocess
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
HOST = sys.argv[2] if len(sys.argv) > 2 else '127.0.0.1'
SKIP_DIRS = {'.git', 'node_modules', '__pycache__'}

RELOAD_JS = b"""<script>
(() => {  // dev-server live reload (injected, not part of the site)
  let boot = null;
  const es = new EventSource('/__reload');   // reconnects on its own after a restart
  es.addEventListener('hello', e => { if (boot && boot !== e.data) location.reload(); boot = e.data; });
  es.addEventListener('change', () => location.reload());
})();
</script>"""

version = 0
cond = threading.Condition()
BOOT = str(time.time())          # changes on every restart; pages compare it
SELF = os.path.abspath(__file__)


def snapshot():
    """Latest modification time across the repo (ignores .git etc)."""
    latest = 0.0
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if name == '.DS_Store':
                continue
            try:
                latest = max(latest, os.stat(os.path.join(dirpath, name)).st_mtime)
            except OSError:
                pass
    return latest


def watch():
    global version
    last = snapshot()
    me = os.stat(SELF).st_mtime
    while True:
        time.sleep(0.5)
        try:
            if os.stat(SELF).st_mtime != me:
                # the server code changed: start a fresh copy, then exit
                time.sleep(0.2)
                print('dev-server.py changed, restarting', flush=True)
                subprocess.Popen([sys.executable, SELF] + sys.argv[1:])
                os._exit(0)
        except OSError:
            pass
        now = snapshot()
        if now != last:
            last = now
            time.sleep(0.15)  # let a burst of writes settle
            with cond:
                version += 1
                cond.notify_all()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        # always fetch fresh files while developing
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def do_GET(self):
        if self.path == '/__reload':
            return self.stream_reloads()
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            path = os.path.join(path, 'index.html')
        if path.endswith('.html') and os.path.isfile(path):
            with open(path, 'rb') as f:
                body = f.read()
            i = body.rfind(b'</body>')
            body = body[:i] + RELOAD_JS + body[i:] if i != -1 else body + RELOAD_JS
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()

    def stream_reloads(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        with cond:
            seen = version
        try:
            self.wfile.write(f'event: hello\ndata: {BOOT}\n\n'.encode())
            self.wfile.flush()
            while True:
                with cond:
                    cond.wait(timeout=15)
                    current = version
                if current != seen:
                    seen = current
                    self.wfile.write(b'event: change\ndata: reload\n\n')
                else:
                    self.wfile.write(b': ping\n\n')  # keep the connection alive
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, fmt, *args):
        if '/__reload' not in (args[0] if args else ''):
            super().log_message(fmt, *args)


if __name__ == '__main__':
    threading.Thread(target=watch, daemon=True).start()
    ThreadingHTTPServer.allow_reuse_address = True
    for attempt in range(40):     # a restarting copy waits for the port to free up
        try:
            server = ThreadingHTTPServer((HOST, PORT), Handler)
            break
        except OSError:
            time.sleep(0.25)
    else:
        raise SystemExit(f'port {PORT} is busy')
    server.daemon_threads = True
    print(f'Serving {ROOT} at http://{HOST}:{PORT} (live reload on)', flush=True)
    server.serve_forever()
