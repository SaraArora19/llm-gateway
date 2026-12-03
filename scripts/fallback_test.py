"""Fallback / resilience test against a fake upstream. Self-contained.

Starts scripts/fake_upstream.py and a separate gateway instance (both on free
local ports) with GROQ_BASE_URL pointed at the fake and a dummy GROQ_API_KEY, so
the real provider key is never used. Then checks the fallback policy:

  case        upstream        expect                       upstream calls  budget after
  fine        200             200 groq                     1               settled to actual (15)
  flaky       503 then 200    200 groq (retry worked)      2               15
  fail-500    500, 500        200 mock, "mock": true       2               released (0)
  fail-429    429, 429        200 mock                     2               released (0)
  fail-400    400             502 provider_error, no retry 1               released (0)
  no-usage    200, no usage   200 groq                     1               full reservation charged
  slow        hang 15s x2     200 mock after 2x10s timeout 2               released (0)
  slow (client gives up after 2s): reservation is held while in flight, then released

It uses the real database (DATABASE_URL), creates keys named fallback-<ts>-<case>,
and deletes exactly those keys and their logs at the end (pass --keep to keep them).
Takes about a minute (two 10s provider timeouts per hanging case).

Usage:  python scripts/fallback_test.py [--keep]
"""
import argparse
import asyncio
import math
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
PROMPT = "hello"
MAX_TOKENS = 50
results: list[tuple[bool, str]] = []


def check(ok: bool, label: str, detail: str = "") -> bool:
    results.append((bool(ok), label))
    print(f"{'PASS' if ok else 'FAIL'}  {label}" + (f"  [{detail}]" if detail and not ok else ""), flush=True)
    return bool(ok)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_until_up(url: str, proc: subprocess.Popen, log: Path, timeout: float = 40) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"{url} exited early:\n" + log.read_text(errors="replace")[-2000:])
        try:
            if httpx.get(url, timeout=2).status_code < 500:
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.3)
    raise RuntimeError(f"{url} did not come up within {timeout}s:\n" + log.read_text(errors="replace")[-2000:])


def reservation() -> int:
    # Mirrors app/budget.py with the default PROMPT_OVERHEAD_TOKENS=100.
    return math.ceil(len(PROMPT) / 4) + 4 + 100 + MAX_TOKENS


async def delete_keys(key_ids: list[str]) -> str:
    sys.path.insert(0, str(ROOT))
    import asyncpg
    from app.db import _clean_dsn

    conn = await asyncpg.connect(_clean_dsn(os.environ["DATABASE_URL"]), statement_cache_size=0)
    try:
        async with conn.transaction():
            logs = await conn.execute("DELETE FROM usage_logs WHERE key_id = ANY($1::uuid[])", key_ids)
            keys = await conn.execute("DELETE FROM keys WHERE id = ANY($1::uuid[])", key_ids)
        return f"{keys.split()[-1]} keys, {logs.split()[-1]} log rows"
    finally:
        await conn.close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true", help="don't delete the keys this run created")
    args = ap.parse_args()
    load_dotenv(ROOT / ".env")
    admin = {"Authorization": "Bearer " + os.environ["ADMIN_TOKEN"]}

    fake_port, gw_port = free_port(), free_port()
    logdir = Path(tempfile.mkdtemp(prefix="fallback-test-"))
    fake_log, gw_log = logdir / "fake.log", logdir / "gateway.log"
    env = {**os.environ, "GROQ_BASE_URL": f"http://127.0.0.1:{fake_port}", "GROQ_API_KEY": "fake-not-a-real-key"}
    procs = [
        subprocess.Popen([sys.executable, "-m", "uvicorn", "fake_upstream:app", "--app-dir", str(SCRIPTS),
                          "--port", str(fake_port)], cwd=ROOT, stdout=fake_log.open("w"), stderr=subprocess.STDOUT),
        subprocess.Popen([sys.executable, "-m", "uvicorn", "app.main:app", "--port", str(gw_port)],
                         cwd=ROOT, env=env, stdout=gw_log.open("w"), stderr=subprocess.STDOUT),
    ]
    created: list[str] = []
    try:
        F, B = f"http://127.0.0.1:{fake_port}", f"http://127.0.0.1:{gw_port}"
        wait_until_up(F + "/calls", procs[0], fake_log)
        wait_until_up(B + "/health", procs[1], gw_log)
        print(f"fake upstream :{fake_port}, gateway :{gw_port} (GROQ_BASE_URL -> fake, dummy key)\n", flush=True)
        c = httpx.Client(base_url=B, timeout=60)
        ts = int(time.time())

        def new_key(case: str) -> dict:
            k = c.post("/admin/keys", json={"name": f"fallback-{ts}-{case}", "token_cap": 10000}, headers=admin).json()
            created.append(k["id"])
            return k

        def usage(k: dict) -> dict:
            return c.get("/usage", params={"key": k["id"]}, headers=admin).json()

        def calls(model: str) -> int:
            return httpx.get(F + "/calls").json().get(model, 0)

        def run(model, exp_status, exp_provider, exp_calls, exp_used, exp_log_status, mock=False):
            k = new_key(model)
            t0 = time.monotonic()
            r = c.post("/v1/chat/completions", headers={"Authorization": "Bearer " + k["key"]},
                       json={"model": model, "messages": [{"role": "user", "content": PROMPT}], "max_tokens": MAX_TOKENS})
            dt = time.monotonic() - t0
            u = usage(k)
            label = f"{model:9} -> {r.status_code} X-Provider={r.headers.get('x-provider')} ({dt:.1f}s)"
            check(r.status_code == exp_status and r.headers.get("x-provider") == exp_provider,
                  f"{label}: status/provider", f"expected {exp_status} {exp_provider}")
            check(calls(model) == exp_calls, f"{model:9} upstream called {exp_calls}x", f"got {calls(model)}")
            check(u["tokens_used"] == exp_used, f"{model:9} budget after = {exp_used}", f"got {u['tokens_used']}")
            check(u["requests_by_status"] == {exp_log_status: 1}, f"{model:9} logged as {exp_log_status}",
                  str(u["requests_by_status"]))
            if mock:
                body = r.json()
                check(body.get("mock") is True and body["model"].startswith("mock/")
                      and body["choices"][0]["message"]["content"].startswith("[MOCK RESPONSE]"),
                      f"{model:9} body is a labelled mock", str(body)[:160])

        run("fine", 200, "groq", 1, 15, "ok")
        run("flaky", 200, "groq", 2, 15, "ok")
        run("fail-500", 200, "mock", 2, 0, "mock_fallback", mock=True)
        run("fail-429", 200, "mock", 2, 0, "mock_fallback", mock=True)
        run("fail-400", 502, None, 1, 0, "provider_error")
        run("no-usage", 200, "groq", 1, reservation(), "ok")
        run("slow", 200, "mock", 2, 0, "mock_fallback", mock=True)

        # Client gives up after 2s: the reservation must be held while the call is in flight,
        # and the server must still finish (mock after 2x10s) and release it.
        k = new_key("slow-client-timeout")
        try:
            c.post("/v1/chat/completions", headers={"Authorization": "Bearer " + k["key"]}, timeout=2,
                   json={"model": "slow-client", "messages": [{"role": "user", "content": PROMPT}],
                         "max_tokens": MAX_TOKENS})
            check(False, "slow-client: client should have timed out")
        except httpx.TimeoutException:
            pass
        held = usage(k)["tokens_used"]
        check(held == reservation(), f"slow-client: reservation held in flight ({reservation()})", f"got {held}")
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline and usage(k)["request_count"] == 0:
            time.sleep(1)
        u = usage(k)
        check(u["tokens_used"] == 0 and u["requests_by_status"] == {"mock_fallback": 1},
              "slow-client: server still finished and released the reservation", str(u))
    finally:
        for p in procs:
            p.terminate()
        for p in procs:
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                p.kill()
        if created and not args.keep:
            print("\ncleanup:", asyncio.run(delete_keys(created)), "deleted")
        elif created:
            print(f"\nkept {len(created)} keys named fallback-*")

    failed = [label for ok, label in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed" + (f"; FAILED: {failed}" if failed else ""))
    print(f"server logs: {logdir}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
