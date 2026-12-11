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

Edit mode (an Edit button on the page) lets you change text, reorder
images and drop in replacement media, then writes the changes back to
index.html. It only exists on a loopback bind, and its write endpoints
refuse any request not sent by a page from this server (Host and Origin
must both name it), so other sites and DNS-rebound names can't use it.
See tools/edit_store.py and tools/edit-mode.js.
"""
import json
import os
import sys
import time
import threading
import subprocess
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import edit_store  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
HOST = sys.argv[2] if len(sys.argv) > 2 else '127.0.0.1'
SKIP_DIRS = {'.git', 'node_modules', '__pycache__'}

RELOAD_JS = b"""<script>
(() => {  // dev-server live reload (injected, not part of the site)
  let boot = null;
  const es = new EventSource('/__reload');   // reconnects on its own after a restart
  es.addEventListener('hello', e => { if (boot && boot !== e.data) location.reload(); boot = e.data; });
  // edit mode holds reloads so unsaved edits aren't lost
  es.addEventListener('change', () => { if (window.__editHold) window.__editHold(); else location.reload(); });
})();
</script>"""

version = 0
cond = threading.Condition()
BOOT = str(time.time())          # changes on every restart; pages compare it
SELF = os.path.abspath(__file__)
WATCH_SELF = [SELF, os.path.join(os.path.dirname(SELF), 'edit_store.py')]
LOOPBACK = {'127.0.0.1', 'localhost', '::1'}
EDITABLE = HOST in LOOPBACK          # never offer edit mode on a wider bind
INDEX = os.path.join(ROOT, 'index.html')
PROGRESS = {}                        # upload job id -> {'phase', 'frac'} (edit mode)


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
    me = [os.stat(f).st_mtime for f in WATCH_SELF]
    while True:
        time.sleep(0.5)
        try:
            if [os.stat(f).st_mtime for f in WATCH_SELF] != me:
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
        if self.path.startswith('/__edit/progress?job=') and EDITABLE:
            if not self._same_host():
                return self._json(403, {'error': 'not this server'})
            job = self.path.split('=', 1)[1]
            return self._json(200, PROGRESS.get(job, {'phase': 'Waiting', 'frac': None}))
        if self.path == '/__edit/edit.js' and EDITABLE:
            with open(os.path.join(ROOT, 'tools', 'edit-mode.js'), 'rb') as f:
                body = f.read()
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            path = os.path.join(path, 'index.html')
        if path.endswith('.html') and os.path.isfile(path):
            with open(path, 'rb') as f:
                body = f.read()
            inject = RELOAD_JS
            if EDITABLE and os.path.abspath(path) == INDEX:
                inject += edit_store.config_script(body)
                body = edit_store.annotate(body.decode('utf-8')).encode('utf-8')
            i = body.rfind(b'</body>')
            body = body[:i] + inject + body[i:] if i != -1 else body + inject
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()

    # ---- edit mode writes -------------------------------------------------
    def _same_host(self):
        host = self.headers.get('Host', '')
        return host in {f'{h}:{PORT}' for h in ('127.0.0.1', 'localhost', '[::1]')}

    def _same_origin(self):
        """Only this server's own page may write: the Host header must name
        this loopback server (defeats DNS rebinding) and Origin must match it
        (defeats other sites posting here). The JSON / octet-stream content
        types also force a CORS preflight, which this server never answers."""
        host = self.headers.get('Host', '')
        allowed = {f'{h}:{PORT}' for h in ('127.0.0.1', 'localhost', '[::1]')}
        return EDITABLE and host in allowed and self.headers.get('Origin') == f'http://{host}'

    def _json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path not in ('/__edit/save', '/__edit/upload'):
            return self._json(404, {'error': 'not found'})
        if not self._same_origin():
            return self._json(403, {'error': 'edit mode only accepts requests from its own page on loopback'})
        ctype = self.headers.get('Content-Type', '').split(';')[0].strip()
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            return self._json(400, {'error': 'bad length'})
        try:
            if self.path == '/__edit/save':
                if ctype != 'application/json' or not 0 < length <= 5_000_000:
                    return self._json(400, {'error': 'expected a JSON body'})
                payload = json.loads(self.rfile.read(length))
                edit_store.apply(ROOT, INDEX, payload)
                print(f'edit mode: saved {len(payload.get("ops", []))} change(s) to index.html', flush=True)
                return self._json(200, {'ok': True})
            if ctype != 'application/octet-stream':
                return self._json(400, {'error': 'expected a file body'})
            job = self.headers.get('X-Job', '')[:40]
            report = lambda phase, frac: PROGRESS.__setitem__(job, {'phase': phase, 'frac': frac}) if job else None
            try:
                result = edit_store.upload(ROOT, self.rfile, length, self.headers.get('X-Kind', ''),
                                           self.headers.get('X-Filename', ''), self.headers.get('X-Target', ''),
                                           adding=self.headers.get('X-Add') == '1', report=report)
            finally:
                PROGRESS.pop(job, None)
            print(f'edit mode: converted {self.headers.get("X-Filename")} -> {result["src"]}', flush=True)
            return self._json(200, result)
        except edit_store.EditError as e:
            return self._json(e.status, {'error': str(e)})
        except (ValueError, KeyError) as e:
            return self._json(400, {'error': f'bad request: {e}'})
        except Exception as e:                 # report it rather than dropping the connection
            import traceback
            traceback.print_exc()
            return self._json(500, {'error': f'{type(e).__name__}: {e}'})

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
