"""Checks for the read-only admin endpoints and the /ui static site.

Creates two keys named "check-<ts>-..." (one funded, one with cap 0), makes one
real chat completion and one budget-rejected call so there is data, then
verifies /admin/keys, /admin/logs and /admin/stats plus the UI's headers.
ADMIN_TOKEN comes from the environment or .env and is never printed.

Usage:
    python scripts/admin_api_check.py [--base-url http://127.0.0.1:8000] [--skip-ui]
Spends a few hundred real provider tokens. Delete the check-* keys afterwards.
"""
import argparse
import os
import re
import sys
import time
from pathlib import Path

import httpx
from dotenv import load_dotenv

STATIC = Path(__file__).resolve().parent.parent / "app" / "static"
results: list[tuple[bool, str]] = []


def check(ok: bool, label: str, detail: str = "") -> bool:
    results.append((bool(ok), label))
    print(f"{'PASS' if ok else 'FAIL'}  {label}" + (f"  [{detail}]" if detail and not ok else ""))
    return bool(ok)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://127.0.0.1:8000")
    ap.add_argument("--skip-ui", action="store_true", help="only check the JSON endpoints")
    args = ap.parse_args()
    load_dotenv()
    A = {"Authorization": "Bearer " + os.environ["ADMIN_TOKEN"]}
    c = httpx.Client(base_url=args.base_url.rstrip("/"), timeout=60)

    # --- auth ---------------------------------------------------------------
    for path in ("/admin/keys", "/admin/logs", "/admin/stats"):
        check(c.get(path).status_code == 401, f"{path} without token -> 401")
        check(c.get(path, headers={"Authorization": "Bearer nope"}).status_code == 401,
              f"{path} with wrong token -> 401")

    # --- seed data ----------------------------------------------------------
    ts = int(time.time())
    hostile = f"check-{ts}-<img src=x onerror=alert(1)>"
    a = c.post("/admin/keys", json={"name": hostile, "token_cap": 5000}, headers=A).json()
    b = c.post("/admin/keys", json={"name": f"check-{ts}-broke", "token_cap": 0}, headers=A).json()
    body = {"messages": [{"role": "user", "content": "Reply with the word: pong"}], "max_tokens": 200}
    r1 = c.post("/v1/chat/completions", json=body, headers={"Authorization": "Bearer " + a["key"]})
    r2 = c.post("/v1/chat/completions", json=body, headers={"Authorization": "Bearer " + b["key"]})
    check(r1.status_code == 200 and r2.status_code == 429, "seed: one completion (200) + one budget reject (429)",
          f"{r1.status_code}, {r2.status_code}")

    # The UI's Playground estimate (app.js estimateReservation) must equal the server's
    # reservation: ceil(code points / 4) + 4 per message + 100 overhead + min(max_tokens, 512).
    # Multi-byte text and an emoji check that code points (not bytes / UTF-16 units) are counted.
    est = c.post("/admin/keys", json={"name": f"check-{ts}-estimate", "token_cap": 0}, headers=A).json()
    for prompt, max_tokens in [("Say hi in 3 words.", 512), ("नमस्ते 👋 — ça va? " * 7, 700)]:
        r = c.post("/v1/chat/completions", headers={"Authorization": "Bearer " + est["key"]},
                   json={"messages": [{"role": "user", "content": prompt}], "max_tokens": max_tokens})
        ui_estimate = -(-len(prompt) // 4) + 4 + 100 + min(max_tokens, 512)
        got = r.json().get("error", {}).get("tokens_requested")
        check(r.status_code == 429 and got == ui_estimate,
              f"UI reservation estimate matches the server ({ui_estimate} tokens, max_tokens={max_tokens})",
              f"server said {got}")

    # --- GET /admin/keys ----------------------------------------------------
    keys = c.get("/admin/keys", headers=A).json()["keys"]
    by_id = {k["id"]: k for k in keys}
    check(a["id"] in by_id and b["id"] in by_id, "/admin/keys lists the new keys")
    ka = by_id.get(a["id"], {})
    check(set(ka) == {"id", "name", "prefix", "token_cap", "tokens_used", "created_at"},
          "/admin/keys fields are exactly id,name,prefix,token_cap,tokens_used,created_at", str(sorted(ka)))
    check(ka.get("name") == hostile, "hostile key name round-trips verbatim (UI must use textContent)")
    check(ka.get("prefix") == a["key"][:8] and ka.get("tokens_used", 0) > 0, "prefix matches, tokens_used > 0")
    check(not any("hash" in f for k in keys for f in k), "no hash field exposed")

    # --- GET /admin/logs ----------------------------------------------------
    la = c.get("/admin/logs", params={"key_id": a["id"]}, headers=A).json()["logs"]
    check(len(la) == 1 and la[0]["key_id"] == a["id"] and la[0]["status"] == "ok"
          and la[0]["provider"] == "groq", "/admin/logs?key_id filters to that key", str(la)[:200])
    expected = {"id", "created_at", "key_id", "key_name", "key_prefix", "model", "provider", "status",
                "http_status", "latency_ms", "tokens_in", "tokens_out", "cost_inr"}
    check(la and set(la[0]) == expected, "/admin/logs row has no request/response content fields",
          str(sorted(la[0])) if la else "")
    lr = c.get("/admin/logs", params={"status": "rejected_budget", "limit": 500}, headers=A).json()["logs"]
    check(lr and all(x["status"] == "rejected_budget" for x in lr) and any(x["key_id"] == b["id"] for x in lr),
          "/admin/logs?status=rejected_budget filters by status")
    check(len(c.get("/admin/logs", params={"limit": 1}, headers=A).json()["logs"]) == 1, "/admin/logs?limit=1")
    for params, label in [({"key_id": "not-a-uuid"}, "bad key_id"),
                          ({"status": "bogus"}, "unknown status"),
                          ({"status": "ok' OR '1'='1"}, "injection-shaped status"),
                          ({"key_id": "' OR 1=1 --"}, "injection-shaped key_id"),
                          ({"limit": "0"}, "limit=0"), ({"limit": "501"}, "limit=501"),
                          ({"limit": "abc"}, "limit=abc")]:
        r = c.get("/admin/logs", params=params, headers=A)
        check(r.status_code == 400 and r.json()["error"]["type"] == "invalid_request",
              f"/admin/logs {label} -> 400", f"{r.status_code} {r.text[:120]}")

    # --- GET /admin/stats ---------------------------------------------------
    s = c.get("/admin/stats", params={"key_id": a["id"], "days": 7}, headers=A).json()
    t = s["totals"]
    check(t["requests"] == 1 and t["tokens_in"] + t["tokens_out"] == ka["tokens_used"] and t["cost_inr"] > 0,
          "/admin/stats totals match the key's single request", str(t))
    check(len(s["daily"]) == 7 and sum(d["requests"] for d in s["daily"]) == t["requests"]
          and s["daily"][-1]["day"] == s["to"], "daily series is 7 zero-filled days ending today (UTC)")
    check([x["name"] for x in s["by_provider"]] == ["groq"] and [x["name"] for x in s["by_status"]] == ["ok"],
          "breakdowns by provider/status for that key")
    sb = c.get("/admin/stats", params={"key_id": b["id"]}, headers=A).json()
    check(sb["totals"]["requests"] == 1 and sb["totals"]["cost_inr"] == 0
          and sb["by_provider"][0]["name"] == "none", "rejected request counted, zero cost, provider 'none'")
    g = c.get("/admin/stats", headers=A).json()
    check(g["days"] == 30 and len(g["daily"]) == 30 and g["totals"]["requests"] >= 2, "global stats default 30 days")
    for params, label in [({"days": "0"}, "days=0"), ({"days": "91"}, "days=91"), ({"key_id": "x"}, "bad key_id")]:
        check(c.get("/admin/stats", params=params, headers=A).status_code == 400, f"/admin/stats {label} -> 400")

    # --- GET /v1/usage (caller's own key) ------------------------------------
    HA = {"Authorization": "Bearer " + a["key"]}
    HB = {"Authorization": "Bearer " + b["key"]}
    ua = c.get("/v1/usage", headers=HA)
    ja = ua.json()
    check(ua.status_code == 200 and set(ja) == {"id", "name", "token_cap", "tokens_used", "tokens_remaining",
                                                 "total_cost_inr", "request_count"},
          "/v1/usage with a valid key -> 200 with exactly the documented fields", f"{ua.status_code} {sorted(ja)}")
    admin_view = c.get("/usage", params={"key": a["id"]}, headers=A).json()
    check(ja.get("id") == a["id"] and ja.get("name") == hostile and ja.get("token_cap") == 5000
          and ja.get("tokens_used") == admin_view["tokens_used"]
          and ja.get("tokens_remaining") == 5000 - admin_view["tokens_used"]
          and ja.get("total_cost_inr") == admin_view["total_cost_inr"]
          and ja.get("request_count") == admin_view["request_count"],
          "/v1/usage values match the admin /usage view of the same key", str(ja))
    check(not any(f in ja for f in ("key", "key_hash", "prefix")), "/v1/usage exposes no key material")
    for headers, label in [({}, "no Authorization"), ({"Authorization": "Bearer gw_notarealkey"}, "unknown gw_ key"),
                           ({"Authorization": "Bearer " + os.environ["ADMIN_TOKEN"]}, "admin token as bearer")]:
        r = c.get("/v1/usage", headers=headers)
        check(r.status_code == 401 and r.json()["error"]["type"] == "unauthorized", f"/v1/usage {label} -> 401")
    jb = c.get("/v1/usage", headers=HB).json()
    check(jb["id"] == b["id"] and jb["token_cap"] == 0 and jb["total_cost_inr"] == 0 and jb["request_count"] == 1,
          "key B sees only its own data", str(jb))
    # Key A asking about key B in every way a query string could: still only A's data.
    for params in ({"key": b["id"]}, {"key_id": b["id"]}, {"id": b["id"]}):
        r = c.get("/v1/usage", params=params, headers=HA).json()
        check(r.get("id") == a["id"] and r.get("name") == hostile, f"key A cannot see key B via ?{next(iter(params))}=")
    check(c.get(f"/v1/usage/{b['id']}", headers=HA).status_code == 404, "no /v1/usage/{id} route")

    # --- UI -----------------------------------------------------------------
    if not args.skip_ui:
        r = c.get("/", follow_redirects=False)
        check(r.status_code in (302, 307) and r.headers.get("location") == "/ui/", "/ -> redirect to /ui/",
              f"{r.status_code} {r.headers.get('location')}")
        r = c.get("/ui/")
        csp = r.headers.get("content-security-policy", "")
        check(r.status_code == 200 and "text/html" in r.headers.get("content-type", ""), "/ui/ serves HTML")
        for directive in ("default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
                          "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"):
            check(directive in csp, f"CSP has {directive}", csp)
        check("unsafe-inline" not in csp and "unsafe-eval" not in csp, "CSP has no unsafe-inline/unsafe-eval")
        check(r.headers.get("x-content-type-options") == "nosniff", "X-Content-Type-Options: nosniff")
        check(r.headers.get("referrer-policy") == "no-referrer", "Referrer-Policy: no-referrer")
        check("no-store" in r.headers.get("cache-control", ""), "Cache-Control: no-store")
        assets = re.findall(r'(?:src|href)="([^":]+\.(js|css))"', r.text)
        check(len(assets) >= 2, "index.html references its JS/CSS", str(assets))
        for asset, ext in assets:
            ctype = "javascript" if ext == "js" else "text/css"
            ra = c.get(f"/ui/{asset}")
            check(ra.status_code == 200 and ctype in ra.headers.get("content-type", "")
                  and "default-src 'none'" in ra.headers.get("content-security-policy", ""),
                  f"/ui/{asset} served with CSP")

        # Static source rules (checked on the local files).
        files = {p.name: p.read_text(encoding="utf-8") for p in STATIC.glob("*") if p.is_file()}
        banned = re.compile(r"innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|"
                            r"localStorage|sessionStorage|document\.cookie|console\.")
        for name, src in files.items():
            code = src
            if name.endswith(".js"):  # ignore comments like "never use innerHTML"
                code = re.sub(r"/\*.*?\*/", "", src, flags=re.S)
                code = re.sub(r"(?m)^\s*//.*$|\s//\s.*$", "", code)
            hits = sorted(set(banned.findall(code)))
            check(not hits, f"{name}: no innerHTML/eval/storage/cookies/console", ", ".join(hits))
            urls = [u for u in re.findall(r"https?://[^\s\"')]+", src) if "www.w3.org/2000/svg" not in u]
            check(not urls, f"{name}: no external URLs", ", ".join(urls))
        html = files.get("index.html", "")
        check(not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", html), "index.html: no inline <script>")
        check(not re.search(r"\sstyle=|<style|\son[a-z]+=", html), "index.html: no inline style or on* handlers")

    failed = [label for ok, label in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed"
          + (f"; FAILED: {failed}" if failed else ""))
    print(f"created keys: check-{ts}-* (delete afterwards)")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
