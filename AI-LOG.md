# AI-LOG

Honest summary: I with the help of claude code wrote and checked the scripts. I made the design decisions, approved a plan before any code was written, reviewed what it produced, and held back the risky steps (pushing, deleting data, using my admin token). Details are in `AI-LOG-NOTES.md`, which is the raw running log from the build.

## Tools and models

- **Claude Code (Opus 5.5):** wrote the service, the schema, the Dockerfile and `render.yaml`, and the check scripts (`race_test.py`, `fallback_test.py`, `admin_api_check.py`, `ui_static_check.py`). I ran them, took help from claude to scan for secrets and then merged and pushed them
- **Claude in chat (Sonnet 5.5):** I used it to check my plan by giving reasons behind my choices and to draft the UI prompts (I chose the screens, the static HTML approach, the light style and the admin-token login, and I used Claude's wording with rewording). I wrote the prompts for the build steps in my own words because I wanted to learn; when Claude's prompt for the deploy sequence failed partway, I redid that step myself.
- **By hand:** account setup and settings in Neon, Groq, Render and GitHub; the `.env` file; looking at the UI in my own browser.

## Stack choices were mine

I researched free-tier LLM providers and managed Postgres hosts myself, then checked my choices with Claude in chat before building. I picked Groq over Gemini because its OpenAI-compatible API lets the request and response pass through nearly unchanged, and I picked Neon for serverless Postgres with a pooled connection string. Claude had suggested Gemini; I stayed with Groq for the reasons above.

## One place the AI was wrong: the race test proved nothing at first

Claude Code's first `scripts/race_test.py` set each key's cap to the request cost times 1.25 and passed 5 of 5. It would also have passed with no concurrency control at all: the first request's settled usage alone left too little room, so the second was rejected even when run after it. Claude Code caught this itself by reading the 429 messages, which showed post-settle numbers. The fix was a cap of two requests' cost minus one, which fits two requests run one after the other but not two reservations in flight at once, plus a sequential control round that must return 200 and 200. Now the 429 body shows the winner's in-flight reservation, which proves the requests overlapped. The first live run then flaked once because the requests did not actually overlap, and I did not loosen the pass rule; the script now warms two connections before each round.

Other smaller errors: it set `llama-3.1-8b-instant` as the default model from memory (Groq had retired it; the first real call returned a 404), and it told me Neon held "about 20" test keys when the count showed 34 (I had asked it to confirm row counts before deleting, which is how this surfaced).

## One place I overrode the AI

Claude Code's plan treated a Groq 429 as a normal 4xx and failed fast with a 502, following the rule I had given it. I changed it: a 429 from a free-tier provider is a transient rate limit, so the gateway retries once and then falls back to the mock, like a 5xx. The reasoning: every caller of the gateway shares one Groq key, so Groq can rate-limit the gateway when many requests arrive at once; that limit is temporary, so a retry is likely to work, and the caller should not see an error for something that clears on its own. I made this change after Claude in chat recommended it, and I agree with the reasoning.

I also overrode its plan in three other places: I required every exit path after the budget reservation to release or settle inside a `try/finally` (its plan listed outcomes one by one without guaranteeing that); I asked for a `"mock": true` field in the response body, not only the `X-Provider: mock` header; and I did not let it drive the UI with my admin token, so live testing used scripts that read the token from `.env`.

## How I stayed in control of code I did not type

- **Decisions before code:** I made Claude Code show a plan and wait for my approval before it wrote anything. 
- **Secrets:** the Groq key, database URL and admin token only ever lived in my local `.env` and in Render's dashboard. I never pasted them into a chat, and `.env` and the PDF were in `.gitignore` before the first commit. Claude Code scanned the staged files and the full git history for every `.env` value before each push, with zero matches.
- **Budget logic:** the reserve and settle SQL are in `app/db.py` and the call path is in `app/main.py`. The UI work was done on a separate branch with a rule that those files must not change, and Claude Code checked that with `git diff main..ui` at my instruction. I looked through the app folder during the build.
- **Provider call:** `app/providers.py` holds the timeout, the retry and the mock rules. The fallback was tested against a local fake provider, never the real Groq key.
- **Irreversible steps:** nothing was pushed, merged or deleted without my go. Before deleting test data it listed every key and I asked for row counts first. I looked at the UI myself before it was merged.

## Something I had to learn from scratch

I had used Render and Groq before, so the new parts for me were the specifics of this design, and I learned them by building and testing rather than from one source.
- **Pooled Postgres connections:** I learned why Neon's pooled connection string needs `statement_cache_size=0` with asyncpg.
- **Atomic budget enforcement:** I learned why one conditional `UPDATE ... WHERE tokens_used + n <= token_cap` avoids a race that a read-then-write would have, by asking for an explanation and then watching `scripts/race_test.py` return `[200, 429]` for two simultaneous requests.
- **Reasoning tokens:** I learned that gpt-oss spends hidden reasoning tokens out of `max_tokens` when the Playground returned an empty reply at 200 tokens, and that those tokens are billed and count against the key's budget.
