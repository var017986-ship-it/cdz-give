"""Local visual preview with fake Chrome APIs; never calls an AI provider."""
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
import re
root = Path(__file__).resolve().parents[1]
extension = root / "extension"
fixtures = root / "tests" / "fixtures"
class Preview(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs): super().__init__(*args, directory=str(extension), **kwargs)
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()
    def do_GET(self):
        url = urlsplit(self.path)
        content = None; mime = "text/html; charset=utf-8"
        if url.path == "/__preview/mock.js": content = (fixtures / "ui-chrome.js").read_bytes(); mime = "text/javascript"
        elif url.path == "/__preview/panel.html": content = (fixtures / "panel-preview.html").read_bytes()
        elif url.path == "/__preview/autopilot.html": content = (fixtures / "autopilot-preview.html").read_bytes()
        elif url.path == "/__preview/dark.css":
            css = (extension / "theme.css").read_text(encoding="utf-8")
            block = re.search(r":root:not\(\.report-page\)\s*\{([^}]+)\}", css)[1]
            content = (":root{" + block + "}").encode(); mime = "text/css"
        elif url.path in ["/popup.html", "/options.html", "/report.html"]:
            html = (extension / url.path[1:]).read_text(encoding="utf-8")
            html = html.replace("<head>", '<head><script src="/__preview/mock.js"></script>', 1)
            if parse_qs(url.query).get("dark") == ["1"]: html = html.replace("</head>", '<link rel="stylesheet" href="/__preview/dark.css"></head>')
            content = html.encode()
        if content is None: return super().do_GET()
        self.send_response(200); self.send_header("Content-Type", mime); self.end_headers(); self.wfile.write(content)
print("Extension preview: http://127.0.0.1:8844/popup.html", flush=True)
ThreadingHTTPServer(("127.0.0.1", 8844), Preview).serve_forever()
