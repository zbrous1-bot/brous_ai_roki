// Shared test helpers: load the real Worker, and load the real browser scripts into a
// sandbox with just enough fake browser to run their top level.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

// DEPLOY_DIR lets the same tests be pointed at another checkout of deploy/ (for example an older commit).
export const DEPLOY = process.env.DEPLOY_DIR ? path.resolve(process.env.DEPLOY_DIR) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// worker.js is an ES module inside a CommonJS package, so import a .mjs copy of it.
export async function loadWorker() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brous-worker-'));
  const copy = path.join(dir, 'worker.mjs');
  // WORKER_FILE lets the same tests be pointed at another version of the Worker.
  fs.copyFileSync(process.env.WORKER_FILE || path.join(DEPLOY, 'cloudflare-worker/worker.js'), copy);
  return (await import(pathToFileURL(copy).href)).default;
}

export class FakeKV {
  constructor() { this.m = new Map(); this.puts = []; }
  async get(k, opts) {
    const e = this.m.get(k);
    if (!e || (e.exp && e.exp < Date.now())) return null;
    return opts && opts.type === 'json' ? JSON.parse(e.v) : e.v;
  }
  async put(k, v, opts) {
    this.puts.push(k);
    this.m.set(k, { v, exp: opts && opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : 0 });
  }
}

export const basic = (password, enc = 'utf8') =>
  'Basic ' + Buffer.from('user:' + password, enc).toString('base64');

// Load classic browser scripts, in order, into one shared global scope.
export function loadClient(files, extraGlobals = {}) {
  const store = new Map();
  const noop = () => {};
  const el = () => ({ style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, addEventListener: noop, appendChild: noop, remove: noop, setAttribute: noop, querySelector: () => null, querySelectorAll: () => [] });
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop, Date, Math, JSON, URL, URLSearchParams,
    TextEncoder, TextDecoder, AbortController, Promise, Number, String, Array, Object, Map, Set, RegExp, Error, TypeError,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: k => { store.delete(k); },
    },
    navigator: { userAgent: 'test' },
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: el, addEventListener: noop, body: el(), head: el(), hidden: false },
    fetch: async () => { throw new Error('no network in tests'); },
    confirm: () => true, alert: noop, prompt: () => null,
    ...extraGlobals,
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = noop;
  vm.createContext(sandbox);
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(DEPLOY, f), 'utf8'), sandbox, { filename: f });
  }
  return sandbox;
}
