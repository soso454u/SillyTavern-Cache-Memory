"""Serve audited source and synthetic fixtures only, on loopback. No chat directories."""
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[2]

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        path = unquote(urlsplit(self.path).path)
        if path == '/script.js':
            self.path = '/audit/performance/host-script.mjs'
        elif path == '/scripts/extensions.js':
            self.path = '/audit/performance/host-extensions.mjs'
        elif path == '/scripts/openai.js':
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript')
            self.end_headers()
            self.wfile.write(b'export const promptManager = null;')
            return
        elif path.startswith('/scripts/extensions/third-party/cache-memory/'):
            self.path = self.path.replace('/scripts/extensions/third-party/cache-memory', '', 1)
        path = unquote(urlsplit(self.path).path)
        allowed = path.startswith(('/src/', '/audit/performance/')) or path in (
            '/index.js', '/style.css', '/test/ui-message-fixture.html',
            '/server-plugin/cache-memory-api-adapter/request-integrity.mjs')
        resolved = (ROOT / path.lstrip('/')).resolve()
        if not allowed or not resolved.is_relative_to(ROOT) or not resolved.is_file():
            self.send_error(404)
            return
        super().do_GET()

    def log_message(self, *_args):
        pass

if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', 8765), Handler).serve_forever()
