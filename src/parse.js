// Pure parsers for the Holodeck proxy. Nothing here touches the network or any
// global state, so each function can be tested in Node against captured pages.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// One regex pass. Inline tags (<b>, <s>, <font>…) vanish so "<b>safety</b>, Vision" stays
// "safety, Vision"; block boundaries and <br> become a space. Decoded entities are not rescanned.
const MARKUP = /<[^>]*>|&(?:#x[0-9a-f]+|#\d+|[a-z]+);|\s+/gi;
const BLOCK = /^<\/?(?:br|p|div|li|tr|td|h[1-6])\b/i;
export function textOf(html) {
  let s = String(html ?? '').replace(MARKUP, (m) => (m[0] === '<' ? (BLOCK.test(m) ? ' ' : '') : m[0] === '&' ? decodeEntities(m) : ' '));
  if (s.includes('  ')) s = s.replace(/ {2,}/g, ' ');
  return s.trim();
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// ── DuckDuckGo (HTML face, fetched through Google Translate's page proxy) ─────
// Translate rewrites DuckDuckGo's redirect  //duckduckgo.com/l/?uddg=<target>&rut=…
// into  …translate.google.com/website?…&u=https://duckduckgo.com/l/?uddg%3D<X>%26rut%3D…
// where X is the target after Translate has decoded some reserved characters and
// then percent-encoded the whole value once more (so "=" arrives as "%253D").
// A value that still starts with "http" therefore needs two decodes; the plain
// DuckDuckGo form (starts "https%3A") needs one.
export function ddgTarget(href) {
  const m = decodeEntities(href).match(/uddg(?:%3D|=)([\s\S]+?)(?:%26rut%3D|&rut=|$)/i);
  if (!m) return null;
  let t = m[1];
  const rounds = /^https?:/i.test(t) ? 2 : 1;
  for (let i = 0; i < rounds; i++) {
    try { t = decodeURIComponent(t); } catch { break; }
  }
  return /^https?:\/\//i.test(t) ? t : null;
}

// Sponsored results are wrapped in the same /l/?uddg= redirect as organic ones (their target is
// duckduckgo.com/y.js?ad_domain=…), so they have to be recognised by class and by target.
const DDG_AD = /^https?:\/\/(?:[\w-]+\.)*duckduckgo\.com\/y\.js|^https?:\/\/(?:www\.)?bing\.com\/aclick/i;

export function parseDdg(html) {
  const out = [];
  for (const block of String(html).split('<div class="result results_links').slice(1)) {
    if (/^[^>]*\bresult--ad\b/.test(block)) continue;
    const a = block.match(/<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const url = ddgTarget(a[1]);
    if (!url || DDG_AD.test(url)) continue;
    const sn = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
    out.push({ title: textOf(a[2]), url, snippet: sn ? textOf(sn[1]) : '', source: hostOf(url) });
  }
  return out;
}

export const ddgSaysNoResults = (html) => /class="no-results"|>\s*No results\.?\s*</i.test(String(html));

// ── Brave Search (fetched through the same Translate page proxy) ──────────────
// Each web result is <div … data-type="web"> holding
//   <a href="…translate.google.com/website?sl=auto&tl=en&hl=en&u=<target>" class="… l1">
// where u is the last parameter and the target is encoded once, so it decodes once.
export function braveTarget(href) {
  const m = decodeEntities(href).match(/[?&]u=(.+)$/);
  if (!m) return null;
  let t = m[1];
  if (/%[0-9a-f]{2}/i.test(t)) { try { t = decodeURIComponent(t); } catch { /* keep as found */ } }
  return /^https?:\/\//i.test(t) ? t : null;
}

export function parseBrave(html) {
  const out = [], seen = new Set();
  for (const block of String(html).split('data-type="web"').slice(1)) {
    const a = block.match(/<a href="([^"]+)"[^>]*class="[^"]*\bl1\b/);
    const url = a && braveTarget(a[1]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = block.match(/class="title[^"]*"[^>]*\btitle="([^"]*)"/);
    const site = block.match(/class="[^"]*desktop-small-semibold[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    const snippet = block.match(/class="content [^"]*"[^>]*>([\s\S]*?)<\/div>/);
    out.push({
      title: title ? decodeEntities(title[1]).trim() : hostOf(url),
      url,
      snippet: snippet ? textOf(snippet[1]) : '',
      source: (site && textOf(site[1])) || hostOf(url),
    });
  }
  return out;
}

export const braveHasResults = (html) => String(html).includes('data-type="web"');

// ── Bing News RSS ─────────────────────────────────────────────────────────────
export function parseBingNews(xml) {
  const out = [];
  for (const item of String(xml).split('<item>').slice(1)) {
    const tag = (name) => {
      const m = item.match(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>'));
      return m ? decodeEntities(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')).trim() : '';
    };
    let url = '';
    try { url = new URL(tag('link')).searchParams.get('url') || ''; } catch { /* keep empty */ }
    if (!/^https?:\/\//i.test(url)) continue;
    const when = tag('pubDate') ? new Date(tag('pubDate')) : null;
    const img = tag('News:Image');
    out.push({
      title: tag('title'),
      url,
      snippet: tag('description'),
      source: tag('News:Source') || hostOf(url),
      published: when && !Number.isNaN(+when) ? when.toISOString() : '',
      thumb: img ? img.replace(/^http:/, 'https:') + '&w=160&h=90&c=14' : '',
    });
  }
  return out;
}

// ── YouTube ───────────────────────────────────────────────────────────────────
export function ytIdOf(input) {
  const s = String(input ?? '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(/^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i);
  return m ? m[1] : null;
}

// The first balanced JSON object at or after `from`, honoring strings and escapes.
export function extractJson(text, from = 0) {
  const start = text.indexOf('{', from);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
    else if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

const runs = (v) => (v && (v.simpleText || (v.runs || []).map((r) => r.text).join(''))) || '';

// A JSON object that follows `key` inside `win`, or null.
function fieldAfter(win, key) {
  const i = win.indexOf(key);
  if (i < 0) return null;
  try { return JSON.parse(extractJson(win, i + key.length)); } catch { return null; }
}

// The results page carries a ~0.5 MB ytInitialData blob, and each videoRenderer is ~14 KB of
// mostly menus and tracking. Scanning and parsing whole renderers costs ~10 ms of CPU, which a
// Worker on the free plan (10 ms) cannot spare, so read only the few fields we show (~1 ms).
export function parseYtSearch(html) {
  const src = String(html);
  const key = '"videoRenderer":';
  const starts = [];
  for (let at = src.indexOf(key); at >= 0; at = src.indexOf(key, at + key.length)) starts.push(at + key.length);
  const seen = new Set(), out = [];
  starts.forEach((from, n) => {
    const win = src.slice(from, starts[n + 1] ?? from + 40000);
    const id = (win.slice(0, 80).match(/"videoId":"([\w-]{11})"/) || [])[1];
    if (!id || seen.has(id)) return;
    seen.add(id);
    const bits = ['"lengthText":', '"viewCountText":', '"publishedTimeText":'].map((k) => runs(fieldAfter(win, k))).filter(Boolean);
    out.push({
      id,
      title: runs(fieldAfter(win, '"title":')),
      url: 'https://www.youtube.com/watch?v=' + id,
      snippet: runs((fieldAfter(win, '"detailedMetadataSnippets":') || {}).snippetText).trim(),
      source: runs(fieldAfter(win, '"ownerText":')) || runs(fieldAfter(win, '"longBylineText":')),
      meta: bits.join(' · '),
      thumb: 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg',
    });
  });
  return out;
}

export function parseYtPlayer(p) {
  const vd = (p && p.videoDetails) || {};
  const ps = (p && p.playabilityStatus) || {};
  const tracks = (((p || {}).captions || {}).playerCaptionsTracklistRenderer || {}).captionTracks || [];
  return {
    playable: ps.status === 'OK',
    reason: ps.reason || ps.status || '',
    id: vd.videoId || '',
    title: vd.title || '',
    author: vd.author || '',
    channelId: vd.channelId || '',
    lengthSeconds: +vd.lengthSeconds || 0,
    viewCount: +vd.viewCount || 0,
    live: !!vd.isLiveContent,
    description: vd.shortDescription || '',
    keywords: vd.keywords || [],
    tracks: tracks.map((t) => ({
      lang: t.languageCode || '',
      kind: t.kind || '',
      name: runs(t.name),
      baseUrl: t.baseUrl || '',
    })),
  };
}

// The watch page is not blocked from Worker addresses even when the player API is, and it embeds the video's
// own details (title, author, length, views, full description). Its caption links need a PO token, so this
// gives metadata only, in the shape parseYtPlayer reads.
export function parseYtWatch(html) {
  const src = String(html);
  const key = '"videoDetails":';
  const at = src.indexOf(key);
  if (at < 0) return null;
  let videoDetails;
  try { videoDetails = JSON.parse(extractJson(src, at + key.length)); } catch { return null; }
  return videoDetails && videoDetails.videoId ? { playabilityStatus: { status: 'UNPLAYABLE', reason: 'read from the watch page' }, videoDetails } : null;
}

export function pickTrack(tracks, want = 'en') {
  if (!tracks.length) return null;
  const w = String(want).toLowerCase();
  const base = (t) => t.lang.toLowerCase().split('-')[0];
  const wb = w.split('-')[0];
  return (
    tracks.find((t) => t.lang.toLowerCase() === w && !t.kind) ||
    tracks.find((t) => base(t) === wb && !t.kind) ||
    tracks.find((t) => base(t) === wb) ||
    tracks.find((t) => !t.kind) ||
    tracks[0]
  );
}

// srv3 (<p t="ms" d="ms">…</p>, word spans allowed) and the classic
// (<text start="s" dur="s">…</text>) caption formats.
//
// A two-hour talk is ~2,400 cues and this has to stay well inside a Worker's CPU budget, so the
// document is normalised with a few native, callback-free passes (word spans, newlines, the two
// entities captions use constantly) and each cue then costs one slice. Entities that could change
// the markup (&lt; &gt; &amp; and numeric references) are decoded per cue, after the split.
const attr = (attrs, name) => {
  const i = attrs.indexOf(' ' + name + '="');
  if (i < 0) return NaN;
  const from = i + name.length + 3;
  return parseFloat(attrs.slice(from, attrs.indexOf('"', from)));
};

function cues(doc, open, close, tStart, tDur, scale, decodeTwice) {
  let src = doc;
  if (src.includes('<s')) src = src.replace(/<\/?s\b[^>]*>/g, '');
  src = src.replace(/\s*\n\s*/g, ' ');
  if (!decodeTwice) src = src.replaceAll('&#39;', "'").replaceAll('&quot;', '"');
  const out = [];
  for (let i = src.indexOf(open); i >= 0; i = src.indexOf(open, i)) {
    const gt = src.indexOf('>', i);
    const end = gt < 0 ? -1 : src.indexOf(close, gt);
    if (end < 0) break;
    let text = src.slice(gt + 1, end);
    if (text.includes('<')) text = text.replace(/<[^>]*>/g, '');
    if (text.includes('&')) { text = decodeEntities(text); if (decodeTwice) text = decodeEntities(text); }
    text = text.trim();
    const start = attr(src.slice(i + open.length - 1, gt), tStart);
    if (text && Number.isFinite(start)) {
      const dur = attr(src.slice(i + open.length - 1, gt), tDur);
      out.push({ start: start * scale, dur: Number.isFinite(dur) ? dur * scale : 0, text });
    }
    i = end + close.length;
  }
  return out;
}

export function parseTimedText(xml) {
  const src = String(xml ?? '');
  const a = cues(src, '<p ', '</p>', 't', 'd', 0.001, false);
  return a.length ? a : cues(src, '<text ', '</text>', 'start', 'dur', 1, true);
}
