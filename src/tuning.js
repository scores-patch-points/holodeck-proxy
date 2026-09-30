// The keyless web scope reads Brave Search and DuckDuckGo through Google Translate's page
// proxy. Both refuse or throttle it: DuckDuckGo shows a bot check on roughly half of requests,
// and Google itself answers 429 once the Worker's addresses have made too many requests.
// Measured: retrying six times per search made things worse (success fell from 58% to 30%),
// because each retry is more load on the same throttled addresses. So a search makes at most
// `tries` attempts per engine, and the tests set retryMs to 0.
export const tuning = { tries: 2, retryMs: 300 };
