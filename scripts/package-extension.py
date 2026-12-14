"""Build the browser ZIP from an explicit file list; credentials are never included."""
from pathlib import Path
import hashlib
import json
import zipfile

root = Path(__file__).resolve().parents[1]
source = root / "extension"
files = [
    "manifest.json", "background.js", "ai-client.js", "autopilot.js", "matching.js",
    "content.js", "popup.html", "popup.js", "options.html", "options.css",
    "options.js", "icons/icon48.png", "icons/icon128.png", "theme.css", "popup.css",
    "assets/mark.svg", "assets/golos-text-cyrillic.woff2", "assets/golos-text-latin.woff2",
    "assets/unbounded-cyrillic.woff2", "assets/unbounded-latin.woff2",
    "assets/golostext-OFL.txt", "assets/unbounded-OFL.txt",
    "report-data.js", "report.html", "report.css", "report.js",
]
files += [str(path.relative_to(source)).replace("\\", "/") for path in sorted((source / "vendor").rglob("*")) if path.is_file()]
manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
output = root / "public" / "cdz-extension.zip"
with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
    for name in files:
        path = source / name
        if not path.is_file():
            raise SystemExit(f"Required extension file is missing: {name}")
        archive.write(path, name)
digest = hashlib.sha256(output.read_bytes()).hexdigest()
output.with_suffix(".zip.sha256").write_text(f"{digest}  {output.name}\n", encoding="utf-8")
print(f"Built extension {manifest['version']}: {len(files)} files; SHA256 {digest}")
