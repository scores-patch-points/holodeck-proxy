// A no-record relay for the Holodeck, The Fold and eoreader7.
//
//   GET /raw?url=<url>[&timeout=ms]        any http(s) page, returned with CORS open
//   GET /search?scope=web|news|youtube&q=[&engine=brave|ddg]  results as JSON
//   GET /yt?v=<id or url>[&lang=en][&raw=1]  a video's title, description and caption transcript
//
// The Worker has no KV, D1, R2 or analytics binding and writes no logs; JSON answers are
// cache-control: no-store, so nothing about a query is kept here. Outbound requests are built
// from scratch: the caller's cookies, authorization, referer, origin and IP headers are never
// forwarded, so the origin sees a Cloudflare address, not the person who asked.
//
// Web search is keyless and best-effort. Cloudflare's addresses are refused by DuckDuckGo (a bot
// check), by SearXNG's JSON API, by Brave's own site and by Bing's web results, so `web` reads
// DuckDuckGo, then Brave Search, through Google Translate's page proxy (*.translate.goog):
// Google's network fetches the page and we read the answer. That means Google sees the query
// text too (nothing in it names the person asking), and Google throttles that proxy with a 429
// when it is used heavily, so expect gaps. A search-API key is the reliable fix. YouTube
// captions come from the unofficial player API yt-dlp uses. Either can break without notice.

import {
  braveHasResults, ddgSaysNoResults, hostOf, parseBingNews, parseBrave, parseDdg, parseTimedText, parseYtPlayer, parseYtSearch, parseYtWatch, pickTrack, textOf, ytIdOf,
} from './parse.js';
import { tuning } from './tuning.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
};

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
// YouTube's player API answers per client, and each client has its own bot-check threshold. Measured from
// Cloudflare's addresses: android_vr serves captions for very popular videos and answers "Sign in to confirm
// you’re not a bot" for most others; mweb never plays but still names the video and gives its description;
// tv, tv_simply, tv_embedded, web_embedded and ios all failed (bot check, a retired client, or a 400), so they
// are not kept. The watch page is not blocked, but its caption links need a PO token only a real browser can
// mint. Tried in this order; ?client=<key> pins one.
const YT_CLIENTS = {
  android_vr: { id: 28, ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    context: { clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L', androidSdkVersion: 32 } },
  mweb: { id: 2, ua: 'Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
    context: { clientName: 'MWEB', clientVersion: '2.20250121.00.00' } },
};

// Caption XML past this size is handed back unparsed for the caller to read: parsing a
// marathon stream's transcript here would exceed a Worker's CPU budget.
const PARSE_LIMIT = 350_000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
const fail = (status, error, detail) => json({ error, ...(detail ? { detail } : {}) }, status);

const pageHeaders = () => ({
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent': BROWSER_UA,
});

async function fetchText(url, init, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal, redirect: 'follow' });
    return { ok: r.ok, status: r.status, text: await r.text() };
  } finally {
    clearTimeout(timer);
  }
}

// ── /raw ──────────────────────────────────────────────────────────────────────
async function raw(request, params) {
  const target = params.get('url');
  if (!target) return new Response('Missing ?url=', { status: 400, headers: CORS });

  let targetUrl;
  try { targetUrl = new URL(target); } catch { return new Response('Invalid URL', { status: 400, headers: CORS }); }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return new Response('Only http/https URLs are supported', { status: 400, headers: CORS });
  }

  const asked = parseInt(params.get('timeout') || '', 10);
  const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 30000) : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const outHeaders = new Headers(pageHeaders());
  for (const h of ['if-none-match', 'if-modified-since']) {
    const v = request.headers.get(h);
    if (v) outHeaders.set(h, v);
  }

  let upstream;
  try {
    upstream = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: outHeaders,
      signal: controller.signal,
      redirect: 'follow',
    });
  } catch (err) {
    clearTimeout(timer);
    const msg = err.name === 'AbortError' ? 'Upstream timed out' : 'Fetch failed: ' + err.message;
    return new Response(msg, { status: 502, headers: CORS });
  }
  clearTimeout(timer);

  const respHeaders = new Headers(CORS);
  for (const [k, v] of upstream.headers) {
    const kl = k.toLowerCase();
    if (kl === 'content-type' || kl === 'content-length' || kl === 'last-modified' || kl === 'etag' || kl === 'cache-control') {
      respHeaders.set(k, v);
    }
  }
  // provenance, so a sidecar can plate the bytes honestly; computed in-flight, still nothing stored here
  respHeaders.set('x-final-url', upstream.url);
  respHeaders.set('x-fetched-at', new Date().toISOString());
  if (upstream.redirected) respHeaders.set('x-redirected', 'true');
  respHeaders.set('access-control-expose-headers', 'x-final-url, x-fetched-at, x-redirected');
  return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
}

// ── /search ───────────────────────────────────────────────────────────────────
// Two web engines, both read through Google Translate's page proxy. `parse` returns the results
// (possibly none, for a real "no results" page) or null when the page is not a results page.
const TRANSLATE = { _x_tr_sl: 'auto', _x_tr_tl: 'en', _x_tr_hl: 'en' };
const WEB_ENGINES = {
  brave: {
    name: 'Brave Search',
    url: (q) => 'https://search-brave-com.translate.goog/search?' + new URLSearchParams({ q, source: 'web', ...TRANSLATE }),
    parse: (html) => (braveHasResults(html) ? parseBrave(html) : /No results found/i.test(html) ? [] : null),
  },
  ddg: {
    name: 'DuckDuckGo',
    url: (q, region) => 'https://html-duckduckgo-com.translate.goog/html/?' + new URLSearchParams({ q, kl: region, ...TRANSLATE }),
    parse: (html) => { const r = parseDdg(html); return r.length || ddgSaysNoResults(html) ? r : null; },
  },
};

// One request to one engine: { results } on success, otherwise { why } and, for an error that
// will not change on a retry (a 4xx), { dead: true }.
async function askOnce(engine, q, region) {
  let r;
  try { r = await fetchText(engine.url(q, region), { headers: pageHeaders() }, 15000); }
  catch (e) { return { why: engine.name + (e && e.name === 'AbortError' ? ' timed out' : ' could not be reached') }; }
  if (r.status === 429 || r.status >= 500) return { why: engine.name + ' answered ' + r.status };
  if (!r.ok) return { why: engine.name + ' answered ' + r.status, dead: true };
  const results = engine.parse(r.text);
  if (results) return { results };
  // DuckDuckGo's block page is an HTTP 202, so the status alone does not give it away.
  return {
    why: /anomaly|bots use DuckDuckGo too|captcha/i.test(r.text)
      ? engine.name + ' showed its bot check (status ' + r.status + ')'
      : engine.name + ' did not return a results page',
  };
}

// The reliable path: Brave's own Search API, used when a BRAVE_API_KEY secret is set on the Worker
// (`wrangler secret put BRAVE_API_KEY`). The keyless engines below are read through a Google Translate
// proxy and measured at ~45% success on everyday queries (2026-10-05, 9 of 20), so with a key the API is
// asked first and the keyless engines stay as the fallback. The key is sent only to Brave, only in the
// X-Subscription-Token header, and is never placed in a response, an error or a log line.
const BRAVE_API = 'https://api.search.brave.com/res/v1/web/search';
async function askBraveApi(q, key, region) {
  const country = (region || 'us-en').split('-')[0].toUpperCase();
  const url = BRAVE_API + '?' + new URLSearchParams({ q, count: '20', country: /^[A-Z]{2}$/.test(country) ? country : 'US', extra_snippets: 'true' });
  let r;
  try { r = await fetchText(url, { headers: { 'X-Subscription-Token': key, Accept: 'application/json', 'Accept-Encoding': 'gzip' } }, 12000); }
  catch (e) { return { why: 'Brave Search API ' + (e && e.name === 'AbortError' ? 'timed out' : 'could not be reached') }; }
  if (!r.ok) return { why: 'Brave Search API answered ' + r.status };
  let j; try { j = JSON.parse(r.text); } catch { return { why: 'Brave Search API did not return JSON' }; }
  const rows = Array.isArray(j && j.web && j.web.results) ? j.web.results : [];
  const results = rows.filter((x) => x && /^https?:\/\//i.test(x.url || '') && x.title).map((x) => ({
    title: textOf(x.title),
    url: x.url,
    // the main excerpt plus the first extra one: more of the page's own words per result, same source
    snippet: [x.description, ...(Array.isArray(x.extra_snippets) ? x.extra_snippets.slice(0, 1) : [])].filter(Boolean).map(textOf).join(' ').slice(0, 500),
    source: (x.meta_url && x.meta_url.hostname ? String(x.meta_url.hostname) : hostOf(x.url)).replace(/^www\./, ''),
  }));
  return { results };
}

const SCOPES = {
  web: {
    engine: 'DuckDuckGo or Brave Search',
    // DuckDuckGo first (what was asked for), Brave as the fallback, attempts interleaved
    // (ddg, brave, ddg, brave) so each retry is a different chance rather than the same engine again.
    async run(q, region, params, env) {
      const want = params.get('engine');
      const key = env && typeof env.BRAVE_API_KEY === 'string' ? env.BRAVE_API_KEY.trim() : '';
      let apiWhy = null;
      if (key && want !== 'ddg' && want !== 'brave') {
        const got = await askBraveApi(q, key, region);
        if (got.results && got.results.length) return { engine: 'Brave Search API', results: got.results };
        apiWhy = got.why || 'Brave Search API returned no results';
      }
      const order = want === 'ddg' || want === 'brave' ? [want] : ['ddg', 'brave'];
      const why = new Map(), dead = new Set();
      let attempts = 0;
      for (let round = 0; round < tuning.tries; round++) {
        for (const id of order) {
          if (dead.has(id)) continue;
          if (attempts++) await new Promise((done) => setTimeout(done, tuning.retryMs));
          const got = await askOnce(WEB_ENGINES[id], q, region);
          if (got.results) return { engine: WEB_ENGINES[id].name, results: got.results };
          why.set(id, got.why);
          if (got.dead) dead.add(id);
        }
      }
      throw new Error([...(apiWhy ? [apiWhy] : []), ...why.values()].join('; '));
    },
  },
  news: {
    engine: 'Bing News',
    async run(q) {
      const url = 'https://www.bing.com/news/search?' + new URLSearchParams({ q, format: 'rss', setlang: 'en', cc: 'US' });
      const r = await fetchText(url, { headers: pageHeaders() }, 12000);
      if (!r.ok || !r.text.includes('<rss')) throw new Error('Bing News answered ' + r.status);
      return parseBingNews(r.text);
    },
  },
  youtube: {
    engine: 'YouTube',
    async run(q) {
      const url = 'https://www.youtube.com/results?' + new URLSearchParams({ search_query: q, hl: 'en', gl: 'US' });
      const r = await fetchText(url, { headers: pageHeaders() }, 15000);
      if (!r.ok) throw new Error('YouTube answered ' + r.status);
      const results = parseYtSearch(r.text);
      if (!results.length && !r.text.includes('ytInitialData')) throw new Error('YouTube did not return a results page');
      return results;
    },
  },
};

async function search(params, env) {
  const scope = params.get('scope') || 'web';
  const s = SCOPES[scope];
  if (!s) return fail(400, 'Unknown scope', { scopes: Object.keys(SCOPES) });
  const q = (params.get('q') || '').trim();
  if (!q) return fail(400, 'Missing ?q=');
  const kl = /^(?:[a-z]{2}-[a-z]{2}|wt-wt)$/.test(params.get('kl') || '') ? params.get('kl') : 'us-en';
  try {
    const out = await s.run(q, kl, params, env);
    const results = Array.isArray(out) ? out : out.results;
    return json({ scope, q, engine: Array.isArray(out) ? s.engine : out.engine, count: results.length, results });
  } catch (e) {
    return fail(502, 'Search failed', e && e.name === 'AbortError' ? s.engine + ' timed out' : String((e && e.message) || e));
  }
}

// ── /yt ───────────────────────────────────────────────────────────────────────
async function ytPlayer(id, key) {
  const c = YT_CLIENTS[key];
  const client = { ...c.context, hl: 'en', gl: 'US' };
  const r = await fetchText('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': c.ua,
      'x-youtube-client-name': String(c.id),
      'x-youtube-client-version': c.context.clientVersion,
    },
    body: JSON.stringify({
      context: { client, ...(c.embed ? { thirdParty: { embedUrl: 'https://www.youtube.com/' } } : {}) },
      videoId: id, contentCheckOk: true, racyCheckOk: true,
    }),
  }, 15000);
  if (!r.ok) throw new Error('YouTube answered ' + r.status);
  return JSON.parse(r.text);
}

async function yt(params) {
  const id = ytIdOf(params.get('v') || '');
  if (!id) return fail(400, 'Missing or invalid ?v= (a video id or a YouTube URL)');
  try {
    // Each client has its own bot-check threshold, so ask them in turn until one will play the video.
    const order = YT_CLIENTS[params.get('client')] ? [params.get('client')] : Object.keys(YT_CLIENTS);
    let got = null, client = '', firstSeen = null;
    const tried = [];
    for (const key of order) {
      let one;
      try { one = parseYtPlayer(await ytPlayer(id, key)); } catch (e) { tried.push(key + ': ' + String((e && e.message) || e)); continue; }
      tried.push(key + ': ' + (one.playable ? 'ok' : one.reason));
      if (!firstSeen && one.title) firstSeen = one; // an unplayable answer often still names the video
      if (one.playable) { got = one; client = key; break; }
    }
    if (!got && !firstSeen && !params.get('client')) {
      try {
        const page = await fetchText('https://www.youtube.com/watch?' + new URLSearchParams({ v: id, hl: 'en' }), { headers: pageHeaders() }, 15000);
        const w = page.ok ? parseYtWatch(page.text) : null;
        tried.push('watch page: ' + (w ? 'named the video' : 'no details (' + page.status + ')'));
        if (w) firstSeen = parseYtPlayer(w);
      } catch (e) { tried.push('watch page: ' + String((e && e.message) || e)); }
    }
    const blocked = !got;
    if (blocked && !firstSeen) return fail(502, 'YouTube would not play this video', tried.join('; '));
    const { tracks, ...video } = got || { ...firstSeen, tracks: [] };

    const track = blocked ? null : pickTrack(tracks, params.get('lang') || 'en');
    let segments = [], captionXml = '', parsed = true, note = '';
    if (blocked) {
      note = 'YouTube would not release this video’s captions to the relay (its bot check), so only the title and description are here.';
    } else if (!track) {
      note = 'This video has no captions.';
    } else {
      const r = await fetchText(track.baseUrl, { headers: { 'user-agent': YT_CLIENTS[client].ua } }, 15000);
      if (!r.ok || !r.text) {
        note = 'YouTube returned no caption text for this track' + (r.ok ? '.' : ' (' + r.status + ').');
      } else if (params.get('raw') === '1' || r.text.length > PARSE_LIMIT) {
        parsed = false;
        captionXml = r.text;
        note = 'Caption XML returned unparsed (srv3: <p t="ms" d="ms">text</p>).';
      } else {
        segments = parseTimedText(r.text);
        if (!segments.length) note = 'The caption track held no cues.';
      }
    }
    return json({
      ...video,
      track: track ? { lang: track.lang, kind: track.kind, name: track.name } : null,
      tracks: tracks.map(({ baseUrl, ...t }) => t),
      segments,
      text: segments.map((s) => s.text).join(' '),
      parsed,
      ...(captionXml ? { captionXml } : {}),
      note,
      client,
      tried,
    });
  } catch (e) {
    return fail(502, 'YouTube lookup failed', e && e.name === 'AbortError' ? 'YouTube timed out' : String((e && e.message) || e));
  }
}

// ── router ────────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: CORS });
    }
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === '/search') return search(searchParams, env);
    if (pathname === '/yt') return yt(searchParams);
    if (pathname === '/raw' || searchParams.has('url')) return raw(request, searchParams);
    if (pathname === '/') {
      return json({
        name: 'holodeck-proxy',
        note: 'Stores nothing and writes no logs.',
        endpoints: {
          '/raw?url=': 'Fetch an http(s) page and return it with CORS headers',
          '/search?scope=web|news|youtube&q=': 'Web (Brave Search API when a BRAVE_API_KEY secret is set, else DuckDuckGo/Brave via a translate proxy), Bing News or YouTube results as JSON',
          '/yt?v=<id or url>&lang=en': 'A YouTube video’s title, description and caption transcript as JSON',
        },
      });
    }
    return fail(404, 'Unknown path', { paths: ['/raw', '/search', '/yt'] });
  },
};
