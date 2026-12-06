// Test server for the browser suite: serves a deploy/ directory (applying its _headers file),
// and runs that directory's real Worker behind /api/* with an in-memory KV. TMDB and xAI are
// faked, so nothing leaves the machine.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PASSWORD = 'secret';
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

// The `/*` block of a Cloudflare Pages _headers file -> [name, value] pairs.
function readHeaders(deployDir) {
  const file = path.join(deployDir, '_headers');
  if (!fs.existsSync(file)) return [];
  const out = [];
  let inStar = false;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { inStar = line.trim() === '/*'; continue; }
    if (inStar) { const i = line.indexOf(':'); out.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]); }
  }
  return out;
}

// Pretend to be xAI: stream a reply, cut at awkward places so lines split across chunks.
function fakeXai(init) {
  const body = JSON.parse(init.body);
  const last = body.messages[body.messages.length - 1].content;
  const text = /BATCHTEST/.test(last)
    ? 'Here are ratings.\nBATCH_RATE: [{"title":"Hereditary","suggested_rating":"<img src=x onerror=window.__pwned=1>","reason":"r"},{"title":"Dark","suggested_rating":10}]'
    : 'Two for you, in the order I would watch them.\nSUGGESTED: ["Dark", "Hereditary"]';
  const sse = [...text].reduce((acc, ch, i) => (i % 9 === 0 ? [...acc, ch] : [...acc.slice(0, -1), acc.at(-1) + ch]), [])
    .map(piece => 'data: ' + JSON.stringify({ choices: [{ delta: { content: piece } }] }) + '\n\n').join('') + 'data: [DONE]\n\n';
  const enc = new TextEncoder();
  const bytes = enc.encode(sse);
  const stream = new ReadableStream({
    start(c) { for (let i = 0; i < bytes.length; i += 23) c.enqueue(bytes.slice(i, i + 23)); c.close(); },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const TMDB_SEARCH = {
  dark: { id: 70523, media_type: 'tv', name: 'Dark', first_air_date: '2017-12-01', vote_count: 5000, vote_average: 8.4, poster_path: '/dark.jpg', genre_ids: [18] },
  hereditary: { id: 493922, media_type: 'movie', title: 'Hereditary', release_date: '2018-06-07', vote_count: 9000, vote_average: 7.3, poster_path: '/her.jpg', genre_ids: [27] },
};

export async function startServer({ deployDir, port = 0 }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brous-e2e-'));
  const copy = path.join(tmp, 'worker.mjs');
  fs.copyFileSync(path.join(deployDir, 'cloudflare-worker/worker.js'), copy);
  const worker = (await import(pathToFileURL(copy).href)).default;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).startsWith('https://api.x.ai/') ? fakeXai(init) : realFetch(url, init));

  class KV {
    constructor() { this.m = new Map(); }
    async get(k, o) { const e = this.m.get(k); if (!e || (e.exp && e.exp < Date.now())) return null; return o && o.type === 'json' ? JSON.parse(e.v) : e.v; }
    async put(k, v, o) { this.m.set(k, { v, exp: o && o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : 0 }); }
  }
  const env = { PASSWORD, DATA_KV: new KV(), TMDB_TOKEN: 'x', XAI_TOKEN: 'y' };
  const headers = readHeaders(deployDir);
  let log = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/__log') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(log)); }
    if (url.pathname === '/__reset') { log = []; env.DATA_KV.m.clear(); return res.end('ok'); }

    if (url.pathname.startsWith('/api/')) {
      res.setHeader('content-type', 'application/json');
      if (url.pathname.startsWith('/api/tmdb/')) {
        const q = (url.searchParams.get('query') || '').toLowerCase();
        return res.end(JSON.stringify({ results: url.pathname.includes('search/multi') && TMDB_SEARCH[q] ? [TMDB_SEARCH[q]] : [] }));
      }
      if (url.pathname.startsWith('/api/ratings')) return res.end('{}');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const init = { method: req.method, headers: req.headers };
      if (!['GET', 'HEAD'].includes(req.method)) init.body = Buffer.concat(chunks);
      let resp;
      try { resp = await worker.fetch(new Request(url, init), env); }
      catch (e) { resp = new Response(JSON.stringify({ crashed: String(e.message) }), { status: 500 }); }
      log.push({ method: req.method, path: url.pathname, query: url.search, status: resp.status });
      res.statusCode = resp.status;
      resp.headers.forEach((v, k) => res.setHeader(k, v));
      if (resp.body) { for await (const c of resp.body) res.write(c); }
      return res.end();
    }

    const p = path.join(deployDir, url.pathname === '/' ? 'index.html' : url.pathname);
    if (!p.startsWith(deployDir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('content-type', mime[path.extname(p)] || 'application/octet-stream');
    for (const [k, v] of headers) res.setHeader(k, v);
    res.end(fs.readFileSync(p));
  });
  await new Promise(r => server.listen(port, r));
  return {
    url: `http://localhost:${server.address().port}`,
    hasHeaders: headers.length > 0,
    close: () => { globalThis.fetch = realFetch; return new Promise(r => server.close(r)); },
  };
}
