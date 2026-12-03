"""Static consistency checks for app/static (no browser needed).

* every $('id') / getElementById('id') used in app.js exists in index.html
* every id in index.html is unique
* every script/stylesheet index.html references exists
* JS files parse (`node --check`, if node is installed)
* charts.js builds valid SVG against a DOM stub (scripts/ui_charts_test.js)
"""
import re
import shutil
import subprocess
import sys
from pathlib import Path

STATIC = Path(__file__).resolve().parent.parent / "app" / "static"


def main() -> int:
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    js_files = sorted(STATIC.glob("*.js"))
    failures = []

    ids = re.findall(r'\sid="([^"]+)"', html)
    dupes = sorted({i for i in ids if ids.count(i) > 1})
    if dupes:
        failures.append(f"duplicate ids in index.html: {dupes}")

    for js in js_files:
        src = js.read_text(encoding="utf-8")
        used = set(re.findall(r"""(?:\$|getElementById)\(\s*['"]([\w-]+)['"]\s*\)""", src))
        body = src.replace("const $ = (id) => document.getElementById(id);", "")  # the helper itself
        dynamic = re.findall(r"""(?:\$|getElementById)\(\s*[^'"\s)]""", body)
        if dynamic:
            failures.append(f"{js.name}: {len(dynamic)} element lookups by variable; use literal ids so they can be checked")
        missing = sorted(used - set(ids))
        if missing:
            failures.append(f"{js.name}: ids not in index.html: {missing}")
        print(f"{js.name}: {len(used)} element ids referenced, {len(missing)} missing")

    for ref in re.findall(r'(?:src|href)="([^":]+\.(?:js|css))"', html):
        if not (STATIC / ref).is_file():
            failures.append(f"index.html references missing file {ref}")

    node = shutil.which("node")
    if node:
        for js in js_files:
            r = subprocess.run([node, "--check", str(js)], capture_output=True, text=True)
            if r.returncode != 0:
                failures.append(f"node --check {js.name}: {r.stderr.strip()[:300]}")
            else:
                print(f"node --check {js.name}: ok")
        # Exercise charts.js against a DOM stub (coordinates, empty states, text-only labels).
        test = Path(__file__).with_name("ui_charts_test.js")
        r = subprocess.run([node, str(test), str(STATIC / "charts.js")], capture_output=True, text=True)
        print("charts.js runtime test:", r.stdout.strip().splitlines()[-1] if r.stdout.strip() else r.stderr[:300])
        if r.returncode != 0:
            failures.append("ui_charts_test.js failed:\n" + r.stdout + r.stderr)
    else:
        print("node not found: skipped syntax check")

    for f in failures:
        print("FAIL ", f)
    print("ui static checks:", "all passed" if not failures else f"{len(failures)} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
