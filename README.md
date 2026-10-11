# holodeck-proxy

A Cloudflare Worker that gives static pages (the Fold's chat and reading surface) the three things a browser cannot do alone:

- `GET /raw?url=` — fetch an http(s) page and return it with CORS headers.
- `GET /search?scope=web|news|youtube&q=` — search results as JSON.
- `GET /yt?v=` — a YouTube video's title, description and caption transcript.

It stores nothing and writes no logs.

## Web search reliability — set a Brave Search API key

Without a key, `scope=web` reads DuckDuckGo and Brave through Google Translate's page proxy. Both throttle it:
measured on 2026-10-05, **9 of 20 everyday queries succeeded (45%)**, the rest answered 502. Anything that
depends on web search (a recipe, an itinerary, a how-to) fails about half the time.

With a key, the Worker asks Brave's Search API first and keeps the keyless engines as the fallback.

1. Create an API key at https://api-dashboard.search.brave.com (the *Search* plan: $5 per 1,000 requests with
   $5 in free monthly credits, so about 1,000 free searches a month; a card is required as an anti-fraud check
   and is not charged within the free credit — confirm current terms there).
2. `cd holodeck-proxy && npx wrangler secret put BRAVE_API_KEY` and paste the key.
3. `npx wrangler deploy`.
4. Check: `curl 'https://<your-worker>/search?scope=web&q=banana+bread+recipe'` returns `"engine":"Brave Search API"`.

The key is sent only to Brave, only in the `X-Subscription-Token` header, and never appears in a response,
error or log. Remove it any time with `npx wrangler secret delete BRAVE_API_KEY`; the Worker returns to the
keyless path. A search through the API sends the query text to Brave from the Worker.

## Tests

`npm test` (stubs every outbound fetch; nothing leaves the machine).
