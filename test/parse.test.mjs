import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeEntities, textOf, ddgTarget, parseDdg, ddgSaysNoResults, braveTarget, parseBrave, braveHasResults, parseBingNews,
  ytIdOf, extractJson, parseYtSearch, parseYtPlayer, parseYtWatch, pickTrack, parseTimedText,
} from '../src/parse.js';

// Anchors copied from a real DuckDuckGo results page fetched through translate.goog.
const T = 'https://translate.google.com/website?sl=auto&amp;tl=en&amp;hl=en&amp;u=https://duckduckgo.com/l/?uddg%3D';
const block = (target, title, snippet, cls = 'result results_links results_links_deep web-result ') =>
  `<div class="${cls}"><div class="links_main links_deep result__body"><h2 class="result__title">` +
  `<a rel="nofollow" class="result__a" href="${T}${target}%26rut%3Ddd40bee7d796349f50477d337fa889af606fc49dcdb3451c1a4177c5022351d1">${title}</a></h2>` +
  `<a class="result__snippet" href="${T}${target}%26rut%3Dabc">${snippet}</a></div></div>`;

// Sponsored results, as captured live: the ad's target is a duckduckgo.com/y.js click-tracker wrapped in the
// same redirect as organic results. One carries the result--ad class; one (as seen in the wild) does not.
const AD = '<div class="result results_links results_links_deep result--ad"><h2 class="result__title">' +
  `<a rel="nofollow" class="result__a" href="${T}https://duckduckgo.com/y.js?ad_domain%253Dexample.com%2526ad_provider%253Dbingv7aa%2526ad_type%253Dtxad%26rut%3Dabc">Sponsored thing</a></h2></div>`;
const AD_NO_CLASS = block('https://duckduckgo.com/y.js?ad_domain%253Dpropertyrecs.com%2526ad_provider%253Dbingv7aa%2526ad_type%253Dtxad', 'Online Property Records', 'Enter The Address');

const DDG_PAGE = '<div class="results">' + AD + AD_NO_CLASS +
  block("https://www.youtube.com/watch?v%253DD02g601khok", "Nashville Mayor O'Connell discusses pedestrian safety, Vision Zero",
    "<b>Nashville</b> Mayor O'Connell discusses <b>pedestrian</b> <b>safety</b>, Vision Zero") +
  block("https://www.youtube.com/watch?v%253D1u-x13ugYkc", 'Nashville Pedestrian Awareness and Safety PSA - YouTube', 'Description') +
  block('https://wpln.org/post/nashville-pedestrian-and-roadway-deaths-have-spiked-in-2026/', 'Nashville pedestrian and roadway deaths have spiked in 2026',
    'There have been 13 pedestrian fatalities') + '</div>';

test('decodeEntities handles named, decimal and hex references and leaves unknowns alone', () => {
  assert.equal(decodeEntities('We&#39;re &amp; you&#x27;ll &lt;go&gt; &nbsp;&bogus;'), "We're & you'll <go>  &bogus;");
  assert.equal(textOf('<b>Nashville</b>  Mayor\n <i>O&#39;Connell</i>'), "Nashville Mayor O'Connell");
});

test('ddgTarget: Translate double-encodes "=" in the target query, so a literal-http value is decoded twice', () => {
  const href = T.replace(/&amp;/g, '&') + 'https://www.youtube.com/watch?v%253DD02g601khok%26rut%3Dabc';
  assert.equal(ddgTarget(href), 'https://www.youtube.com/watch?v=D02g601khok');
  assert.equal(ddgTarget(T + 'https://wpln.org/post/a-b/%26rut%3Dabc'), 'https://wpln.org/post/a-b/');
});

test('ddgTarget: the plain DuckDuckGo redirect form decodes once, and ad or malformed links yield null', () => {
  assert.equal(ddgTarget('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c%3D2&amp;rut=abc'), 'https://example.com/a?b=1&c=2');
  assert.equal(ddgTarget('https://duckduckgo.com/y.js?ad_domain=example.com'), null);
  assert.equal(ddgTarget('//duckduckgo.com/l/?uddg=javascript%3Aalert(1)&rut=x'), null);
});

test('parseDdg keeps real results in order, strips markup, skips sponsored blocks by class and by y.js target', () => {
  assert.equal(ddgTarget(T.replace(/&amp;/g, '&') + 'https://duckduckgo.com/y.js?ad_domain%253Dx.com%26rut%3Dabc'), 'https://duckduckgo.com/y.js?ad_domain=x.com', 'the ad wrapper decodes like any other target');
  const r = parseDdg(DDG_PAGE);
  assert.equal(r.length, 3);
  assert.deepEqual(r.map((x) => x.url), [
    'https://www.youtube.com/watch?v=D02g601khok',
    'https://www.youtube.com/watch?v=1u-x13ugYkc',
    'https://wpln.org/post/nashville-pedestrian-and-roadway-deaths-have-spiked-in-2026/',
  ]);
  assert.equal(r[0].title, "Nashville Mayor O'Connell discusses pedestrian safety, Vision Zero");
  assert.equal(r[0].snippet, "Nashville Mayor O'Connell discusses pedestrian safety, Vision Zero");
  assert.equal(r[0].source, 'youtube.com');
  assert.equal(r[2].source, 'wpln.org');
});

test('ddgSaysNoResults recognises DuckDuckGo\'s empty page and not a results page', () => {
  assert.equal(ddgSaysNoResults('<div class="no-results">No  results.</div>'), true);
  assert.equal(ddgSaysNoResults(DDG_PAGE), false);
});

// A block shaped like a real Brave result as served through translate.goog.
const braveBlock = (u, title, site, snip) =>
  '<div class="snippet svelte-jmfu5f" data-pos="0" data-type="web" data-keynav="true"><div class="result-content">' +
  `<a href="https://translate.google.com/website?sl=auto&amp;tl=en&amp;hl=en&amp;u=${u}" target="_self" class="svelte-14r20fy l1">` +
  `<div class="site-name-content"><div class="desktop-small-semibold t-secondary text-ellipsis">${site}</div></div>` +
  `<div class="title search-snippet-title line-clamp-1" title="${title}">${title}</div></a>` +
  `<div class="generic-snippet"><div class="content desktop-default-regular t-primary">${snip}</div></div></div></div>`;

test('braveTarget decodes Translate’s u parameter once and refuses non-http targets', () => {
  assert.equal(braveTarget('https://translate.google.com/website?sl=auto&amp;tl=en&amp;u=https://fox17.com/news/a-b'), 'https://fox17.com/news/a-b');
  assert.equal(braveTarget('https://translate.google.com/website?sl=auto&u=https://x.com/a%3Fb%3D1%26c%3D2'), 'https://x.com/a?b=1&c=2');
  assert.equal(braveTarget('https://translate.google.com/website?sl=auto&u=https://x.com/a%2520b'), 'https://x.com/a%20b');
  assert.equal(braveTarget('https://translate.google.com/website?sl=auto&u=javascript:alert(1)'), null);
  assert.equal(braveTarget('https://translate.google.com/website?sl=auto'), null);
});

test('parseBrave reads url, title attribute, site name and snippet from each web block and drops repeats', () => {
  const page = '<section>' +
    braveBlock('https://fox17.com/news/local/x', 'Pedestrian deaths rise to 40', 'Fox 17', '<span class="t-secondary">January 2, 2024 -</span> <strong>About one week</strong> earlier.') +
    braveBlock('https://www.wkrn.com/y/', 'Nashville&#x27;s pedestrian safety &amp; roads', '', 'Second.') +
    braveBlock('https://fox17.com/news/local/x', 'Duplicate', 'Fox 17', 'again') +
    '<div class="snippet" data-type="video">not a web result</div></section>';
  const r = parseBrave(page);
  assert.equal(r.length, 2);
  assert.deepEqual(r[0], { title: 'Pedestrian deaths rise to 40', url: 'https://fox17.com/news/local/x', snippet: 'January 2, 2024 - About one week earlier.', source: 'Fox 17' });
  assert.equal(r[1].title, "Nashville's pedestrian safety & roads");
  assert.equal(r[1].source, 'wkrn.com', 'an empty site name falls back to the host');
  assert.equal(braveHasResults(page), true);
  assert.equal(braveHasResults('<html>nothing</html>'), false);
  assert.deepEqual(parseBrave('<html>nothing</html>'), []);
});

// Items copied from a real Bing News RSS response.
const BING = '<rss><channel>' +
  '<item><title>Pedestrian killed in crash on Murfreesboro Pike</title><link>http://www.bing.com/news/apiclick.aspx?ref=FexRss&amp;aid=&amp;tid=6abc&amp;url=https%3a%2f%2fwww.yahoo.com%2fnews%2farticles%2fpedestrian-killed-crash-murfreesboro-pike-160749626.html&amp;c=1&amp;mkt=en-us</link>' +
  '<description>A pedestrian was struck and killed on Murfreesboro Pike in Antioch Sunday evening.</description><pubDate>Mon, 28 Sep 2026 09:07:00 GMT</pubDate><News:Source>Yahoo</News:Source>' +
  '<News:Image>http://www.bing.com/th?id=ONUT.lJJbaeHmoPKx-z8WLa1CFg&amp;pid=News</News:Image></item>' +
  '<item><title>No url here</title><link>http://www.bing.com/news/apiclick.aspx?ref=FexRss</link></item>' +
  '</channel></rss>';

test('parseBingNews recovers the real article URL, outlet, ISO date and https thumbnail; drops items without a URL', () => {
  const r = parseBingNews(BING);
  assert.equal(r.length, 1);
  assert.equal(r[0].url, 'https://www.yahoo.com/news/articles/pedestrian-killed-crash-murfreesboro-pike-160749626.html');
  assert.equal(r[0].source, 'Yahoo');
  assert.equal(r[0].published, '2026-09-28T09:07:00.000Z');
  assert.equal(r[0].thumb, 'https://www.bing.com/th?id=ONUT.lJJbaeHmoPKx-z8WLa1CFg&pid=News&w=160&h=90&c=14');
  assert.equal(r[0].snippet, 'A pedestrian was struck and killed on Murfreesboro Pike in Antioch Sunday evening.');
});

test('ytIdOf accepts ids and the usual URL shapes, and rejects everything else', () => {
  assert.equal(ytIdOf('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(ytIdOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s'), 'dQw4w9WgXcQ');
  assert.equal(ytIdOf('https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(ytIdOf('https://youtu.be/dQw4w9WgXcQ?si=x'), 'dQw4w9WgXcQ');
  assert.equal(ytIdOf('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(ytIdOf('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(ytIdOf('not a video'), null);
});

test('extractJson balances braces around strings that contain braces, quotes and escapes', () => {
  const s = 'var x = {"a":"} \\" {","b":{"c":[1,2,{"d":"}"}]}}; trailing }';
  assert.deepEqual(JSON.parse(extractJson(s)), { a: '} " {', b: { c: [1, 2, { d: '}' }] } });
  assert.equal(extractJson('no json here'), null);
});

const vr = (id, title) => ({
  videoRenderer: {
    videoId: id, title: { runs: [{ text: title }] }, ownerText: { runs: [{ text: 'NewsChannel 5' }] },
    lengthText: { simpleText: '2:48' }, viewCountText: { simpleText: '272 views' }, publishedTimeText: { simpleText: '4y ago' },
    detailedMetadataSnippets: [{ snippetText: { runs: [{ text: 'Dickerson Pike is one of ' }, { text: 'the busiest roads' }] } }],
  },
});
const YT_HTML = '<script>var ytInitialData = ' + JSON.stringify({
  contents: { a: [vr('H9thTWbhgqA', 'Improve pedestrian safety } "Dickerson" Pike'), vr('H9thTWbhgqA', 'duplicate'), { shelfRenderer: {} }, vr('9xAIL3HGXH0', 'Second')] },
}) + ';</script><script>other()</script>';

test('parseYtSearch returns each video once with channel, duration line, snippet and thumbnail', () => {
  const r = parseYtSearch(YT_HTML);
  assert.equal(r.length, 2);
  assert.equal(r[0].id, 'H9thTWbhgqA');
  assert.equal(r[0].title, 'Improve pedestrian safety } "Dickerson" Pike');
  assert.equal(r[0].url, 'https://www.youtube.com/watch?v=H9thTWbhgqA');
  assert.equal(r[0].source, 'NewsChannel 5');
  assert.equal(r[0].meta, '2:48 · 272 views · 4y ago');
  assert.equal(r[0].snippet, 'Dickerson Pike is one of the busiest roads');
  assert.equal(r[0].thumb, 'https://i.ytimg.com/vi/H9thTWbhgqA/mqdefault.jpg');
  assert.deepEqual(parseYtSearch('<html>no data</html>'), []);
});

const PLAYER = {
  playabilityStatus: { status: 'OK' },
  videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up', author: 'Rick Astley', channelId: 'UCx', lengthSeconds: '213', viewCount: '1500', isLiveContent: false, shortDescription: 'The official video.', keywords: ['rick', 'astley'] },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { languageCode: 'en', baseUrl: 'https://x/en', name: { simpleText: 'English' } },
    { languageCode: 'en', kind: 'asr', baseUrl: 'https://x/asr', name: { simpleText: 'English (auto-generated)' } },
    { languageCode: 'de-DE', baseUrl: 'https://x/de', name: { simpleText: 'German (Germany)' } },
  ] } },
};

test('parseYtPlayer flattens details and tracks; an unplayable video reports why', () => {
  const p = parseYtPlayer(PLAYER);
  assert.equal(p.playable, true);
  assert.equal(p.title, 'Never Gonna Give You Up');
  assert.equal(p.lengthSeconds, 213);
  assert.equal(p.description, 'The official video.');
  assert.deepEqual(p.tracks.map((t) => [t.lang, t.kind, t.name]), [['en', '', 'English'], ['en', 'asr', 'English (auto-generated)'], ['de-DE', '', 'German (Germany)']]);
  const bad = parseYtPlayer({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } });
  assert.equal(bad.playable, false);
  assert.match(bad.reason, /not a bot/);
  assert.deepEqual(bad.tracks, []);
});

test('parseYtWatch reads the video details out of a watch page, and gives nothing for a page without them', () => {
  const page = '<html><script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"},"videoDetails":{"videoId":"H9thTWbhgqA","title":"Improving \\"safety\\" }","lengthSeconds":"122","author":"NewsChannel 5","shortDescription":"A vibrant upgrade.\\nSecond line","viewCount":"396"},"other":{}};</script></html>';
  const p = parseYtPlayer(parseYtWatch(page));
  assert.equal(p.title, 'Improving "safety" }');
  assert.equal(p.author, 'NewsChannel 5');
  assert.equal(p.description, 'A vibrant upgrade.\nSecond line');
  assert.equal(p.lengthSeconds, 122);
  assert.equal(p.playable, false, 'details only: the watch page gives no usable caption links');
  assert.deepEqual(p.tracks, []);
  assert.equal(parseYtWatch('<html>no details</html>'), null);
  assert.equal(parseYtWatch('"videoDetails":{"title":"no id"}'), null);
});

test('pickTrack prefers a manual track in the asked language, then its auto-generated one, then any manual, then anything', () => {
  const tr = parseYtPlayer(PLAYER).tracks;
  assert.equal(pickTrack(tr, 'en').baseUrl, 'https://x/en');
  assert.equal(pickTrack(tr, 'de').baseUrl, 'https://x/de');
  assert.equal(pickTrack(tr, 'en-GB').baseUrl, 'https://x/en');
  assert.equal(pickTrack([tr[1], tr[2]], 'en').baseUrl, 'https://x/asr');
  assert.equal(pickTrack([tr[1], tr[2]], 'fr').baseUrl, 'https://x/de');
  assert.equal(pickTrack([], 'en'), null);
});

test('parseTimedText reads srv3 (entities, line breaks, word spans, empty cues) and the classic format', () => {
  const srv3 = '<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>' +
    '<p t="1360" d="1680">[♪♪♪]</p><p t="18640" d="3240">♪ We&#39;re no strangers to love ♪</p>' +
    '<p t="22640" d="4320">♪ You know the rules\nand so do I ♪</p><p t="30000" d="500"> </p>' +
    '<p t="31000" d="2000"><s>Hello</s><s t="500"> world</s></p></body></timedtext>';
  const a = parseTimedText(srv3);
  assert.equal(a.length, 4);
  assert.deepEqual(a[1], { start: 18.64, dur: 3.24, text: "♪ We're no strangers to love ♪" });
  assert.equal(a[2].text, '♪ You know the rules and so do I ♪');
  assert.equal(a[3].text, 'Hello world');
  const classic = '<transcript><text start="1.5" dur="2.25">It&amp;#39;s here &amp;amp; now</text><text start="4">no dur</text></transcript>';
  assert.deepEqual(parseTimedText(classic), [{ start: 1.5, dur: 2.25, text: "It's here & now" }, { start: 4, dur: 0, text: 'no dur' }]);
  assert.deepEqual(parseTimedText(''), []);
});
