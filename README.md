# Brous Movie Engine

An installable personal movie and TV companion, tuned for horror (the project began life as
"Horror Roki"). It recommends from your own ratings, tracks what you have watched and want to
watch, answers questions through a chatbot called The Curator, and can start a title on your
Roku from your phone.

**Live:** https://brous-movie-engine.pages.dev/

## How it fits together

- **Frontend** — static files in `deploy/` (vanilla JS, Tailwind compiled at build time, custom CSS).
  Hosted on Cloudflare Pages, project `brous-movie-engine`.
- **Backend** — one Worker file, `deploy/cloudflare-worker/worker.js`. It is served two ways from
  the same code: as a Pages Function at `/api/*` on the site's own domain
  (`deploy/functions/api/[[path]].js`), and as the standalone Worker `horror-roki` on workers.dev,
  kept as a fallback.
- **Your data** — lives in the browser (localStorage). With the shared password set, it also syncs
  to Cloudflare KV so several devices and profiles can share it.

### Worker endpoints

| Route | Auth | What it does |
|-------|------|--------------|
| `GET /api/tmdb/3/...` | none | Proxies TMDB v3 (GET only) with the token kept server-side |
| `GET /api/ratings?ids=tt...` | none | IMDb ratings from the D1 table `imdb_ratings` |
| `POST /api/llm` | password | Proxies the Curator's chat to xAI (Grok) with limits on model and tokens |
| `/api/data`, `/api/data/check`, `/api/data/backup` | password | Per-profile library sync in KV, with stale-write detection |
| `/api/play/*` | password | Play queue: the phone drops a job, the Streaming Engine on the home Mac polls for it |
| `GET /api/health` | none | Version and status |

Secrets: `TMDB_TOKEN`, `XAI_TOKEN`, `PASSWORD`. Bindings: `DATA_KV` (KV namespace) and `RATINGS_DB`
(D1 database `brous-ratings`, which also holds the Play queue tables). Repeated wrong passwords
lock the caller's IP out for a few minutes.

## Features

- **For You** — recommendations scored on your ratings (relative to your own average), genre and
  decade taste, IMDb and TMDB quality, availability on your services, and a tunable amount of
  serendipity
- **To Watch / Watched / Disliked / Passed** lists; anything in a list never comes back as a recommendation
- **The Curator** — chat about what to watch; suggestions arrive as cards you can queue, rate or pass
- **Search and Discover**, with a "my services only" filter and where-to-watch data
- **Profiles** for two people on one deployment, with a Together mode that scores for both
- **Backup, import and device transfer** — a JSON backup, a Letterboxd CSV import, and a
  link/QR transfer between devices
- **Play on Roku** from a phone through the Worker queue

## Project layout

```
brous_ai_roki/
├── deploy/          # App + Cloudflare config (what gets deployed)
│   ├── index.html, styles.css, manifest.json, _headers, js/
│   ├── js/vendor/           # Third-party libraries served from this site (pako, qrcode)
│   ├── cloudflare-worker/   # The Worker (TMDB + ratings + LLM + sync + play queue)
│   ├── functions/           # Pages Functions adapter -> worker.js
│   ├── scripts/             # load-imdb-ratings.js
│   ├── test/                # npm test
│   ├── package.json         # build:pages / deploy:pages / deploy:worker / test
│   └── wrangler.toml
├── docs/            # Older guides (user, hosting, archive); parts predate the current setup
├── scripts/         # Local Mac launchers (Start/Stop Roki)
└── .github/workflows/deploy.yml
```

| Want to… | Go here |
|----------|---------|
| Edit the app | `deploy/` |
| Run the tests | `cd deploy && npm test` |
| Deploy | Push to `main`, or `cd deploy && npm run deploy:pages` and `npm run deploy:worker` |
| Refresh the IMDb ratings | `cd deploy && node scripts/load-imdb-ratings.js` (about monthly) |

## Deployment

Every push to `main` runs `.github/workflows/deploy.yml`: it runs the tests, builds the Pages
output, deploys it, checks that the live JS files are not being answered with the SPA fallback,
then deploys the Worker with `--keep-vars` so existing secrets stay put. It needs the repository
secret `CLOUDFLARE_API_TOKEN`.

Set up once in Cloudflare:

1. A Pages project named `brous-movie-engine`.
2. The three secrets above on the Worker (and on the Pages project, since the same code runs there).
3. The KV namespace and D1 database named in `deploy/wrangler.toml` and
   `deploy/cloudflare-worker/wrangler.toml`.

On first visit, open Settings, enter the shared password, and pick the services you subscribe to.

## Security notes

- The shared password is stored in the browser's localStorage, so the site runs only scripts it
  ships itself (`deploy/js/vendor/`) and sets a Content-Security-Policy in `deploy/_headers`.
- `/api/tmdb` and `/api/ratings` are open on purpose. TMDB is limited to GET on the v3 API.
- A saved password the server has rejected is not retried until a new one is entered, because the
  Worker's per-IP lockout would otherwise block every device on the same network.

## Credits

Movie and TV data from [The Movie Database (TMDB)](https://www.themoviedb.org/). Streaming
availability from [JustWatch](https://www.justwatch.com). IMDb ratings from IMDb's public
datasets, used for personal, non-commercial purposes. This product uses the TMDB API but is not
endorsed or certified by TMDB. Not affiliated with any streaming service.
