import test from 'node:test';
import assert from 'node:assert/strict';
import { loadWorker, FakeKV, basic } from './helpers.mjs';

const worker = await loadWorker();
const ORIGIN = 'https://brous-movie-engine.pages.dev';
const PASSWORD = 'secret';

const freshEnv = (extra = {}) => ({ PASSWORD, DATA_KV: new FakeKV(), TMDB_TOKEN: 'tmdbkey', XAI_TOKEN: 'xaikey', ...extra });
const req = (path, { method = 'GET', body, auth = basic(PASSWORD), headers = {} } = {}) =>
  new Request(ORIGIN + path, {
    method,
    headers: { Origin: ORIGIN, ...(auth ? { Authorization: auth } : {}), ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
const call = (env, path, opts) => worker.fetch(req(path, opts), env);

// Replace fetch for the duration of one test and put it back afterwards.
async function withFetch(impl, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return impl(url, init); };
  try { return await fn(calls); } finally { globalThis.fetch = real; }
}

// ---------------------------------------------------------------- password
test('password: missing and wrong are 401, correct is accepted', async () => {
  const env = freshEnv();
  assert.equal((await call(env, '/api/data', { auth: null })).status, 401);
  assert.equal((await call(env, '/api/data', { auth: basic('nope') })).status, 401);
  assert.equal((await call(env, '/api/data')).status, 200);
});

test('password: a password with a colon in it still works', async () => {
  const env = freshEnv({ PASSWORD: 'a:b:c' });
  assert.equal((await call(env, '/api/data', { auth: basic('a:b:c') })).status, 200);
});

test('password: non-ASCII passwords work from a browser (UTF-8) and from simple clients (Latin-1)', async () => {
  const env = freshEnv({ PASSWORD: 'pässwörd' });
  assert.equal((await call(env, '/api/data', { auth: basic('pässwörd', 'utf8') })).status, 200);
  assert.equal((await call(env, '/api/data', { auth: basic('pässwörd', 'latin1') })).status, 200);
  assert.equal((await call(env, '/api/data', { auth: basic('passwörd', 'utf8') })).status, 401);
});

test('password: fails closed when no PASSWORD secret is configured', async () => {
  const env = freshEnv({ PASSWORD: undefined });
  assert.equal((await call(env, '/api/data')).status, 500);
});

test('password: 8 wrong attempts lock the IP out, even for the right password', async () => {
  const env = freshEnv();
  for (let i = 0; i < 8; i++) assert.equal((await call(env, '/api/data', { auth: basic('bad') })).status, 401);
  assert.equal((await call(env, '/api/data', { auth: basic('bad') })).status, 429);
  assert.equal((await call(env, '/api/data')).status, 429);
});

// ---------------------------------------------------------------- data sync
test('sync: GET returns the server saved_at as synced_at, so the next push is accepted', async () => {
  const env = freshEnv();
  const saved = await (await call(env, '/api/data?force=1', { method: 'POST', body: { watched: [{ id: 1 }], synced_at: '2020-01-01T00:00:00.000Z' } })).json();
  const pulled = await (await call(env, '/api/data')).json();
  assert.equal(pulled.synced_at, saved.saved_at);
  const ok = await call(env, '/api/data', { method: 'POST', body: { watched: [], base_synced_at: pulled.synced_at } });
  assert.equal(ok.status, 200);
});

test('sync: also fixes data stored before the change (payload synced_at is the writer clock)', async () => {
  const env = freshEnv();
  await env.DATA_KV.put('roki_data_v1', JSON.stringify({ watched: [], synced_at: '2019-05-05T00:00:00.000Z' }));
  await env.DATA_KV.put('roki_data_v1_meta', JSON.stringify({ saved_at: '2019-05-05T00:00:07.123Z', count: 0 }));
  const pulled = await (await call(env, '/api/data')).json();
  assert.equal(pulled.synced_at, '2019-05-05T00:00:07.123Z');
});

test('sync: a genuinely stale push is rejected with 409, and force bypasses it', async () => {
  const env = freshEnv();
  await call(env, '/api/data?force=1', { method: 'POST', body: { watched: [] } });
  const stale = await call(env, '/api/data', { method: 'POST', body: { watched: [], base_synced_at: '2020-01-01T00:00:00.000Z' } });
  assert.equal(stale.status, 409);
  const forced = await call(env, '/api/data?force=1', { method: 'POST', body: { watched: [], base_synced_at: '2020-01-01T00:00:00.000Z' } });
  assert.equal(forced.status, 200);
});

test('sync: a body that is not a JSON object is a clean 400, not a crash', async () => {
  const env = freshEnv();
  for (const body of ['null', '[]', '"text"', '42', 'not json']) {
    const r = await call(env, '/api/data?force=1', { method: 'POST', body });
    assert.equal(r.status, 400, `body ${body}`);
  }
});

test('sync: profile ids are whitelisted and kept separate', async () => {
  const env = freshEnv();
  assert.equal((await call(env, '/api/data?profile=../x')).status, 400);
  await call(env, '/api/data?force=1&profile=bradlee', { method: 'POST', body: { watched: [{ id: 9 }] } });
  const mine = await (await call(env, '/api/data')).json();
  const theirs = await (await call(env, '/api/data?profile=bradlee')).json();
  assert.deepEqual(mine.watched, undefined);
  assert.deepEqual(theirs.watched, [{ id: 9 }]);
});

test('sync: an ordinary save does not overwrite a recent backup, a forced one does', async () => {
  const env = freshEnv();
  const save = (body, force) => call(env, '/api/data' + (force ? '?force=1' : ''), { method: 'POST', body });
  const latest = async () => (await (await call(env, '/api/data')).json()).synced_at;
  await save({ marker: 'v1', watched: [] }, true);
  await save({ marker: 'v2', watched: [], base_synced_at: await latest() });        // snapshots v1 (no backup yet)
  await save({ marker: 'BAD', watched: [], base_synced_at: await latest() });       // within 30 minutes: backup stays
  await save({ marker: 'v4', watched: [], base_synced_at: await latest() });
  assert.equal((await (await call(env, '/api/data/backup')).json()).marker, 'v1');
  await save({ marker: 'v5', watched: [] }, true);                                   // forced: snapshots v4
  assert.equal((await (await call(env, '/api/data/backup')).json()).marker, 'v4');
});

test('sync: the backup refreshes once it is older than 30 minutes', async () => {
  const env = freshEnv();
  await call(env, '/api/data?force=1', { method: 'POST', body: { marker: 'v1' } });
  await call(env, '/api/data?force=1', { method: 'POST', body: { marker: 'v2' } }); // backup = v1
  await env.DATA_KV.put('roki_data_v1_backup_meta', JSON.stringify({ at: Date.now() - 31 * 60 * 1000 }));
  const meta = await (await call(env, '/api/data')).json();
  await call(env, '/api/data', { method: 'POST', body: { marker: 'v3', base_synced_at: meta.synced_at } }); // backup = v2
  assert.equal((await (await call(env, '/api/data/backup')).json()).marker, 'v2');
});

// ---------------------------------------------------------------- TMDB proxy
test('tmdb: GET on /3/ passes through with the token and CORS headers', async () => {
  await withFetch(async () => new Response('{"results":[1]}', { status: 200, headers: { 'content-type': 'application/json' } }), async (calls) => {
    const r = await call(freshEnv(), '/api/tmdb/3/movie/603?language=en-US', { auth: null });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { results: [1] });
    assert.match(calls[0].url, /^https:\/\/api\.themoviedb\.org\/3\/movie\/603\?language=en-US&api_key=tmdbkey$/);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  });
});

test('tmdb: only GET, only the v3 API', async () => {
  await withFetch(async () => new Response('{}'), async (calls) => {
    const env = freshEnv();
    assert.equal((await call(env, '/api/tmdb/3/list', { method: 'POST', body: {}, auth: null })).status, 405);
    assert.equal((await call(env, '/api/tmdb/3/list', { method: 'DELETE', auth: null })).status, 405);
    assert.equal((await call(env, '/api/tmdb/4/account', { auth: null })).status, 400);
    assert.equal((await call(env, '/api/tmdb/3/../4/account', { auth: null })).status, 400);
    assert.equal((await call(env, '/api/tmdb/3/movie%2F..%2F..', { auth: null })).status, 400);
    assert.equal(calls.length, 0, 'nothing reached TMDB');
  });
});

// ---------------------------------------------------------------- LLM proxy
const chat = (extra = {}) => ({ model: 'grok-4.3', messages: [{ role: 'user', content: 'hi' }], ...extra });

test('llm: needs the password and a POST', async () => {
  const env = freshEnv();
  assert.equal((await call(env, '/api/llm', { method: 'POST', body: chat(), auth: null })).status, 401);
  assert.equal((await call(env, '/api/llm')).status, 405);
});

test('llm: forwards only known fields, caps max_tokens, and uses the server key', async () => {
  await withFetch(async () => new Response('{"choices":[]}', { status: 200, headers: { 'content-type': 'application/json' } }), async (calls) => {
    const r = await call(freshEnv(), '/api/llm', { method: 'POST', body: chat({ max_tokens: 999999, n: 50, tools: [{}], api_key: 'sneaky', temperature: 0.8 }) });
    assert.equal(r.status, 200);
    const sent = JSON.parse(calls[0].init.body);
    assert.deepEqual(Object.keys(sent).sort(), ['max_tokens', 'messages', 'model', 'temperature']);
    assert.equal(sent.max_tokens, 4000);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer xaikey');
  });
});

test('llm: rejects a request it should not forward', async () => {
  await withFetch(async () => new Response('{}'), async (calls) => {
    const env = freshEnv();
    const bad = [
      chat({ model: 'gpt-4o' }),
      chat({ model: 42 }),
      { model: 'grok-4.3' },
      { model: 'grok-4.3', messages: [] },
      { model: 'grok-4.3', messages: [{ role: 'tool', content: 'x' }] },
      { model: 'grok-4.3', messages: [{ role: 'user', content: { a: 1 } }] },
      { model: 'grok-4.3', messages: Array.from({ length: 41 }, () => ({ role: 'user', content: 'x' })) },
      { model: 'grok-4.3', messages: [{ role: 'user', content: 'x'.repeat(130000) }] },
    ];
    for (const body of bad) assert.equal((await call(env, '/api/llm', { method: 'POST', body })).status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal(calls.length, 0, 'nothing reached xAI');
  });
});

test('llm: defaults the model and token budget when they are missing', async () => {
  await withFetch(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }), async (calls) => {
    await call(freshEnv(), '/api/llm', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } });
    const sent = JSON.parse(calls[0].init.body);
    assert.equal(sent.model, 'grok-4.3');
    assert.equal(sent.max_tokens, 2000);
  });
});

test('llm: an unreachable upstream is a JSON 502 with CORS headers, not a crash', async () => {
  await withFetch(async () => { throw new Error('connection reset'); }, async () => {
    const r = await call(freshEnv(), '/api/llm', { method: 'POST', body: chat() });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /connection reset/);
    assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  });
});

test('llm: a non-JSON upstream body is a JSON 502', async () => {
  await withFetch(async () => new Response('<html>bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }), async () => {
    const r = await call(freshEnv(), '/api/llm', { method: 'POST', body: chat() });
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /non-JSON/);
  });
});

test('llm: an upstream error keeps its status even when streaming was requested', async () => {
  await withFetch(async () => new Response('{"error":"bad key"}', { status: 401, headers: { 'content-type': 'application/json' } }), async () => {
    const r = await call(freshEnv(), '/api/llm', { method: 'POST', body: chat({ stream: true }) });
    assert.equal(r.status, 401);
    assert.deepEqual(await r.json(), { error: 'bad key' });
  });
});

test('llm: a streaming reply is piped through as an event stream', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  await withFetch(async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }), async (calls) => {
    const r = await call(freshEnv(), '/api/llm', { method: 'POST', body: chat({ stream: true }) });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/event-stream');
    assert.equal(await r.text(), sse);
    assert.equal(JSON.parse(calls[0].init.body).stream, true);
  });
});

// ---------------------------------------------------------------- misc
test('health check answers without a password', async () => {
  const r = await call(freshEnv(), '/api/health', { auth: null });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).ok, true);
});

test('CORS: a known origin is echoed back, an unknown one is not', async () => {
  const env = freshEnv();
  const ok = await worker.fetch(new Request(ORIGIN + '/api/health', { headers: { Origin: 'https://brous-movie-engine.pages.dev' } }), env);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://brous-movie-engine.pages.dev');
  const other = await worker.fetch(new Request(ORIGIN + '/api/health', { headers: { Origin: 'https://evil.example' } }), env);
  assert.notEqual(other.headers.get('access-control-allow-origin'), 'https://evil.example');
});
