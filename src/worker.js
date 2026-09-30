// General-purpose fetch proxy — forwards any URL server-side, returns CORS-open response.
//
// No KV, no D1, no R2, no analytics bindings. The Worker fetches a URL and pipes
// the response back. Cloudflare's built-in request logging records only counts and
// status codes — not the proxied URL, headers, or body.
//
// Usage:
//   GET /raw?url=<percent-encoded-url>
//   GET /raw?url=<encoded>&timeout=10000   (ms, max 30000)
//
// Outbound request strips Cookie, Authorization, Referer, and CF-*/X-Forwarded-*
// headers so the origin sees a Cloudflare IP only, not the caller's identity.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400',
};

const STRIP_OUTBOUND = new Set([
  'cookie', 'authorization', 'referer', 'origin',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
  'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip',
  'true-client-ip',
]);

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: CORS });
    }

    const { searchParams } = new URL(request.url);
    const target = searchParams.get('url');

    if (!target) {
      return new Response('Missing ?url=', { status: 400, headers: CORS });
    }

    let targetUrl;
    try {
      targetUrl = new URL(target);
    } catch {
      return new Response('Invalid URL', { status: 400, headers: CORS });
    }

    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      return new Response('Only http/https URLs are supported', { status: 400, headers: CORS });
    }

    const timeoutMs = Math.min(parseInt(searchParams.get('timeout') || '10000', 10), 30000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    // Build a clean outbound request — nothing that identifies who asked.
    const outHeaders = new Headers();
    outHeaders.set('Accept', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');
    outHeaders.set('Accept-Language', 'en-US,en;q=0.9');
    outHeaders.set('User-Agent', 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)');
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

    return new Response(upstream.body, {
      status: upstream.status,
      headers: respHeaders,
    });
  },
};
