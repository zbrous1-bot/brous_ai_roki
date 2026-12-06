# Tests

```bash
npm test          # fast, no extra dependencies, runs in CI before every deploy
npm run test:e2e  # drives the real app in Chromium; needs Playwright (below)
```

## `npm test`

Uses Node's built-in test runner.

| File | What it covers |
|------|----------------|
| `worker.test.mjs` | The real `worker.js`: passwords (including non-ASCII), the lockout, data sync and its stale-write check, backups, the TMDB proxy limits, the LLM proxy's validation and error handling |
| `client.test.mjs` | The real browser scripts loaded into a sandbox: three-way sync merge, the Curator's stream parser and pick resolution, transfer links, rating clamping, the Letterboxd parser, the ranking shuffle |
| `imdb-loader.test.mjs` | The SQL the IMDb loader generates, run in an in-memory SQLite (skipped on a Node without `node:sqlite`) |

## `npm run test:e2e`

Starts the real Worker behind a small local server (KV in memory, TMDB and xAI faked, `_headers`
applied) and drives the app in Chromium: first push after a pull, a rejected password not being
retried, transfer links, deletions across two devices, the CSP, the Curator, and the layout of the header,
profile switcher, setup card, Library and detail popup at 360, 390 and 1280 px wide. Playwright is not
a project dependency, so install it first:

```bash
npm i --no-save playwright && npx playwright install chromium
```

The suite also checks layout (phone and desktop widths), which needs the built `tailwind.css`. It builds
that file itself when it is missing, using the Tailwind from `npm ci`.

To compare against another version of the code, point either suite at it:

```bash
node test/e2e/run.mjs --dir /path/to/older/deploy
DEPLOY_DIR=/path/to/older/deploy WORKER_FILE=/path/to/older/worker.js npm test
```
