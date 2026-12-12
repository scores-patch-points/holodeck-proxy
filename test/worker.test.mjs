import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { tuning } from '../src/tuning.js';

tuning.retryMs = 0;

// Stub fetch: each test says how upstream answers; every outbound call is recorded.
const calls = [];
const stub = (handler) => { calls.length = 0; globalThis.fetch = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); }; };
const text = (body, status = 200, headers = {}) => new Response(body, { status, headers });
const get = (path, init) => worker.fetch(new Request('https://proxy.test' + path, init));
const body = async (r) => JSON.parse(await r.text());

const DDG = '<div class="result results_links results_links_deep web-result "><h2 class="result__title">' +
  '<a class="result__a" href="https://translate.google.com/website?sl=auto&amp;u=https://duckduckgo.com/l/?uddg%3Dhttps://wpln.org/post/a/%26rut%3Dabc">A <b>title</b></a></h2>' +
  '<a class="result__snippet" href="x">A snippet</a></div>';

test('preflight answers 204 with CORS; other methods get 405; unknown paths 404 with the known paths', async () => {
  const pre = await get('/raw', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.equal((await get('/raw?url=https://a.test', { method: 'POST' })).status, 405);
  const nf = await get('/nope');
  assert.equal(nf.status, 404);
  assert.deepEqual((await body(nf)).detail.paths, ['/raw', '/search', '/yt']);
  const index = await body(await get('/'));
  assert.equal(index.name, 'holodeck-proxy');
  assert.ok(index.endpoints['/yt?v=<id or url>&lang=en']);
});

test('/raw relays status and body, never forwards caller identity, and /?url= still works', async () => {
  stub(() => text('<html>hello</html>', 200, { 'content-type': 'text/html', 'set-cookie': 'sid=1', 'x-secret': 'no' }));
  const r = await get('/raw?url=' + encodeURIComponent('https://example.com/a?b=1'), {
    headers: { cookie: 'sid=me', authorization: 'Bearer x', referer: 'https://me.test/', origin: 'https://me.test', 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4', 'if-none-match': 'W/"e"' },
  });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '<html>hello</html>');
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(r.headers.get('content-type'), 'text/html');
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(r.headers.get('x-secret'), null);
  const sent = new Headers(calls[0].init.headers);
  assert.equal(calls[0].url, 'https://example.com/a?b=1');
  for (const h of ['cookie', 'authorization', 'referer', 'origin', 'x-forwarded-for', 'cf-connecting-ip']) assert.equal(sent.get(h), null, h);
  assert.equal(sent.get('if-none-match'), 'W/"e"');
  assert.match(sent.get('user-agent'), /^Mozilla\/5\.0 \(Macintosh.*Chrome\/143/);
  assert.doesNotMatch(sent.get('user-agent'), /bot/i);

  stub(() => text('legacy'));
  assert.equal(await (await get('/?url=' + encodeURIComponent('https://example.com/'))).text(), 'legacy');
});

test('/raw returns provenance headers (final url, fetched at, redirect flag) and still stores nothing', async () => {
  const resp = new Response('<html>hello</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  Object.defineProperty(resp, 'url', { value: 'https://example.com/final' });
  Object.defineProperty(resp, 'redirected', { value: true });
  stub(() => resp);
  const r = await get('/raw?url=' + encodeURIComponent('https://example.com/start'));
  assert.equal(r.headers.get('x-final-url'), 'https://example.com/final');
  assert.equal(r.headers.get('x-redirected'), 'true');
  assert.match(r.headers.get('x-fetched-at') || '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(r.headers.get('access-control-expose-headers') || '', /x-final-url/);
});

test('/raw rejects a missing, malformed or non-http url and reports upstream failure as 502', async () => {
  assert.equal((await get('/raw')).status, 400);
  assert.equal((await get('/raw?url=not-a-url')).status, 400);
  assert.equal((await get('/raw?url=' + encodeURIComponent('ftp://example.com/x'))).status, 400);
  assert.equal((await get('/raw?url=' + encodeURIComponent('file:///etc/passwd'))).status, 400);
  stub(() => { throw new Error('boom'); });
  const r = await get('/raw?url=' + encodeURIComponent('https://example.com/'));
  assert.equal(r.status, 502);
  assert.match(await r.text(), /Fetch failed: boom/);
  stub(() => text('ok'));
  assert.equal((await get('/raw?url=' + encodeURIComponent('https://example.com/') + '&timeout=abc')).status, 200); // a bad timeout must not abort the fetch
});

test('/search validates scope and query, and never caches', async () => {
  const badScope = await get('/search?scope=bing&q=x');
  assert.equal(badScope.status, 400);
  assert.deepEqual((await body(badScope)).detail.scopes, ['web', 'news', 'youtube']);
  assert.equal((await get('/search?scope=web')).status, 400);
  assert.equal((await get('/search?scope=web&q=%20%20')).status, 400);
  stub(() => text(DDG));
  assert.equal((await get('/search?scope=web&q=x')).headers.get('cache-control'), 'no-store');
});

// Real Brave markup (classes trimmed to the ones the parser reads), as Translate serves it.
const brave = (target, title, site, snippet) =>
  '<div class="snippet svelte-jmfu5f" data-pos="0" data-type="web" data-keynav="true"><div class="result-body"><div class="result-content">' +
  `<a href="https://translate.google.com/website?sl=auto&amp;tl=en&amp;hl=en&amp;u=${target}" target="_self" class="svelte-14r20fy l1">` +
  `<div class="site-name-content svelte-on1hvy"><div class="desktop-small-semibold t-secondary text-ellipsis"> ${site} </div></div>` +
  `<div class="title search-snippet-title line-clamp-1 svelte-14r20fy" title="${title}"> ${title} </div></a>` +
  `<div class="generic-snippet svelte-1cwdgg3"><div class="content desktop-default-regular t-primary line-clamp-dynamic svelte-1cwdgg3">${snippet}</div></div></div></div></div>`;
const BRAVE = '<section id="mixed-main">' +
  brave('https://fox17.com/news/local/x', 'Pedestrian deaths in Nashville rise to 40 in 2023', 'Fox 17', '<span class="t-secondary">January 2, 2024 -</span> <strong>About one week</strong> earlier.') +
  brave('https://www.wkrn.com/news/y/', 'Nashville&#x27;s pedestrian safety', 'WKRN', 'Second.') + '</section>';
const byEngine = (braveReply, ddgReply) => (url) => (url.includes('search-brave-com') ? braveReply(url) : ddgReply(url));
const BOT = () => text('<html>Unfortunately, bots use DuckDuckGo too. anomaly</html>', 202);
const THROTTLED = () => text('Too many requests', 429);

const hostOf = (c) => new URL(c.url).hostname.split('.')[0];

test('/search?scope=web asks DuckDuckGo first, through translate.goog, and returns clean JSON', async () => {
  stub(byEngine(() => text(BRAVE), () => text(DDG)));
  const r = await get('/search?scope=web&q=' + encodeURIComponent('nashville pedestrian deaths'));
  assert.equal(r.status, 200);
  const j = await body(r);
  assert.equal(j.engine, 'DuckDuckGo');
  assert.deepEqual(j.results, [{ title: 'A title', url: 'https://wpln.org/post/a/', snippet: 'A snippet', source: 'wpln.org' }]);
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.hostname, 'html-duckduckgo-com.translate.goog');
  assert.equal(u.searchParams.get('q'), 'nashville pedestrian deaths');
  assert.equal(u.searchParams.get('_x_tr_sl'), 'auto');
  assert.equal(u.searchParams.get('kl'), 'us-en');
});

test('web scope falls back to Brave when DuckDuckGo shows its bot check; engine= pins one engine', async () => {
  stub(byEngine(() => text(BRAVE), BOT));
  const j = await body(await get('/search?scope=web&q=x'));
  assert.equal(j.engine, 'Brave Search');
  assert.equal(j.count, 2);
  assert.deepEqual(j.results[0], { title: 'Pedestrian deaths in Nashville rise to 40 in 2023', url: 'https://fox17.com/news/local/x', snippet: 'January 2, 2024 - About one week earlier.', source: 'Fox 17' });
  assert.equal(j.results[1].title, "Nashville's pedestrian safety");
  assert.deepEqual(calls.map(hostOf), ['html-duckduckgo-com', 'search-brave-com']);
  assert.equal(new URL(calls[1].url).searchParams.get('q'), 'x');

  stub(byEngine(() => text(BRAVE), () => text(DDG)));
  const pinned = await body(await get('/search?scope=web&q=x&engine=ddg&kl=de-de'));
  assert.equal(pinned.engine, 'DuckDuckGo');
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).searchParams.get('kl'), 'de-de');
  await get('/search?scope=web&q=x&engine=ddg&kl=evil');
  assert.equal(new URL(calls.at(-1).url).searchParams.get('kl'), 'us-en'); // a bad region is ignored, not forwarded
  assert.equal((await body(await get('/search?scope=web&q=x&engine=brave'))).engine, 'Brave Search');
  assert.equal(hostOf(calls.at(-1)), 'search-brave-com');
});

test('web scope interleaves its bounded attempts, skips an engine that hard-fails, and gives up honestly', async () => {
  let d = 0;
  stub(byEngine(THROTTLED, () => (++d === 1 ? BOT() : text(DDG))));
  const ok = await body(await get('/search?scope=web&q=x'));
  assert.equal(ok.engine, 'DuckDuckGo');
  assert.deepEqual(calls.map(hostOf), ['html-duckduckgo-com', 'search-brave-com', 'html-duckduckgo-com'], 'ddg, brave, ddg: each retry is a different chance');

  stub(byEngine(THROTTLED, BOT));
  const blocked = await get('/search?scope=web&q=x');
  assert.equal(blocked.status, 502);
  assert.match((await body(blocked)).detail, /DuckDuckGo showed its bot check \(status 202\); Brave Search answered 429/);
  assert.deepEqual(calls.map(hostOf), ['html-duckduckgo-com', 'search-brave-com', 'html-duckduckgo-com', 'search-brave-com']);
  assert.equal(calls.length, tuning.tries * 2, 'bounded: no retry storm');

  stub(byEngine(() => text(BRAVE), () => text('bad request', 400)));
  assert.equal((await body(await get('/search?scope=web&q=x'))).engine, 'Brave Search');
  assert.deepEqual(calls.map(hostOf), ['html-duckduckgo-com', 'search-brave-com'], 'a 400 is not retried');

  stub(byEngine(() => text(BRAVE), () => { throw new Error('network down'); }));
  assert.equal((await body(await get('/search?scope=web&q=x'))).engine, 'Brave Search', 'an unreachable engine is skipped, not fatal');

  stub(() => text('<html>weird 200 page</html>'));
  assert.match((await body(await get('/search?scope=web&q=x'))).detail, /DuckDuckGo did not return a results page; Brave Search did not return a results page/);

  stub(byEngine(() => text(BRAVE), () => text('<div class="no-results">No results.</div>')));
  const none = await body(await get('/search?scope=web&q=x'));
  assert.equal(none.count, 0, 'a real empty answer is an answer, not a reason to ask another engine');
  assert.equal(none.engine, 'DuckDuckGo');
  assert.equal(calls.length, 1);

  stub(byEngine(() => text('<p>No results found for your query</p>'), BOT));
  assert.equal((await body(await get('/search?scope=web&q=x&engine=brave'))).count, 0);
});

test('/search?scope=news and youtube parse their sources', async () => {
  stub(() => text('<rss><channel><item><title>T</title><link>http://www.bing.com/news/apiclick.aspx?url=https%3a%2f%2fex.com%2fa&amp;c=1</link><description>D</description><pubDate>Mon, 28 Sep 2026 09:07:00 GMT</pubDate><News:Source>Ex</News:Source></item></channel></rss>'));
  const n = await body(await get('/search?scope=news&q=x'));
  assert.equal(n.engine, 'Bing News');
  assert.equal(n.results[0].url, 'https://ex.com/a');
  stub(() => text('<html>' + 'ytInitialData = {"a":[{"videoRenderer":{"videoId":"H9thTWbhgqA","title":{"runs":[{"text":"T"}]},"ownerText":{"runs":[{"text":"Chan"}]},"lengthText":{"simpleText":"2:48"}}}]};</script>'));
  const y = await body(await get('/search?scope=youtube&q=x'));
  assert.equal(y.results[0].id, 'H9thTWbhgqA');
  assert.equal(y.results[0].source, 'Chan');
  stub(() => text('<html>consent wall</html>'));
  assert.equal((await get('/search?scope=youtube&q=x')).status, 502);
});

const PLAYER = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Song', author: 'Artist', lengthSeconds: '213', shortDescription: 'The description.', viewCount: '5' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&sig=SECRET' }] } } };
const XML = '<timedtext format="3"><body><p t="1000" d="2000">Hello there</p><p t="3000" d="1500">It&#39;s me</p></body></timedtext>';
const ytStub = (xml = XML) => stub((url) => (url.includes('/youtubei/v1/player') ? text(JSON.stringify(PLAYER)) : text(xml)));

test('/yt returns metadata, description and parsed captions, asking YouTube as the VR client', async () => {
  ytStub();
  const r = await body(await get('/yt?v=' + encodeURIComponent('https://youtu.be/dQw4w9WgXcQ')));
  assert.equal(r.title, 'Song');
  assert.equal(r.description, 'The description.');
  assert.equal(r.lengthSeconds, 213);
  assert.deepEqual(r.track, { lang: 'en', kind: '', name: 'English' });
  assert.deepEqual(r.segments, [{ start: 1, dur: 2, text: 'Hello there' }, { start: 3, dur: 1.5, text: "It's me" }]);
  assert.equal(r.text, "Hello there It's me");
  assert.equal(r.parsed, true);
  assert.equal(r.captionXml, undefined);
  assert.equal(JSON.stringify(r).includes('SECRET'), false); // signed caption URLs are not handed out
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(JSON.parse(calls[0].init.body).context.client.clientName, 'ANDROID_VR');
  assert.equal(JSON.parse(calls[0].init.body).videoId, 'dQw4w9WgXcQ');
});

test('/yt: raw=1 and oversized caption XML come back unparsed; bad ids, unplayable videos and missing captions are explained', async () => {
  ytStub();
  const raw = await body(await get('/yt?v=dQw4w9WgXcQ&raw=1'));
  assert.equal(raw.parsed, false);
  assert.equal(raw.captionXml, XML);
  assert.deepEqual(raw.segments, []);
  ytStub('<timedtext><body>' + '<p t="1" d="1">x</p>'.repeat(20000) + '</body></timedtext>');
  const big = await body(await get('/yt?v=dQw4w9WgXcQ'));
  assert.equal(big.parsed, false);
  assert.ok(big.captionXml.length > 350000);

  assert.equal((await get('/yt?v=nope')).status, 400);
  assert.equal((await get('/yt')).status, 400);

  stub(() => text(JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } })));
  const blocked = await get('/yt?v=dQw4w9WgXcQ');
  assert.equal(blocked.status, 502);
  assert.match((await body(blocked)).detail, /not a bot/);

  // Blocked by the first client, named by the second: the title and description still come back, with a plain note.
  const named = { playabilityStatus: { status: 'UNPLAYABLE', reason: 'The page needs to be reloaded.' }, videoDetails: PLAYER.videoDetails };
  const bot = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  stub((url, init) => text(JSON.stringify(init.headers['x-youtube-client-name'] === '28' ? bot : named)));
  const meta = await get('/yt?v=dQw4w9WgXcQ');
  assert.equal(meta.status, 200);
  const m = await body(meta);
  assert.equal(m.title, 'Song');
  assert.equal(m.description, 'The description.');
  assert.deepEqual(m.segments, []);
  assert.equal(m.client, '');
  assert.match(m.note, /would not release this video’s captions/);
  assert.deepEqual(m.tried, ['android_vr: Sign in to confirm you’re not a bot', 'mweb: The page needs to be reloaded.']);

  // Both player clients blocked with nothing to say: the watch page (not blocked) still names the video.
  const page = '<html><script>var ytInitialPlayerResponse = ' + JSON.stringify({ videoDetails: PLAYER.videoDetails }) + ';</script></html>';
  stub((url) => (url.includes('/youtubei/') ? text(JSON.stringify(bot)) : text(page)));
  const viaPage = await get('/yt?v=dQw4w9WgXcQ');
  assert.equal(viaPage.status, 200);
  const vp = await body(viaPage);
  assert.equal(vp.title, 'Song');
  assert.equal(vp.description, 'The description.');
  assert.deepEqual(vp.segments, []);
  assert.match(vp.note, /would not release this video’s captions/);
  assert.deepEqual(vp.tried.slice(0, 2), ['android_vr: Sign in to confirm you’re not a bot', 'mweb: Sign in to confirm you’re not a bot']);
  assert.equal(vp.tried[2], 'watch page: named the video');
  assert.equal(new URL(calls.at(-1).url).pathname, '/watch');

  // ...and a pinned client does not fall through to the watch page.
  stub((url) => (url.includes('/youtubei/') ? text(JSON.stringify(bot)) : text(page)));
  assert.equal((await get('/yt?v=dQw4w9WgXcQ&client=mweb')).status, 502);
  assert.equal(calls.length, 1);

  // A later client that does play is used, and its caption track is fetched with that client's user agent.
  stub((url, init) => (url.includes('/youtubei/') ? text(JSON.stringify(init.headers['x-youtube-client-name'] === '28' ? bot : PLAYER)) : text(XML)));
  const second = await body(await get('/yt?v=dQw4w9WgXcQ'));
  assert.equal(second.client, 'mweb');
  assert.equal(second.segments.length, 2);
  assert.match(calls.at(-1).init.headers['user-agent'], /iPad/);

  // ?client= pins one client and asks only it.
  ytStub();
  await get('/yt?v=dQw4w9WgXcQ&client=mweb');
  assert.equal(calls.filter((c) => c.url.includes('/youtubei/')).length, 1);
  assert.equal(calls[0].init.headers['x-youtube-client-name'], '2');

  stub(() => text(JSON.stringify({ ...PLAYER, captions: undefined })));
  const none = await body(await get('/yt?v=dQw4w9WgXcQ'));
  assert.equal(none.track, null);
  assert.match(none.note, /no captions/);
  assert.equal(none.description, 'The description.');
});
