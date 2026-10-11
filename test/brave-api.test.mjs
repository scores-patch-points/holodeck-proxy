import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { tuning } from '../src/tuning.js';

tuning.retryMs = 0;

const calls = [];
const stub = (handler) => { calls.length = 0; globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); }; };
const text = (body, status = 200, headers = {}) => new Response(body, { status, headers });
const get = (path, env) => worker.fetch(new Request('https://proxy.test' + path), env);
const body = async (r) => JSON.parse(await r.text());

const KEY = 'BSA-test-secret-key-123';
const API = {
  web: { results: [
    { title: 'Best <strong>Banana</strong> Bread', url: 'https://sallysbakingaddiction.com/best-banana-bread-recipe/', description: 'Super moist &amp; buttery.', extra_snippets: ['Bake 60 minutes.', 'Second extra.'], meta_url: { hostname: 'www.sallysbakingaddiction.com' } },
    { title: 'Banana Bread I', url: 'https://en.wikibooks.org/wiki/Cookbook:Banana_Bread_I', description: 'A classic loaf.', meta_url: { hostname: 'en.wikibooks.org' } },
    { title: 'bad url', url: 'javascript:alert(1)', description: 'x' },
    { title: '', url: 'https://notitle.example/', description: 'x' },
  ] },
};
const DDG = '<div class="result results_links results_links_deep web-result "><h2 class="result__title">' +
  '<a class="result__a" href="https://translate.google.com/website?sl=auto&amp;u=https://duckduckgo.com/l/?uddg%3Dhttps://fallback.example/p%26rut%3Dabc">Fallback result</a></h2>' +
  '<a class="result__snippet" href="x">From the keyless engine</a></div>';

test('with a key, /search?scope=web asks the Brave Search API first and never touches the keyless engines', async () => {
  stub((url) => text(JSON.stringify(API)));
  const r = await get('/search?scope=web&q=' + encodeURIComponent('banana bread recipe'), { BRAVE_API_KEY: KEY });
  assert.equal(r.status, 200);
  const j = await body(r);
  assert.equal(j.engine, 'Brave Search API');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?/);
  assert.match(calls[0].url, /q=banana\+bread\+recipe/);
  assert.equal(calls[0].init.headers['X-Subscription-Token'], KEY, 'the key goes to Brave, in the header');
  assert.doesNotMatch(calls[0].url, /BSA-test/, 'and never in the URL');
  assert.equal(j.count, 2, 'a non-http URL and a title-less row are dropped');
  assert.equal(j.results[0].title, 'Best Banana Bread');
  assert.equal(j.results[0].source, 'sallysbakingaddiction.com');
  assert.equal(j.results[0].snippet, 'Super moist & buttery. Bake 60 minutes.', 'description plus one extra snippet, entities decoded');
});

test('API failure (429, 500, 401, bad JSON, no results) falls back to the keyless engines — and the key never appears in any response', async () => {
  for (const apiAnswer of [text('', 429), text('', 500), text('{"error":"bad key BSA-test-secret-key-123"}', 401), text('<html>', 200), text(JSON.stringify({ web: { results: [] } }))]) {
    stub((url) => (/api\.search\.brave\.com/.test(url) ? apiAnswer.clone() : text(DDG)));
    const r = await get('/search?scope=web&q=banana', { BRAVE_API_KEY: KEY });
    const raw = await r.text();
    assert.equal(r.status, 200, raw);
    assert.equal(JSON.parse(raw).engine, 'DuckDuckGo');
    assert.doesNotMatch(raw, /BSA-test-secret/, 'the key is never echoed');
    assert.ok(calls.some((c) => /translate\.goog/.test(c.url)), 'the keyless engine was asked');
  }
});

test('when the API and both keyless engines fail, the error names each failure and still never carries the key', async () => {
  stub(() => text('', 500));
  const r = await get('/search?scope=web&q=banana', { BRAVE_API_KEY: KEY });
  const raw = await r.text();
  assert.equal(r.status, 502);
  assert.match(raw, /Brave Search API answered 500/);
  assert.doesNotMatch(raw, /BSA-test-secret/);
});

test('without a key the behaviour is exactly as before: only the keyless engines are asked', async () => {
  stub(() => text(DDG));
  const r = await get('/search?scope=web&q=banana', {});
  assert.equal(r.status, 200);
  assert.ok(calls.every((c) => !/api\.search\.brave\.com/.test(c.url)));
  const r2 = await get('/search?scope=web&q=banana');   // env undefined, as in the older tests
  assert.equal(r2.status, 200);
});

test('an explicit ?engine=ddg|brave bypasses the API (a caller asking for a specific engine gets that engine)', async () => {
  stub(() => text(DDG));
  await get('/search?scope=web&q=banana&engine=ddg', { BRAVE_API_KEY: KEY });
  assert.ok(calls.every((c) => !/api\.search\.brave\.com/.test(c.url)));
});

test('a blank or whitespace key is treated as no key', async () => {
  stub(() => text(DDG));
  await get('/search?scope=web&q=banana', { BRAVE_API_KEY: '   ' });
  assert.ok(calls.every((c) => !/api\.search\.brave\.com/.test(c.url)));
});

test('the index lists the keyed engine only as a note, never the key', async () => {
  const r = await body(await get('/', { BRAVE_API_KEY: KEY }));
  assert.ok(!JSON.stringify(r).includes('BSA-test'));
});
