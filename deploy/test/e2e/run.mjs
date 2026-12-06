// Browser suite: drives the real app in Chromium against the real Worker code.
//   node test/e2e/run.mjs                 test this checkout
//   node test/e2e/run.mjs --dir <deploy>  test another checkout of deploy/ (e.g. an older commit)
// Needs Playwright (not a project dependency): npm i --no-save playwright && npx playwright install chromium
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer, PASSWORD } from './server.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch (_) { console.error('Playwright is not installed. Run: npm i --no-save playwright && npx playwright install chromium'); process.exit(2); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argDir = process.argv.indexOf('--dir');
const DEPLOY = path.resolve(argDir > 0 ? process.argv[argDir + 1] : path.join(HERE, '../..'));
const VENDOR = path.resolve(HERE, '../../js/vendor'); // older checkouts load these from a CDN; serve them locally
const AUTH = { Authorization: 'Basic ' + Buffer.from('u:' + PASSWORD).toString('base64') };

const srv = await startServer({ deployDir: DEPLOY });
const BASE = srv.url;
const browser = await chromium.launch();
const rows = [];
const pageErrors = []; // uncaught JS errors from any page, checked at the end
const check = (name, ok, detail = '') => rows.push({ name, ok, detail });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reset = () => fetch(BASE + '/__reset');
const getLog = async () => (await fetch(BASE + '/__log')).json();
const api = (p, o = {}) => fetch(BASE + p, { ...o, headers: { 'Content-Type': 'application/json', ...AUTH, ...(o.headers || {}) } });

async function newPage({ password, clock = false, confirmAnswer = true } = {}) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.notes = [];
  page.on('dialog', d => { page.notes.push(d.type() + ': ' + d.message().slice(0, 70)); (d.type() === 'confirm' && !confirmAnswer) ? d.dismiss() : d.accept(); });
  page.on('pageerror', e => { page.notes.push('PAGEERROR ' + e.message); pageErrors.push(e.message); });
  await page.route(u => !/^(localhost|127\.0\.0\.1)$/.test(u.hostname), r => {
    const u = r.request().url();
    const lib = u.includes('pako') ? 'pako.min.js' : u.includes('qrcode') ? 'qrcode.min.js' : null;
    return lib && fs.existsSync(path.join(VENDOR, lib)) ? r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(VENDOR, lib), 'utf8') }) : r.abort();
  });
  await page.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', e => window.__csp.push(`${e.violatedDirective} <- ${e.blockedURI}`));
  });
  if (password) await page.addInitScript(p => localStorage.setItem('brous_password', p), password);
  if (clock) await page.clock.install({ time: Date.now() });
  return page;
}
const open = async (page, wait = 2500) => { await page.goto(BASE + '/'); await sleep(wait); };

// ---- S1: the first push after a pull needs no 409 round trip
await reset();
{
  const seed = { watched: [], to_watch: [{ id: 5, title: 'Queued', _mediaType: 'movie' }], disliked: [], not_interested: [], synced_at: '2020-06-01T12:00:00.000Z' };
  await api('/api/data?force=1', { method: 'POST', body: JSON.stringify(seed) });
  const mark = (await getLog()).length;
  const page = await newPage({ password: PASSWORD });
  await open(page);
  await page.evaluate(() => addToToWatch({ id: 99, title: 'Edited', _mediaType: 'movie' }));
  await sleep(3500);
  const posts = (await getLog()).slice(mark).filter(e => e.method === 'POST' && e.path === '/api/data');
  check('sync: first push after a pull succeeds without a 409 round trip', posts.length === 1 && posts[0].status === 200 && !posts[0].query.includes('force'),
    posts.map(p => `${p.status}${p.query.includes('force') ? ' force' : ''}`).join(', '));
  await page.context().close();
}

// ---- S2: a rejected password is not retried, so the network is not locked out
await reset();
{
  const page = await newPage({ password: 'stale-wrong-password', clock: true });
  await page.goto(BASE + '/'); await sleep(1200);
  for (let i = 0; i < 12; i++) { await page.clock.runFor(60000); await sleep(250); }
  await page.evaluate(() => { try { addToToWatch({ id: 77, title: 'X', _mediaType: 'movie' }); } catch (_) {} });
  await page.clock.runFor(5000); await sleep(400);
  const gated = (await getLog()).filter(e => /^\/api\/(data|play|llm)/.test(e.path));
  const f = gated.filter(e => e.status === 401).length, l = gated.filter(e => e.status === 429).length;
  check('password: a rejected password is not retried over 12 minutes of polling', f <= 2 && l === 0, `401s=${f}, 429s=${l}`);
  const engine = await api('/api/play/next');
  check('password: the Mac engine (correct password, same IP) is not locked out', engine.status !== 429, `status ${engine.status}`);
  await page.context().close();
}

// ---- S2b: no password at all sends nothing; re-entering one resumes sync
await reset();
{
  const page = await newPage({});
  await open(page);
  check('password: with none saved, no gated request is sent', (await getLog()).filter(e => /^\/api\/(data|play|llm)/.test(e.path)).length === 0);
  await page.context().close();
}
await reset();
{
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.route(u => !/^(localhost|127\.0\.0\.1)$/.test(u.hostname), r => r.abort());
  page.on('dialog', d => (d.type() === 'prompt' ? d.accept(PASSWORD) : d.accept()));
  await page.addInitScript(() => localStorage.setItem('brous_password', 'wrong'));
  await page.goto(BASE + '/'); await sleep(2500);
  await page.evaluate(() => managePassword()); await sleep(2500);
  await page.evaluate(() => addToToWatch({ id: 9, title: 'After', _mediaType: 'movie' })); await sleep(3000);
  const posts = (await getLog()).filter(e => e.method === 'POST' && e.path === '/api/data');
  check('password: entering the right password lifts the block and sync resumes', posts.length >= 1 && posts.at(-1).status === 200, posts.map(p => p.status).join(', ') || 'no POST');
  await ctx.close();
}

// ---- S3: transfer links
await reset();
{
  const page = await newPage({ password: PASSWORD });
  await open(page, 1500);
  const res = await page.evaluate(async () => {
    watchedList = [{ id: 1, title: 'Movie A', _mediaType: 'movie', rating: 5, genre_ids: [27], release_date: '2020-01-01', _ts: 1700000000000 }, { id: 2, title: 'Show B', _mediaType: 'tv', rating: 2, genre_ids: [18] }];
    toWatchList = []; notInterestedList = [{ id: 4, title: 'Passed', _mediaType: 'movie' }];
    dislikedList = [{ id: 3, title: 'Disliked TV', _mediaType: 'tv', genre_ids: [27] }];
    await ensureTransferLibs();
    return expandPayload(JSON.parse(_lzDecompress(_lzCompress(JSON.stringify(minifyPayload())))));
  });
  check('transfer: ratings survive a link round trip', res.watched[0].rating === 5 && res.watched[1].rating === 2, `ratings ${res.watched.map(w => w.rating)}`);
  check('transfer: TV dislikes stay TV, and the passed list is carried', res.disliked[0]._mediaType === 'tv' && res.not_interested.length === 1, JSON.stringify(res.disliked[0]));
  await page.context().close();
}
for (const answer of [true, false]) {
  await reset();
  const page = await newPage({ password: PASSWORD, confirmAnswer: answer });
  await open(page, 1500);
  const link = await page.evaluate(async (base) => {
    watchedList = [{ id: 1, title: 'Movie A', _mediaType: 'movie', rating: 5, genre_ids: [27], release_date: '2020-01-01' }];
    toWatchList = []; dislikedList = []; notInterestedList = [];
    await ensureTransferLibs();
    return base + '/?t=' + _lzCompress(JSON.stringify(minifyPayload()));
  }, BASE);
  await page.evaluate(() => { watchedList = [{ id: 50, title: 'Local only', _mediaType: 'movie', rating: 3, genre_ids: [] }]; });
  await sleep(300); await fetch(BASE + '/__reset');
  await page.evaluate(l => importFromTransferLink(l), link); await sleep(1500);
  const after = await page.evaluate(() => watchedList.map(x => ({ id: x.id, rating: x.rating })));
  const posts = (await getLog()).filter(e => e.method === 'POST' && e.path === '/api/data');
  const asked = page.notes.some(n => n.startsWith('confirm'));
  if (answer) {
    check('transfer: loading a link asks first, keeps ratings, and saves without forcing', asked && after.length === 1 && after[0].rating === 5 && posts.length > 0 && posts.every(p => !p.query.includes('force')),
      `asked=${asked} ${JSON.stringify(after)} posts=${posts.map(p => p.status + (p.query.includes('force') ? ' force' : ''))}`);
  } else {
    check('transfer: declining leaves the library untouched and saves nothing', asked && after.length === 1 && after[0].id === 50 && posts.length === 0, `asked=${asked} ${JSON.stringify(after)} posts=${posts.length}`);
  }
  await page.context().close();
}

// ---- S5: a title deleted on another device stays deleted after a manual Sync
await reset();
{
  await api('/api/data?force=1', { method: 'POST', body: JSON.stringify({ watched: [], to_watch: [{ id: 1, title: 'One', _mediaType: 'movie' }, { id: 2, title: 'Two', _mediaType: 'movie' }], disliked: [], not_interested: [] }) });
  const a = await newPage({ password: PASSWORD }); const b = await newPage({ password: PASSWORD });
  await open(a); await open(b);
  await a.evaluate(() => removeFromToWatch(2, 'movie')); await sleep(3000);
  await b.evaluate(() => navSync()); await sleep(2500);
  const bIds = await b.evaluate(() => toWatchList.map(x => x.id));
  const server = await (await api('/api/data')).json();
  const sIds = (server.to_watch || []).map(x => x.id);
  check('sync: a title deleted on device A is not brought back by device B syncing', bIds.join() === '1' && sIds.join() === '1', `device B has [${bIds}], cloud has [${sIds}]`);
  await a.context().close(); await b.context().close();
}

// ---- S6: nothing is blocked by the CSP, and the transfer QR draws from the bundled library
if (srv.hasHeaders) {
  await reset();
  const page = await newPage({ password: PASSWORD });
  await open(page, 2500);
  const out = await page.evaluate(async () => {
    watchedList = [{ id: 1, title: 'A', _mediaType: 'movie', rating: 4, genre_ids: [27] }];
    // touch a few more screens so the policy is exercised beyond first paint
    for (const step of [() => showSettings('data'), () => switchMainTab('browse'), () => switchMainTab('curator'), () => switchMainTab('foryou')]) { try { step(); } catch (_) {} }
    showTransferModal(); await generateTransferLink(); await new Promise(r => setTimeout(r, 600));
    return { canvas: !!document.querySelector('#transfer-qr-area canvas'), pako: typeof pako, qr: typeof QRCode, csp: window.__csp };
  });
  check('csp: the app loads and the QR code draws with no policy violations', out.canvas && out.pako !== 'undefined' && out.qr !== 'undefined' && out.csp.length === 0, `canvas=${out.canvas} pako=${out.pako} qr=${out.qr} violations=${JSON.stringify(out.csp)}`);
  await page.context().close();
}

// ---- S7: the Curator
await reset();
{
  const page = await newPage({ password: PASSWORD });
  await open(page, 2000);
  await page.evaluate(async () => { document.getElementById('curator-input').value = 'give me picks'; await sendToCurator(); });
  await sleep(800);
  const reply = await page.evaluate(() => [...document.querySelectorAll('.curator-text')].map(e => e.textContent).join('\n'));
  check('curator: a streamed reply split across network chunks arrives complete', reply.includes('Two for you, in the order I would watch them.') && reply.includes('SUGGESTED: ["Dark", "Hereditary"]'), JSON.stringify(reply).slice(0, 120));
  const rows2 = await page.evaluate(() => document.querySelectorAll('.curator-pick-row').length);
  check('curator: both suggestions become cards', rows2 === 2, `cards=${rows2}`);
  await page.evaluate(() => { const r = [...document.querySelectorAll('.curator-pick-row')].find(x => x.textContent.includes('Dark')); r && r.querySelector('[data-add-towatch]').click(); });
  await sleep(800);
  const added = await page.evaluate(() => toWatchList.map(x => ({ id: x.id, type: x._mediaType })));
  check('curator: a TV suggestion is saved as TV with its real id, not as a movie', added.length === 1 && added[0].id === 70523 && added[0].type === 'tv', JSON.stringify(added));
  await page.evaluate(async () => { document.getElementById('curator-input').value = 'BATCHTEST'; await sendToCurator(); });
  await sleep(800);
  const batch = await page.evaluate(() => ({ pwned: window.__pwned === 1, stars: [...document.querySelectorAll('.curator-pick-row input[type=checkbox]')].map(c => c.parentElement.textContent.replace(/\s+/g, ' ').trim()), injected: !!document.querySelector('.curator-pick-row img[src="x"]') }));
  check('curator: a model-supplied rating cannot inject markup and is forced to a valid value', !batch.pwned && !batch.injected && batch.stars.every(s => /\b[1-5]★/.test(s)), JSON.stringify(batch));
  await page.context().close();
}

check('no uncaught JavaScript errors on any page', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
await browser.close();
await srv.close();
console.log(`\n=== ${DEPLOY} ===`);
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '\n        ' + r.detail : ''}`);
console.log(`${rows.filter(r => r.ok).length}/${rows.length} passed`);
process.exit(rows.every(r => r.ok) ? 0 : 1);
