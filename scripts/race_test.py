"""Prove budget enforcement is race-free.

Each request reserves `need` tokens up front (prompt estimate + max_tokens) and
later settles down to its actual usage, which is well below `need`. Every key
gets cap = 2*need - 1, chosen so the outcome depends ONLY on concurrency:

  * control (sequential): request 1 settles to actual (< need) before request 2
    reserves, so both fit  -> expect [200, 200].
  * race (parallel): both reservations are in flight at once and 2*need > cap,
    so exactly one may win -> expect [200, 429].

A read-then-write budget check would let both parallel requests through: both
would read "enough budget left" before either wrote. The gateway's single
conditional UPDATE ... WHERE tokens_used + n <= token_cap makes Postgres
serialize them (row lock, WHERE re-checked on the committed value).

Usage:
    python scripts/race_test.py [--base-url http://127.0.0.1:8000] [--rounds 5]
ADMIN_TOKEN is read from the environment (or .env).
"""
import argparse
import asyncio
import os
import sys

import httpx
from dotenv import load_dotenv

BODY = {"messages": [{"role": "user", "content": "Reply with the single word: pong"}], "max_tokens": 64}


async def make_key(c: httpx.AsyncClient, admin: dict, name: str, cap: int) -> dict:
    r = await c.post("/admin/keys", json={"name": name, "token_cap": cap}, headers=admin)
    r.raise_for_status()
    return r.json()


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", default="http://127.0.0.1:8000")
    ap.add_argument("--rounds", type=int, default=5)
    args = ap.parse_args()
    load_dotenv()
    admin = {"Authorization": "Bearer " + os.environ["ADMIN_TOKEN"]}

    async with httpx.AsyncClient(base_url=args.base_url, timeout=60) as c:
        # Ask the gateway what one request reserves: a cap-0 key's 429 reports it.
        probe = await make_key(c, admin, "race-probe", 0)
        r = await c.post("/v1/chat/completions", json=BODY, headers={"Authorization": "Bearer " + probe["key"]})
        assert r.status_code == 429, r.text
        need = r.json()["error"]["tokens_requested"]
        cap = 2 * need - 1  # two settled requests fit; two in-flight reservations don't
        print(f"one request reserves {need} tokens; each key gets cap={cap}\n")

        # Control: the same cap, requests one after the other -> both must succeed,
        # proving the 429s below come from concurrency, not from the cap itself.
        key = await make_key(c, admin, "race-control", cap)
        h = {"Authorization": "Bearer " + key["key"]}
        seq = [(await c.post("/v1/chat/completions", json=BODY, headers=h)).status_code for _ in range(2)]
        control_ok = seq == [200, 200]
        print(f"control (sequential): statuses={seq} -> {'PASS' if control_ok else 'FAIL'}\n")

        failures = 0 if control_ok else 1
        for i in range(1, args.rounds + 1):
            key = await make_key(c, admin, f"race-{i}", cap)
            h = {"Authorization": "Bearer " + key["key"]}
            # Warm two pooled connections first. Otherwise one request may have to do a
            # fresh TCP+TLS handshake and reach a fast (remote) server only after the
            # other has already finished, so they'd never actually overlap.
            await asyncio.gather(c.get("/health"), c.get("/health"))
            go = asyncio.Event()

            async def fire():
                await go.wait()  # both coroutines are parked here, then released together
                return await c.post("/v1/chat/completions", json=BODY, headers=h)

            tasks = [asyncio.create_task(fire()) for _ in range(2)]
            await asyncio.sleep(0.05)
            go.set()
            results = await asyncio.gather(*tasks)
            codes = sorted(r.status_code for r in results)

            usage = (await c.get("/usage", params={"key": key["id"]}, headers=admin)).json()
            ok = (codes == [200, 429]
                  and usage["requests_by_status"] == {"ok": 1, "rejected_budget": 1}
                  and usage["tokens_used"] <= usage["token_cap"])
            failures += not ok
            print(f"round {i}: statuses={codes} by_status={usage['requests_by_status']} "
                  f"tokens_used={usage['tokens_used']}/{usage['token_cap']} -> {'PASS' if ok else 'FAIL'}")
            if 429 in codes:
                err = next(r for r in results if r.status_code == 429).json()["error"]
                print(f"         429 body: {err['type']}: {err['message']}")
            elif codes == [200, 200] and usage["tokens_used"] <= usage["token_cap"]:
                print("         both succeeded and the cap held: the requests probably did not overlap\n"
                      "         (check usage_logs: started = created_at - latency_ms)")

        print(f"\n{'all checks passed' if not failures else f'{failures} check(s) FAILED'}")
        return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
