/* ═══════════════════════════════════════════════════════════════════════════
   Prêt-à-Fit — /api/search

   Handles four different jobs, told apart by the "mode" the frontend sends:
     'search'   — product search (uses web_search, needs lots of tokens)
     'fitcheck' — verdict on one garment (no web search, medium tokens)
     'guide'    — personal shopping guide (no web search, most tokens of the
                  non-search modes; it's the longest structured reply here)
     'quiz'     — short body/colour analysis (no web search, few tokens)
   Plus a separate "validateUrls" mode used by the link checker.

   Anything with no recognised mode falls through to 'quiz' and its 500-token
   limit, which will cut a long reply off mid-sentence. Any NEW prompt type
   must therefore send its own mode and get its own branch below.
   ═══════════════════════════════════════════════════════════════════════════ */

import { addStats, shopOf, pipeline, storeReady, VISIT_STEPS, VISIT_SOURCES } from '../lib/store.js';   // running totals for the weekly report (2 Dec 2026)
import { gate, afterSearch, refundSearch, stepAllowed, isOwnerRequest } from '../lib/usage.js';
import { cleanExample, readExample, saveExample, clearExample } from '../lib/example.js';   // "See an example" (13 Dec 2026)
import { affiliateConfig, consentNeeded } from '../lib/affiliate.js';

/* ── Abuse / cost protection ──────────────────────────────────────────────
   This endpoint spends real money on every call, so it should only answer
   requests coming from your own site. If you ever need to call it from
   somewhere else (a test tool, Postman, a new domain), either add the domain
   to ALLOWED_ORIGIN_HOSTS below or set REQUIRE_KNOWN_ORIGIN to false.
   ──────────────────────────────────────────────────────────────────────── */
const REQUIRE_KNOWN_ORIGIN = true;

/* ── Cost logging ─────────────────────────────────────────────────────────
   Every call to this endpoint spends real money, and until now nobody knew
   how much. The spec has said "max 3 searches per request to control cost"
   since July, but no such cap was ever set in the code (see the web_search
   tool below — there is no `max_uses`), so the model runs as many searches
   as it decides it needs. Comparison-style questions can run ten or more.

   So every call now logs what it actually used. Find these in Vercel →
   your project → the Logs tab, and filter for "[COST]".

   The token counts and the search count come straight from the API and are
   exact. The dollar figure is worked out from the two rates below.
   ⚠️ VERIFY THESE RATES at claude.com/pricing before trusting the estimate —
   they are the published rates for this model family, not a quote. The raw
   numbers on each log line stay correct either way, so the estimate being
   off does not spoil the measurement.
   ──────────────────────────────────────────────────────────────────────── */
/* Published per-million-token rates (input, output) in USD, checked 27 Nov
   2026 at platform.claude.com. Any model not listed is estimated at the
   Sonnet 4.6 rate, which is the highest of these. */
const MODEL_PRICES = {
  'claude-sonnet-5-5': [2, 10],
  'claude-sonnet-5':   [2, 10],
  'claude-sonnet-4-6': [3, 15],
  // Added 28 Nov 2026.  Haiku 5.5 is priced by prompt length: $0.10/$0.50
  // up to 100,000 input tokens, $0.50/$2.50 for the whole request above.
  'claude-haiku-5-5':  [0.1, 0.5]
};
const HAIKU_LONG_PROMPT = { over: 100000, prices: [0.5, 2.5] };
const PRICE_PER_WEB_SEARCH  = 0.01;   // USD per search ($10 per 1,000)

/* ── Which AI model, and how hard it thinks ───────────────────────────────
   Switched from claude-sonnet-4-6 to claude-sonnet-5-5 on 27 Nov 2026: newer,
   better at search-and-find work, and cheaper per token ($2/$10 vs $3/$15).

   Both can be changed in Vercel → Settings → Environment Variables, with no
   code change (redeploy afterwards):
     SEARCH_MODEL   e.g. claude-sonnet-4-6 to go back to the old model
     SEARCH_EFFORT  low | medium | high (default high) — how much the newer
                    models think between searches. Lower = cheaper and faster.
     SEARCH_MAX_WEB_SEARCHES  how many web searches one product search may run
                    (default 6; each costs about 1 cent plus the tokens). */
const MODEL = (process.env.SEARCH_MODEL || 'claude-sonnet-5-5').trim();
const EFFORT = ['low', 'medium', 'high'].includes((process.env.SEARCH_EFFORT || '').trim())
  ? process.env.SEARCH_EFFORT.trim() : 'high';
const MAX_WEB_SEARCHES = Math.min(10, Math.max(1, parseInt(process.env.SEARCH_MAX_WEB_SEARCHES || '6', 10) || 6));
/* Top-up rounds (added 28 Nov 2026 to cut cost): when links fail and the app
   asks for replacements, that request needs only a few pieces, so it gets a
   smaller search budget.  Each web search also pulls ~9,000 tokens of results
   into the prompt, so this saves on tokens as well as search fees.
     SEARCH_REFILL_WEB_SEARCHES  (default 4) */
const REFILL_WEB_SEARCHES = Math.min(MAX_WEB_SEARCHES, Math.max(1, parseInt(process.env.SEARCH_REFILL_WEB_SEARCHES || '4', 10) || 4));
/* Occasion searches show 8 results rather than 4 (29 Nov 2026), so their
   first round gets a bigger budget — cheaper than a whole top-up round.
   8 web searches found 8 products in the first live test (6 survived the
   checks); 10 was tried the same evening and found 12, but cost $0.45, not
   the ~$0.31 expected — each extra search adds results that every later
   step re-reads (156k input tokens against 79k) — so it's back to 8.
     SEARCH_WIDE_WEB_SEARCHES  (default 8, at most 10) */
const WIDE_WEB_SEARCHES = Math.min(10, Math.max(1, parseInt(process.env.SEARCH_WIDE_WEB_SEARCHES || '8', 10) || 8));

/* ── Second opinion on links a shop won't let us check (28 Nov 2026) ──────
   ASOS, Nordstrom, Farfetch, Net-a-Porter and Saks block our own checker, so
   their links were kept unchecked — and owner testing found sold-out pieces,
   a men's coat in a women's search, and a sold Farfetch item whose address
   now shows a listing page.  For each blocked link, a small, cheap model
   opens the page with Anthropic's web fetch tool (which some of those shops
   let in) and says whether it's that product, still for sale, and from the
   right department.  If it can't get in either, the link is kept as before.
     VERIFY_BLOCKED  set to "off" to switch this off
     VERIFY_MODEL    default claude-haiku-5-5 (about a tenth of a cent a link) */
const VERIFY_ON = (process.env.VERIFY_BLOCKED || '').trim().toLowerCase() !== 'off';
const VERIFY_MODEL = (process.env.VERIFY_MODEL || 'claude-haiku-5-5').trim();
const MAX_VERIFY_PER_CHECK = 8;
const VERIFY_TIMEOUT_MS = 25000;

/* Claude 5-generation models think before answering unless told otherwise,
   and that thinking counts toward max_tokens — enough to cut a 500-token
   quiz reply off half way. "between_tools" turns off the up-front thinking
   and keeps only the short think between web searches (deciding what to look
   for next), which is the part that helps here. Older models don't accept
   these settings at all, so they're only sent to 5-generation models. */
export function isFiveGeneration(model) {
  return /^claude-(sonnet|opus|haiku|fable|mythos)-5(\b|-)/.test(model);
}

/* The thinking setting to send, or null for none.  Haiku 5.5 refuses
   "between_tools" (found live 28 Nov 2026: 400 "thinking.type.between_tools
   is not supported for this model"), so Haiku gets none and a larger
   max_tokens instead.  If any model refuses it in future, the calls below
   also retry once without it (dropThinkingOn400). */
export function thinkingFor(model) {
  if (!isFiveGeneration(model) || /^claude-haiku-/.test(model)) return null;
  return { type: 'between_tools' };
}

export function isThinkingRefusal(status, message) {
  return status === 400 && /thinking/i.test(String(message || ''));
}

function pricesFor(model, inputTokens) {
  if (model === 'claude-haiku-5-5' && (inputTokens || 0) > HAIKU_LONG_PROMPT.over) return HAIKU_LONG_PROMPT.prices;
  return MODEL_PRICES[model] || MODEL_PRICES['claude-sonnet-4-6'];
}

export function costOf(model, usage) {
  if (!usage) return 0;
  const inTok = usage.input_tokens || 0, outTok = usage.output_tokens || 0;
  const searches = (usage.server_tool_use && usage.server_tool_use.web_search_requests) || 0;
  const [pIn, pOut] = pricesFor(model, inTok);
  return (inTok / 1e6) * pIn + (outTok / 1e6) * pOut + searches * PRICE_PER_WEB_SEARCH;
}

function logCost(mode, usage) {
  if (!usage) { console.log('[COST] mode=' + mode + ' usage=unavailable'); return; }

  const inTok  = usage.input_tokens || 0;
  const outTok = usage.output_tokens || 0;
  // Cached tokens are billed differently, but nothing here uses caching yet.
  const cacheRead  = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const searches = (usage.server_tool_use && usage.server_tool_use.web_search_requests) || 0;

  const dollars = costOf(MODEL, usage);

  console.log(
    '[COST] mode=' + mode + ' model=' + MODEL +
    ' searches=' + searches +
    ' in=' + inTok +
    ' out=' + outTok +
    (cacheRead || cacheWrite ? ' cacheRead=' + cacheRead + ' cacheWrite=' + cacheWrite : '') +
    ' est=$' + dollars.toFixed(4)
  );
}

/* ── Grounding: every product link must come from the search itself ───────
   Added 26 Nov 2026 after testing found invented links: a "Leisure Lab Linen
   Resort Short" whose link was a real Nordstrom page for a play mat (the AI
   made up a product number), and an Isabel Marant dress pointing at
   Mytheresa's beach-dresses listing.

   The prompts have always said "only use URLs from your search results", but
   nothing enforced it. Now it is enforced here: the API hands back every page
   the web search returned (web_search_tool_result blocks, plus citations), and
   any product whose link isn't among them is dropped before the browser ever
   sees it. The model can only know a real product link if a search returned
   it — anything else was constructed.

   Links are compared on host (ignoring "www.") and path (ignoring case and a
   trailing slash). Query strings are ignored, because retailers add and drop
   tracking parameters freely. */
function normaliseForMatch(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = decodeURIComponent(u.pathname).toLowerCase().replace(/\/+$/, '');
    return host + path;
  } catch {
    return null;
  }
}

export function collectSearchResultUrls(content) {
  const found = new Set();
  const add = (u) => { const n = normaliseForMatch(u); if (n) found.add(n); };
  for (const block of content || []) {
    if (block && block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const r of block.content) if (r && r.url) add(r.url);
    }
    if (block && block.type === 'text' && Array.isArray(block.citations)) {
      for (const c of block.citations) if (c && c.url) add(c.url);
    }
  }
  return found;
}

function parseItemArray(text) {
  let raw = String(text || '').replace(/```json|```/g, '').trim();
  if (!raw.startsWith('[')) {
    const m = raw.match(/\[[\s\S]*\]/);
    if (!m) return null;
    raw = m[0];
  }
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

/* Returns the text to send back: the same JSON array, minus any product
   whose link wasn't returned by a search. If the reply can't be read as a
   list at all, it's passed through untouched and the browser handles it as
   before. */
export function groundResults(resultText, content) {
  const items = parseItemArray(resultText);
  if (!items) return { text: resultText, kept: null, dropped: [] };
  const known = collectSearchResultUrls(content);
  const kept = [], dropped = [], relabelled = [];
  for (const item of items) {
    const n = item && normaliseForMatch(item.url);
    if (n && known.has(n)) {
      const was = item.retailer;
      if (labelByLink(item)) relabelled.push(was + '→' + item.retailer);
      kept.push(item);
    }
    else dropped.push(item && item.url);
  }
  return { text: JSON.stringify(kept), kept: kept.length, dropped, relabelled };
}

/* Added 2 Dec 2026: the shop name on a card must be where the link goes.
   A test search showed "Shopbop" on an amazon.com listing for "BOP Women's
   Cora Wrap Coat" — BOP is Shopbop's own label, and Shopbop is owned by
   Amazon, so the AI named the shop after the brand.  Tapping it then opened
   Amazon, which looks like a mistake (or worse) to the person.  For the big
   marketplaces, whatever the AI called the shop, the card now says the
   marketplace's own name.  Ordinary shops are left alone: their names often
   differ from their web addresses (ME+EM is meandem.com, J.Crew jcrew.com).
   Returns true when the name was changed. */
const MARKETPLACES = { amazon: 'Amazon', ebay: 'eBay', walmart: 'Walmart', etsy: 'Etsy', poshmark: 'Poshmark', depop: 'Depop', temu: 'Temu', shein: 'SHEIN', aliexpress: 'AliExpress' };
export function labelByLink(item) {
  if (!item || !item.url) return false;
  let host;
  try { host = baseDomain(new URL(item.url).hostname); } catch { return false; }
  const name = MARKETPLACES[host.split('.')[0]];
  if (!name || String(item.retailer || '').trim().toLowerCase() === name.toLowerCase()) return false;
  item.retailer = name;
  return true;
}

/* ── One-shop searches ────────────────────────────────────────────────────
   Added 27 Nov 2026: "Only search one shop" on the search form, and "Shop
   more at [retailer]" on each product card. The browser sends
   shop: { name, domain } — domain only when known (from a product's link, or
   typed as a web address). The shop's name and domain come from the user,
   so both are cleaned up before going anywhere near the AI's instructions. */
export function cleanShop(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').replace(/[^\p{L}\p{N} &'.,+\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  let domain = String(raw.domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[\/?#]/)[0].replace(/^www\./, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) || domain.length > 80) domain = '';
  if (!name && !domain) return null;
  return { name: name || domain, domain: domain ? baseDomain(domain) : '' };
}

/* "shop.lululemon.com" → "lululemon.com", "www2.hm.com" → "hm.com",
   "marksandspencer.co.uk" stays as it is. Good enough to tell one shop's
   pages from another's; not a full public-suffix list. */
export function baseDomain(host) {
  const parts = String(host || '').toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const second = parts[parts.length - 2];
  const shortSecond = ['co', 'com', 'net', 'org', 'gov', 'ac', 'edu'].includes(second) && parts[parts.length - 1].length === 2;
  return parts.slice(shortSecond ? -3 : -2).join('.');
}

function onShop(url, domain) {
  try { return baseDomain(new URL(url).hostname) === domain; } catch { return false; }
}

const ALLOWED_ORIGIN_HOSTS = [
  'pret-a-fit.com',
  'www.pret-a-fit.com',
  'localhost',
  '127.0.0.1'
];

function isAllowedOrigin(originHeader) {
  if (!originHeader) return false;
  try {
    const host = new URL(originHeader).hostname.toLowerCase();
    if (ALLOWED_ORIGIN_HOSTS.includes(host)) return true;
    // Vercel preview deployments (e.g. pret-a-fit-abc123.vercel.app)
    if (host.endsWith('.vercel.app')) return true;
    return false;
  } catch {
    return false;
  }
}

const BROWSER_HEADERS = {
  // Mimic a real browser so retailers don't block the request
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,*/*'
};

// Phrases that show up on "soft 404" pages — pages that return a normal 200 OK
// status but are actually a "we couldn't find that" or "item unavailable" page.
const DEAD_PAGE_PHRASES = [
  'page not found', "page you're looking for", '404 error', '404 not found',
  'product not found', 'item not found', 'no longer available',
  "we can't find that page", "we couldn't find that page", 'this page is not available',
  "this page isn't available", 'sorry, this item', 'item is no longer available',
  'product is no longer available', 'no longer sold', 'this product has been discontinued',
  "oops! that page can't be found"
];
// Deliberately NOT included: 'sold out' / 'out of stock'. These appear on
// perfectly good product pages where just one size is unavailable, so
// matching on them would throw away results you want to keep.

// Never let the link checker fetch internal / private addresses. Without this,
// anyone who found this endpoint could use your server to probe machines that
// aren't reachable from the public internet.
const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i, /^127\./, /^0\./, /^10\./, /^192\.168\./,
  /^172\.(1[6-9]|2[0-9]|3[01])\./, /^169\.254\./, /^\[?::1\]?$/, /\.local$/i,
  /^metadata\./i
];

const MAX_URLS_PER_CHECK = 40;

export function expectedDepartment(gender) {
  const g = String(gender || '').toLowerCase();
  return g === 'women' ? 'women' : g === 'men' ? 'men' : '';
}

export function secondOpinionPrompt(url, name, dept, colour) {
  const c = String(colour || '').replace(/"/g, "'").slice(0, 40);
  return `Open this product link with web_fetch (follow a redirect if it gives one), then check it.

Link: ${url}
Product we expect: "${String(name).replace(/"/g, "'").slice(0, 200)}"
${c ? `Colour we expect: ${c}` : 'Colour: any'}
${dept ? `Department we expect: ${dept}'s` : 'Department: any'}

Reply with ONLY this JSON, nothing else:
{"opened": true or false, "productPage": true or false, "sameProduct": true or false, "buyable": "yes" or "no" or "unknown", "department": "women" or "men" or "unisex" or "kids" or "unknown", "image": "address of the product photo, or empty", "imageColour": "the colour shown in that photo, or unknown"}

- opened: false if the page could not be fetched, or it is a bot check, "access denied", "browser not supported" or other page with no real product details on it.
- productPage: true only for a page about one specific product — not a listing of many products, a search page, a category page or a home page.
- sameProduct: true if the page is about the product we expect (small wording differences are fine; a different item is not).
- buyable: about the colour we expect, if one is given.  "no" if the page says sold out, out of stock, no longer available, or every size is unavailable — or if the colour we expect is shown as sold out or unavailable, even when other colours can be bought; "yes" if it shows that colour can be bought now (a price with an add-to-bag button, or sizes to choose); "unknown" if it doesn't say.
- department: from the page's breadcrumb, category, sizing or wording.
- image: the full web address of a photo of this product, copied exactly from the page you fetched (not a logo, icon or small swatch).  Prefer a photo in the colour we expect, if the page has one.  If the page doesn't show one, use "".  Never make one up.
- imageColour: the colour of the product in that photo, if the page makes it clear (for example the address or its caption names the colour); otherwise "unknown".`;
}

// What the second opinion means for the link.  Returns null to leave the
// link as it was (kept, unchecked), or { alive, stock, reason }.
export function judgeOpinion(op, dept) {
  if (!op || op.opened !== true) return null;
  if (op.productPage === false) return { alive: false, reason: 'second opinion: not a product page' };
  if (op.sameProduct === false) return { alive: false, reason: 'second opinion: a different product' };
  if (op.buyable === 'no') return { alive: false, reason: 'second opinion: sold out' };
  const d = String(op.department || '').toLowerCase();
  if (dept && (d === 'kids' || (dept === 'women' && d === 'men') || (dept === 'men' && d === 'women'))) {
    return { alive: false, reason: "second opinion: " + d + "'s item" };
  }
  if (op.productPage === true && op.sameProduct === true) {
    return { alive: true, stock: op.buyable === 'yes' ? 'in' : 'unknown', image: typeof op.image === 'string' ? op.image : '',
             imageColour: typeof op.imageColour === 'string' ? op.imageColour : '',
             reason: 'second opinion: confirmed' + (op.buyable === 'yes' ? ' in stock' : '') };
  }
  return null;
}

function parseOpinion(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

async function secondOpinion(url, name, gender, colour) {
  const dept = expectedDepartment(gender);
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { return { verdict: null, cost: 0, note: 'bad url' }; }
  const body = {
    model: VERIFY_MODEL,
    max_tokens: 2000,
    // max_uses 2: a page that redirects needs a second fetch (one check
    // ended "max_uses_exceeded" on 29 Nov 2026).
    tools: [{ type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 2, max_content_tokens: 8000, allowed_domains: [host] }],
    messages: [{ role: 'user', content: secondOpinionPrompt(url, name, dept, colour) }]
  };
  const think = thinkingFor(VERIFY_MODEL);
  if (think) body.thinking = think;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), VERIFY_TIMEOUT_MS);
  try {
    const send = () => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    let r = await send();
    let data = await r.json().catch(() => ({}));
    if (!r.ok && body.thinking && isThinkingRefusal(r.status, data.error && data.error.message)) {
      delete body.thinking;
      r = await send();
      data = await r.json().catch(() => ({}));
    }
    if (!r.ok) return { verdict: null, cost: 0, note: 'api ' + r.status + (data.error && data.error.message ? ': ' + String(data.error.message).slice(0, 120) : '') };
    const cost = costOf(VERIFY_MODEL, data.usage);
    const blocks = data.content || [];
    const fetchErr = blocks.find(b => b.type === 'web_fetch_tool_result' && b.content && b.content.type === 'web_fetch_tool_result_error');
    if (fetchErr) return { verdict: null, cost, note: 'fetch ' + (fetchErr.content.error_code || 'error') };
    const op = parseOpinion(blocks.filter(b => b.type === 'text').map(b => b.text).join(''));
    if (!op) return { verdict: null, cost, note: 'no answer' };
    if (op.opened !== true) return { verdict: null, cost, note: "couldn't open" };
    return { verdict: judgeOpinion(op, dept), cost, note: '' };
  } catch (e) {
    return { verdict: null, cost: 0, note: e && e.name === 'AbortError' ? 'timed out' : 'error' };
  } finally {
    clearTimeout(timer);
  }
}

function isCheckableUrl(url) {
  if (typeof url !== 'string' || url.length > 2000) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (PRIVATE_HOST_PATTERNS.some(p => p.test(u.hostname))) return false;
    return true;
  } catch {
    return false;
  }
}

// If a URL redirects somewhere far shallower than where it started (e.g. a
// specific product page bouncing to the site's homepage or top-level shop
// page), that's a classic sign the original product no longer exists.
function looksLikeHomepageRedirect(originalUrl, finalUrl) {
  try {
    const o = new URL(originalUrl);
    const f = new URL(finalUrl);
    if (o.hostname.replace(/^www\./, '') !== f.hostname.replace(/^www\./, '')) return true;
    const oDepth = o.pathname.split('/').filter(Boolean).length;
    const fDepth = f.pathname.split('/').filter(Boolean).length;
    return oDepth > 1 && fDepth <= 1;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, method) {
  return fetch(url, {
    method,
    redirect: 'follow',
    signal: AbortSignal.timeout(8000),
    headers: BROWSER_HEADERS
  });
}

async function checkUrl(url) {
  if (!isCheckableUrl(url)) return { url, alive: false };

  try {
    let r = await fetchWithTimeout(url, 'HEAD');
    let usedGet = false;

    // A lot of retailers block or mishandle HEAD requests — if we get a
    // status that looks like that rather than a real answer, retry with GET.
    if ([405, 501, 403].includes(r.status)) {
      r = await fetchWithTimeout(url, 'GET');
      usedGet = true;
    }

    // Hard failure statuses — clearly dead.
    if (r.status === 404 || r.status === 410) return { url, alive: false };

    // 403/429/5xx — likely bot-blocking or a temporary hiccup, not a dead
    // product. Keep it rather than risk hiding a perfectly good link.
    if (r.status >= 400) return { url, alive: true };

    const isHtml = (r.headers.get('content-type') || '').includes('text/html');

    // Landed on the homepage/top-level shop page instead of a product page —
    // strong signal the specific product is gone. Confirm with a content
    // check before condemning it, since some sites route this way
    // intentionally without the product actually being unavailable.
    //
    // NOTE: a HEAD response has no body, so we must re-fetch with GET to read
    // anything. The previous version read the empty HEAD body and always came
    // back blank, which meant this check silently never fired.
    if (looksLikeHomepageRedirect(url, r.url)) {
      const bodyText = await readPageText(r, url, usedGet);
      if (bodyText && DEAD_PAGE_PHRASES.some(p => bodyText.includes(p))) {
        return { url, alive: false };
      }
      // Redirected but no clear "not found" language — uncertain, keep it.
      return { url, alive: true };
    }

    // Normal 200-series response on what looks like the right page. If we
    // already pulled the HTML (because we fell back to GET), scan it for
    // soft-404 wording before trusting the status code. We don't spend an
    // extra GET here — that would double the time of every single search.
    if (usedGet && isHtml) {
      const bodyText = await readPageText(r, url, true);
      if (bodyText && DEAD_PAGE_PHRASES.some(p => bodyText.includes(p))) {
        return { url, alive: false };
      }
    }

    return { url, alive: true };
  } catch {
    // Network timeout, DNS failure, etc. — uncertain, not necessarily dead.
    return { url, alive: true };
  }
}

/* ── Is this page actually the product? ──────────────────────────────────
   Added 26 Nov 2026. The old check only asked "does the page load?", and both
   bad links found in testing loaded perfectly: one was the wrong product, the
   other a category listing. So when the browser sends the product's name
   along with its link, we read the page and ask two more questions:

     1. Does the page title match the product name? A Nordstrom page titled
        "Play Mat with Arch" is not a "Linen Resort Short".
     2. Is it a product page at all? Retailers mark product pages for Google
        Shopping (schema.org "Product" data, or og:type "product"); listing
        pages don't carry that. A page with no product marker whose address
        also looks like a category ("/clothing/beachwear/beach-dresses") is
        rejected.

   When we can't tell — the retailer blocked our request, served a "checking
   your browser" page, had no title, or timed out — the link is KEPT. Blocking
   is common and says nothing about the link, and the job here is to remove
   links we know are wrong, not to throw away good ones on a hunch. */

// 27 Nov 2026: was 300 KB. Shopbop's stock label sat at about 390 KB of a
// 1.6 MB page, so a sold-out skirt passed. Pages are read as they arrive and
// reading stops here, inside the same 8-second limit as before.
const CHECK_BYTES = 1536 * 1024;

// Pages a retailer shows instead of the real one when it suspects a bot.
const BLOCK_PAGE_TITLES = /access denied|just a moment|attention required|are you a robot|captcha|pardon our interruption|request blocked|security check|forbidden|bot detection|please verify|one more step/i;

// Words that say nothing about WHICH product it is.
const NAME_STOPWORDS = new Set([
  'the','and','with','for','by','of','in','a','an','to','on','at','from','new',
  'women','womens','woman','men','mens','man','unisex','ladies','size','sizes',
  'shop','buy','online','official','store','sale','free','shipping','us','uk','en'
]);

function stemWord(w) {
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function nameTokens(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 2 && !NAME_STOPWORDS.has(w))
    .map(stemWord);
}

/* How well the product name matches the page title. A token counts as found
   if it appears in the title as a word, or inside a run-together title word
   ("minidress" vs "mini dress"). Passing needs two matching words, or half
   the name for very short names. Deliberately generous: product names on
   retailer pages are often worded differently from the AI's version. */
export function titleMatches(productName, pageTitle) {
  const want = [...new Set(nameTokens(productName))];
  if (!want.length) return true;                 // nothing to compare
  const have = nameTokens(pageTitle);
  if (!have.length) return true;                 // no title — can't judge
  const haveSet = new Set(have);
  const joined = have.join('');
  const matched = want.filter(w => haveSet.has(w) || (w.length >= 4 && joined.includes(w))).length;
  return matched >= 2 || matched / want.length >= 0.5;
}

export function extractPageFacts(html) {
  const pick = (re) => { const m = html.match(re); return m ? decodeEntities(m[1]).trim() : ''; };
  const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const ogTitle = pick(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)["']/i)
               || pick(/<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:title["']/i);
  const ogType = pick(/<meta[^>]+property=["']og:type["'][^>]*content=["']([^"']*)["']/i)
              || pick(/<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:type["']/i);
  // Listing pages ALSO carry "Product" data — one entry per item shown (a
  // Mytheresa listing tested on 26 Nov had 60, inside an "ItemList"), so the
  // marker only means "a product page" when it appears a few times at most
  // and there's no list wrapper around it.
  const productCount = (html.match(/"@type"\s*:\s*\[?\s*"(?:https?:\/\/schema\.org\/)?Product"/gi) || []).length;
  const hasList = /"@type"\s*:\s*\[?\s*"(?:https?:\/\/schema\.org\/)?(ItemList|CollectionPage|OfferCatalog|SearchResultsPage)"/i.test(html);
  const isListing = hasList || productCount >= 4;
  const isProduct = (!isListing && productCount >= 1)
                 || /product/i.test(ogType)
                 || /itemtype=["']https?:\/\/schema\.org\/Product["']/i.test(html);
  // Stock, from the product's structured data: one "availability" per offer,
  // usually one offer per size. Sold out only when NO offer is buyable — one
  // sold-out size on an otherwise available product must not sink it.
  //
  // Shops publish stock in a few standard ways; all are read:
  //   "availability": "https://schema.org/InStock"        (JSON-LD — most shops)
  //   itemprop="availability" href=".../OutOfStock"       (older microdata)
  //   <meta property="product:availability" content="out of stock">
  const avail = [
    ...(html.match(/"availability"\s*:\s*"[^"]*"/gi) || []),
    ...(html.match(/<[^>]*itemprop=["']availability["'][^>]*>/gi) || []),
    ...(html.match(/<meta[^>]+property=["'](?:product|og):availability["'][^>]*>/gi) || [])
  ].map(a => a.toLowerCase());
  const buyable = avail.filter(a => /instock|in stock|in_stock|limitedavailability|preorder|presale|backorder|onlineonly|instoreonly/.test(a)).length;
  const soldOut = avail.filter(a => /outofstock|out of stock|out_of_stock|"oos"|'oos'|soldout|discontinued/.test(a)).length;
  // Some shops (ASOS, 27 Nov 2026) leave stock out of the standard data but
  // carry their own per-size flag in the page: "isInStock": false. Used only
  // when the standard data says nothing. Sold out only if every flag is false.
  const flagsIn  = (html.match(/"(?:isInStock|inStock)"\s*:\s*true/g) || []).length;
  const flagsOut = (html.match(/"(?:isInStock|inStock)"\s*:\s*false/g) || []).length;
  let stock = 'unknown';
  if (buyable > 0) stock = 'in';
  else if (soldOut > 0) stock = 'out';
  else if (flagsIn > 0) stock = 'in';
  else if (flagsOut > 0) stock = 'out';
  const isSoldOut = !isListing && stock === 'out';
  // The product's photo (added 29 Nov 2026).  Web search results carry no
  // image addresses, so the AI's "imageUrl" was a guess and photos didn't
  // load.  Shops put the real one in the page: og:image, twitter:image, or
  // the product data's "image".
  const image = pick(/<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]*content=["']([^"']+)["']/i)
             || pick(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image(?::secure_url)?["']/i)
             || pick(/<meta[^>]+name=["']twitter:image(?::src)?["'][^>]*content=["']([^"']+)["']/i)
             || pick(/<meta[^>]+content=["']([^"']+)["'][^>]*name=["']twitter:image(?::src)?["']/i)
             || pick(/"image"\s*:\s*\[?\s*"([^"]+)"/i)
             || pick(/"image"\s*:\s*\[?\s*\{[^{}]*?"(?:url|contentUrl)"\s*:\s*"([^"]+)"/i);
  // The price on the page, for saved-piece alerts (2 Dec 2026): the shop's
  // own price tags first, then the product data.
  const priceRaw = pick(/<meta[^>]+property=["'](?:product|og):price:amount["'][^>]*content=["']([^"']+)["']/i)
                || pick(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["'](?:product|og):price:amount["']/i)
                || pick(/itemprop=["']price["'][^>]*content=["']([^"']+)["']/i)
                || pick(/"@type"\s*:\s*"(?:Offer|AggregateOffer)"[^{}]*?"(?:price|lowPrice)"\s*:\s*"?([\d.,]+)/i)
                || pick(/"(?:price|lowPrice)"\s*:\s*"?([\d.,]+)"?[^{}]*?"priceCurrency"/i)
                || pick(/"priceCurrency"\s*:\s*"[A-Z]{3}"[^{}]*?"(?:price|lowPrice)"\s*:\s*"?([\d.,]+)/i);
  const currency = (pick(/<meta[^>]+property=["'](?:product|og):price:currency["'][^>]*content=["']([A-Za-z]{3})["']/i)
                || pick(/<meta[^>]+content=["']([A-Za-z]{3})["'][^>]*property=["'](?:product|og):price:currency["']/i)
                || pick(/itemprop=["']priceCurrency["'][^>]*content=["']([A-Za-z]{3})["']/i)
                || pick(/"priceCurrency"\s*:\s*"([A-Za-z]{3})"/i) || '').toUpperCase();
  const price = parsePrice(priceRaw);
  return { title, ogTitle, isProduct, isListing, isSoldOut, stock, image, price, currency };
}

// "1,299.00" → 1299, "1.299,00" → 1299, "89,90" → 89.9, "120" → 120.  null if
// it isn't a sensible price.
export function parsePrice(raw) {
  let t = String(raw || '').replace(/[^\d.,]/g, '');
  if (!t) return null;
  const lastDot = t.lastIndexOf('.'), lastComma = t.lastIndexOf(',');
  if (lastDot > -1 && lastComma > -1) {
    t = lastComma > lastDot ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  } else if (lastComma > -1) {
    t = /,\d{1,2}$/.test(t) ? t.replace(/,/g, '.') : t.replace(/,/g, '');
  } else if ((t.match(/\./g) || []).length > 1) {
    t = t.replace(/\.(?=\d{3}(\.|$))/g, '');
  }
  const n = parseFloat(t);
  return Number.isFinite(n) && n > 0 && n < 1e6 ? n : null;
}

// A photo address from a page, made absolute ("//cdn…" and "/images/…" are
// common) and limited to ordinary web addresses.  '' if it isn't usable.
export function cleanImageUrl(src, pageUrl) {
  const raw = String(src || '').trim().replace(/\\\//g, '/');
  if (!raw || /^data:/i.test(raw)) return '';
  try {
    const u = new URL(raw, pageUrl || undefined);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (u.protocol === 'http:') u.protocol = 'https:';
    if (/\.(svg|ico)(\?|$)/i.test(u.pathname)) return '';      // logos and icons, not photos
    return u.toString().slice(0, 1000);
  } catch { return ''; }
}

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/* A product address almost always carries an ID number or a product marker
   ("/product/", "/p/", "/dp/", ".html" with an ID…). One with neither is
   probably a listing. Only used together with the missing product marker,
   never on its own. */
export function looksLikeCategoryUrl(url) {
  try {
    const p = new URL(url).pathname.toLowerCase();
    if (/\d{4,}/.test(p)) return false;
    if (/\/(products?|p|dp|item|items|pd|prd|buy|style)\//.test(p)) return false;
    return true;
  } catch {
    return false;
  }
}

/* Rough length of the words a person would see, ignoring scripts, styles and tags. */
function visibleTextLength(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

async function readCapped(response, maxBytes) {
  if (!response.body || !response.body.getReader) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      let step;
      // If the 8-second limit runs out part-way through a big page, use what
      // has arrived rather than nothing.
      try { step = await reader.read(); } catch (e) { if (chunks.length) break; throw e; }
      const { done, value } = step;
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    try { reader.cancel(); } catch {}
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks.map(c => Buffer.from(c))).subarray(0, maxBytes));
}

/* Full check for a link that came with a product name. Returns
   { url, alive, reason } — reason is only for the logs. */
/* ── Colour (added 30 Nov 2026) ──────────────────────────────────────────────
   We recommend a colour because it suits the person's palette, so the colour
   matters: a J.Crew sweater linked in black was sold out in black (navy and
   green still on sale), and the card's photo showed navy.  Each result now
   names its colour; these helpers find that colour's photo on the page and
   notice when that colour, rather than the whole product, is sold out. */
const COLOUR_PARAM = /colou?r|swatch/i;
const GENERIC_COLOURS = new Set(['', 'multi', 'multicolor', 'multicolour', 'default', 'one', 'n/a', 'na', 'none']);

export function colourHints(url, colour) {
  const codes = new Set(), names = new Set();
  const addName = v => {
    const n = String(v || '').toLowerCase().replace(/[+_]/g, ' ').replace(/[^a-z0-9 \-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (n && !GENERIC_COLOURS.has(n) && n.length <= 40) names.add(n);
  };
  try {
    const u = new URL(url);
    for (const [k, v] of u.searchParams) {
      // colour settings only — not the product's own code that some shops put
      // in a colour-named setting (J.Crew's "colorProductCode=CR238")
      if (!COLOUR_PARAM.test(k) || /product|style|sku|item/i.test(k) || !v) continue;
      if (/\d/.test(v) && /^[a-z0-9]{3,14}$/i.test(v)) codes.add(v.toLowerCase());
      else addName(v);
    }
  } catch {}
  addName(colour);
  return { codes: [...codes], names: [...names] };
}

function nameRegex(name) {
  const words = name.split(/[\s-]+/).filter(Boolean).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp('(^|[^a-z])' + words.join('[-_ ]?(?:%20)?') + '([^a-z]|$)', 'i');
}

// Does the colour we're after sound like the one described?  ("light cream"
// and "cream" match; "black" and "navy" don't.)
export function sameColour(a, b) {
  const x = String(a || '').toLowerCase().trim(), y = String(b || '').toLowerCase().trim();
  if (!x || !y) return true;
  if (x.includes(y) || y.includes(x)) return true;
  const wx = new Set(x.split(/[\s\/-]+/)), wy = y.split(/[\s\/-]+/);
  return wy.some(w => w.length > 2 && wx.has(w));
}

// The page's photo of that colour, if it has one: an image address that
// carries the colour's code (e.g. CR238_BK0001) or its name, and isn't a
// little swatch, thumbnail or logo.
export function findColourImage(html, pageUrl, hints) {
  if (!hints || (!hints.codes.length && !hints.names.length)) return '';
  const text = String(html).replace(/\\\//g, '/').replace(/&amp;/g, '&');
  const re = /(?:https?:)?\/\/[^\s"'<>\\)]+?(?:\.(?:jpe?g|png|webp)(?:\?[^\s"'<>\\)]*)?|\/s7-img-facade\/[^\s"'<>\\)]+|\/is\/image\/[^\s"'<>\\)]+)/gi;
  const found = [];
  let m;
  while ((m = re.exec(text)) && found.length < 600) {
    const u = m[0];
    if (/(_sw\b|_sw\?|\$pdp_sw|swatch|thumb|icon|logo|sprite|favicon)/i.test(u)) continue;
    found.push(u);
  }
  for (const c of hints.codes) {
    const hit = found.find(u => u.toLowerCase().includes(c));
    if (hit) return cleanImageUrl(hit, pageUrl);
  }
  for (const n of hints.names) {
    const r = nameRegex(n);
    const hit = found.find(u => r.test(decodeURIComponent(u.replace(/%(?![0-9a-f]{2})/gi, '%25'))));
    if (hit) return cleanImageUrl(hit, pageUrl);
  }
  return '';
}

// Is the colour we're after marked unavailable on the page?  Looks at the
// colour's own swatch or option: a tag naming the colour (by code or name)
// that's about colour or swatches and says unavailable / sold out / disabled.
const UNAVAILABLE_MARK = /(unavailable|sold[-_ ]?out|out[-_ ]?of[-_ ]?stock|is-disabled|\bdisabled\b|\boos\b|not-available|notavailable)/i;
export function colourSoldOut(html, hints) {
  if (!hints || (!hints.codes.length && !hints.names.length)) return false;
  const text = String(html);
  const lower = text.toLowerCase();
  const tagAround = i => {
    const a = lower.lastIndexOf('<', i), b = lower.indexOf('>', i);
    return a >= 0 && b > i && b - a < 1500 ? lower.slice(a, b + 1) : '';
  };
  const probes = [...hints.codes, ...hints.names];
  for (const p of probes) {
    let i = 0, n = 0;
    while ((i = lower.indexOf(p, i)) !== -1 && n < 80) {
      const tag = tagAround(i);
      if (tag && /(swatch|colou?r)/.test(tag) && UNAVAILABLE_MARK.test(tag)) return true;
      i += p.length; n++;
    }
  }
  return false;
}

function hasSeveralColours(html) {
  return ((String(html).match(/(data-colou?r|colou?r[-_]?swatch|swatch)/gi) || []).length) >= 2;
}

/* Links from web search sometimes carry junk: tracking tags, or another whole
   address stuffed into a parameter (a Revolve link on 30 Nov 2026 was too
   long for the second opinion to open).  Those parts are dropped; everything
   else — including colour and size choices — is kept. */
const JUNK_PARAMS = /^(utm_.*|gclid|fbclid|msclkid|srsltid|mc_cid|mc_eid|_ga|_gl|sectionurl|srctype|ref|ref_|cm_mmc|cm_sp|epik|igshid)$/i;
export function cleanProductUrl(url) {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) {
      const v = u.searchParams.get(k) || '';
      if (JUNK_PARAMS.test(k) || v.length > 120 || /https?:|%3a%2f%2f/i.test(v)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch { return url; }
}

// Why a pasted link can't be watched, in a word the app turns into a sentence.
export function watchWhy(x) {
  if (x.alive) return x.blocked ? 'blocked' : 'ok';
  const r = String(x.reason || '');
  if (r === 'bad url') return 'badurl';
  if (/^sold out/.test(r)) return 'soldout';
  if (/listing page/.test(r)) return 'listing';
  if (/^redirected/.test(r)) return 'gone';
  return 'notfound';
}

/* ── Fit Check: details from the shop's page (11 Dec 2026) ────────────────
   A photo can't show fabric, stretch, length, the model's size or "runs
   small".  When someone pastes the piece's link, we read those from the page
   and pass them to the fit check as product information.  Shop pages are
   written by other people, so the text is cut short, stripped of anything
   that looks like markup, and handed over clearly marked as product data,
   never as instructions. */
const DETAIL_CHARS = 1800;
const DETAIL_PATTERNS = [
  /\b\d{1,3}\s?%\s?(?:organic\s|recycled\s|virgin\s|merino\s|mulberry\s)?[a-z]{3,}/i,          // 95% cotton
  /\bmodel(?:'s)?\s+(?:is|wears|wearing|height)\b/i,                                         // model is 5'9" and wears…
  /\b(?:true to size|runs (?:small|large|big|true)|size (?:up|down)|fits? (?:small|large|true)|relaxed fit|slim fit|regular fit|oversized fit|loose fit|fitted|cropped)\b/i,
  /\b(?:length|inseam|rise|hem|sleeve|bust|waist|hips?|chest)\b[^.]{0,40}\d+(?:\.\d+)?\s?(?:cm|mm|in\b|inches|")/i,
  /\b(?:stretch|non-stretch|no stretch|lined|unlined|lightweight|heavyweight|midweight|sheer|opaque|machine wash|hand wash|dry clean)\b/i
];

function cleanDetailText(t) {
  return decodeEntities(String(t || ''))
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>{}`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pageVisibleText(html) {
  return decodeEntities(html
    .replace(/<head[\s\S]*?<\/head>/i, ' ')
    .replace(/<title[\s\S]*?<\/title>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(?:br|\/p|\/li|\/div|\/h\d|\/tr)[^>]*>/gi, '. ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .replace(/([.!?])(?:\s*\.)+/g, '$1');
}

/* The product's own data (JSON-LD), if the page has it. */
function productJsonLd(html) {
  const blocks = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  const found = [];
  const visit = (o) => {
    if (!o || typeof o !== 'object' || found.length > 3) return;
    if (Array.isArray(o)) { o.forEach(visit); return; }
    const t = [].concat(o['@type'] || []).map(String);
    if (t.some(x => /(?:^|\/)(?:Product|ProductGroup)$/.test(x))) found.push(o);
    if (o['@graph']) visit(o['@graph']);
  };
  for (const b of blocks.slice(0, 12)) {
    const body = b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    try { visit(JSON.parse(body)); } catch {}
  }
  return found[0] || null;
}

export function extractProductDetails(html) {
  const lines = [];
  const add = (label, v, max) => {
    const t = cleanDetailText(Array.isArray(v) ? v.join(', ') : v).slice(0, max || 300);
    if (t && !lines.some(l => l.endsWith(t))) lines.push(label + ': ' + t);
  };
  const ld = productJsonLd(html);
  if (ld) {
    add('Name', ld.name, 200);
    add('Brand', ld.brand && (typeof ld.brand === 'object' ? ld.brand.name : ld.brand), 80);
    add('Colour', ld.color, 80);
    add('Material', ld.material, 200);
    add('Description', ld.description, 700);
    const props = [].concat(ld.additionalProperty || []).slice(0, 8)
      .map(p => p && p.name && p.value ? cleanDetailText(p.name) + ' ' + cleanDetailText(p.value) : '')
      .filter(Boolean);
    if (props.length) add('Details', props.join('; '), 300);
  }
  if (!lines.some(l => l.startsWith('Description:'))) {
    const pick = (re) => { const m = html.match(re); return m ? m[1] : ''; };
    add('Description', pick(/<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']*)["']/i)
      || pick(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i), 500);
  }
  // Sentences on the page about fabric, fit, length and the model.
  const text = pageVisibleText(html);
  const snippets = [];
  for (const sentence of text.split(/(?<=[.!?])\s+|\s{2,}|\s•\s|\s\|\s/)) {
    const s = sentence.trim();
    if (s.length < 6 || s.length > 220) continue;
    if (!DETAIL_PATTERNS.some(re => re.test(s))) continue;
    const k = s.toLowerCase();
    if (snippets.some(x => x.toLowerCase() === k) || lines.some(l => l.toLowerCase().includes(k))) continue;
    snippets.push(s);
    if (snippets.length >= 10) break;
  }
  if (snippets.length) add('From the page', snippets.join(' | '), 900);
  return lines.join('\n').slice(0, DETAIL_CHARS);
}

/* Reads one product page for the Fit Check.  Returns { ok, why, … }. */
export async function readProductPage(url) {
  if (!isCheckableUrl(url)) return { ok: false, why: 'badurl' };
  let r;
  try { r = await fetchWithTimeout(url, 'GET'); } catch { return { ok: false, why: 'blocked' }; }
  if (r.status === 404 || r.status === 410) return { ok: false, why: 'notfound' };
  if (r.status >= 400) return { ok: false, why: 'blocked' };
  if (!(r.headers.get('content-type') || '').includes('text/html')) return { ok: false, why: 'blocked' };
  let html = '';
  try { html = await readCapped(r, CHECK_BYTES); } catch { return { ok: false, why: 'blocked' }; }
  const facts = extractPageFacts(html);
  const titleText = (facts.title + ' ' + facts.ogTitle).trim();
  if (BLOCK_PAGE_TITLES.test(titleText)) return { ok: false, why: 'blocked' };
  if (!titleText && !facts.isProduct && visibleTextLength(html) < 200) return { ok: false, why: 'blocked' };
  if (DEAD_PAGE_PHRASES.some(p => html.toLowerCase().slice(0, 6000).includes(p))) return { ok: false, why: 'notfound' };
  const finalUrl = r.url || url;
  if (looksLikeCategoryUrl(finalUrl) && (facts.isListing || !facts.isProduct)) return { ok: false, why: 'listing' };
  const details = extractProductDetails(html);
  const images = productImageCandidates(html, finalUrl, facts.image);
  if (!details && !images.length) return { ok: false, why: 'blocked' };
  return { ok: true, why: 'ok', title: cleanDetailText(facts.ogTitle || facts.title).slice(0, 200),
           details, image: images[0] || '', images, price: facts.price, currency: facts.currency, stock: facts.stock };
}

/* Up to three photo addresses from the page, best first: the main one, then
   the product data's.  If the first won't load, the next is tried. */
export function productImageCandidates(html, pageUrl, first) {
  const out = [];
  const push = (u) => { const c = sizedImageUrl(cleanImageUrl(u, pageUrl)); if (c && !out.includes(c) && out.length < 3) out.push(c); };
  push(first);
  const ld = productJsonLd(html);
  if (ld) [].concat(ld.image || []).slice(0, 4).forEach(i => push(typeof i === 'object' && i ? (i.url || i.contentUrl) : i));
  const tw = html.match(/<meta[^>]+name=["']twitter:image(?::src)?["'][^>]*content=["']([^"']+)["']/i);
  if (tw) push(decodeEntities(tw[1]));
  return out;
}

/* Shopify shops' photos can be huge; their image server will shrink them on
   request (width=…).  Other addresses are left as they are. */
export function sizedImageUrl(u) {
  if (!u) return '';
  try {
    const x = new URL(u);
    if (x.hostname === 'cdn.shopify.com' || x.pathname.includes('/cdn/shop/')) {
      x.searchParams.set('width', '1200');
      return x.toString();
    }
  } catch {}
  return u;
}

/* A product photo, fetched here (not by the browser, which shops' image
   servers often refuse) so a Fit Check can run from a link alone. */
const FIT_IMAGE_BYTES = 3.5 * 1024 * 1024;   // Anthropic's limit is 5 MB a photo
// Only the kinds of photo the AI reads: asking for AVIF (as browsers do)
// makes some image servers — Shopify's, 11 Dec 2026 — send a kind it can't.
const FIT_IMAGE_ACCEPT = 'image/jpeg,image/png;q=0.9,image/webp;q=0.8,image/gif;q=0.5';
export async function fetchProductImage(url) {
  const fail = (why) => { console.log('[FITPHOTO] failed:', why, String(url).slice(0, 120)); return null; };
  if (!isCheckableUrl(url)) return fail('bad address');
  let r;
  try {
    r = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(8000),
      headers: Object.assign({}, BROWSER_HEADERS, { Accept: FIT_IMAGE_ACCEPT }) });
  } catch (e) { return fail('unreachable'); }
  if (!r.ok) return fail('HTTP ' + r.status);
  if (r.url && !isCheckableUrl(r.url)) return fail('redirected to a bad address');
  const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) return fail('type ' + type);
  const chunks = []; let total = 0;
  try {
    if (r.body && r.body.getReader) {
      const reader = r.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > FIT_IMAGE_BYTES) { try { reader.cancel(); } catch {} return fail('too big'); }
        chunks.push(Buffer.from(value));
      }
    } else {
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length > FIT_IMAGE_BYTES) return fail('too big');
      chunks.push(b); total = b.length;
    }
  } catch { return fail('read error'); }
  if (total < 1000) return fail('too small');   // a tracking pixel, not a photo
  return { data: Buffer.concat(chunks).toString('base64'), mediaType: type };
}

export async function checkProductPage(url, name, colour) {
  if (!isCheckableUrl(url)) return { url, alive: false, reason: 'bad url' };
  let r;
  try {
    r = await fetchWithTimeout(url, 'GET');
  } catch {
    return { url, alive: true, reason: 'unreachable — kept', blocked: true };
  }
  if (r.status === 404 || r.status === 410) return { url, alive: false, reason: 'HTTP ' + r.status };
  if (r.status >= 400) return { url, alive: true, reason: 'HTTP ' + r.status + ' (likely blocked) — kept', blocked: true };
  if (!(r.headers.get('content-type') || '').includes('text/html')) return { url, alive: true, reason: 'not html — kept' };

  let html = '';
  try { html = await readCapped(r, CHECK_BYTES); } catch { return { url, alive: true, reason: 'unreadable — kept' }; }
  const lower = html.toLowerCase();
  const facts = extractPageFacts(html);
  const titleText = (facts.title + ' ' + facts.ogTitle).trim();

  if (BLOCK_PAGE_TITLES.test(titleText)) return { url, alive: true, reason: 'bot check — kept', blocked: true };
  // A bot check in disguise: a normal "200 OK" page with no title, no product
  // and next to no visible text — just scripts that only a real browser runs.
  // (Nordstrom, 27 Nov 2026.) Nothing about the product can be read from it.
  if (!titleText && !facts.isProduct && visibleTextLength(html) < 200) {
    return { url, alive: true, reason: 'blank page (bot check) — kept', blocked: true };
  }

  if (DEAD_PAGE_PHRASES.some(p => lower.slice(0, 6000).includes(p))) {
    return { url, alive: false, reason: 'not-found page' };
  }
  // Landed on a homepage or top-level page instead of the product. (A move to
  // another host alone isn't counted — retailers redirect to regional sites
  // all the time; the title check below catches it if the product is wrong.)
  try {
    const o = new URL(url), f = new URL(r.url || url);
    const depth = (u) => u.pathname.split('/').filter(Boolean).length;
    if (depth(o) > 1 && depth(f) <= 1) return { url, alive: false, reason: 'redirected to ' + r.url };
  } catch {}
  if (titleText && !titleMatches(name, titleText)) {
    return { url, alive: false, reason: 'title "' + titleText.slice(0, 80) + '" ≠ "' + String(name).slice(0, 60) + '"' };
  }
  if (facts.isSoldOut) {
    return { url, alive: false, reason: 'sold out in every size', title: facts.ogTitle || facts.title,
             image: cleanImageUrl(facts.image, r.url || url), price: facts.price, currency: facts.currency };
  }
  const hints = colourHints(r.url || url, colour);
  if (colourSoldOut(html, hints)) {
    return { url, alive: false, reason: 'sold out in ' + (colour || hints.codes[0] || 'that colour') };
  }
  // A listing: the address has no product ID, and the page either describes
  // a list of products or doesn't describe a single one. (Product pages with
  // "you may also like" lists still pass — their addresses carry an ID.)
  if (looksLikeCategoryUrl(r.url || url) && (facts.isListing || !facts.isProduct)) {
    return { url, alive: false, reason: 'listing page, not a product' };
  }
  // The photo of the colour we're recommending, else the page's main photo —
  // flagged when the page has several colours and we couldn't tell which.
  const colourImage = findColourImage(html, r.url || url, hints);
  const photoColourUnsure = !colourImage && (hints.codes.length + hints.names.length) > 0 && hasSeveralColours(html);
  return { url, alive: true, reason: 'ok', stock: facts.stock,
           image: colourImage || cleanImageUrl(facts.image, r.url || url), photoColourUnsure,
           price: facts.price, currency: facts.currency, title: facts.ogTitle || facts.title };
}

// Reads a slice of the page as lowercase text. If all we have is a HEAD
// response (no body), fetch the page properly first.
async function readPageText(response, url, alreadyHaveBody) {
  try {
    let r = response;
    if (!alreadyHaveBody) {
      r = await fetchWithTimeout(url, 'GET');
      if (!(r.headers.get('content-type') || '').includes('text/html')) return '';
    }
    const full = await r.text();
    return full.slice(0, 6000).toLowerCase();
  } catch {
    return '';
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (REQUIRE_KNOWN_ORIGIN && !isAllowedOrigin(req.headers.origin)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const {
    prompt, imageBase64, imageMediaType,
    image2Base64, image2MediaType, validateUrls, mode
  } = req.body;
  const shop = cleanShop(req.body.shop);

  // ── Affiliate link settings for the app (added 9 Dec 2026) ──────────────
  // Which brands' links go through Awin (see lib/affiliate.js).  Nothing
  // secret: the publisher ID and advertiser IDs appear in every Awin link.
  // ── Consent records (added 10 Dec 2026) ─────────────────────────────────
  // Every Accept or Reject on the affiliate cookie banner is recorded, so we
  // can show Awin a visitor's consent if asked (Awin's GDPR Annex: within 14
  // days).  Kept under consent:<code> — the random code the visitor's device
  // made, also sent with their Awin links as clickref2 — as a list of
  // { at, choice, version, country, member }.  No name, email or account id.
  // Kept 2 years after the last answer.  To find one: Upstash → Data Browser
  // → search consent:<code> (the code is in Awin's click report, clickref2).
  if (req.body.consentLog) {
    const c = req.body.consentLog || {};
    const id = String(c.id || '');
    const choice = c.choice === 'yes' ? 'yes' : c.choice === 'no' ? 'no' : '';
    const version = String(c.version || '').replace(/[^0-9a-z.-]/gi, '').slice(0, 20);
    if (!/^[a-f0-9]{16,32}$/.test(id) || !choice || !version) return res.status(400).json({ error: 'Bad consent record' });
    if (!storeReady()) return res.status(200).json({ ok: false, reason: 'store' });
    const g = await gate(req, 'check');
    if (!g.ok) return res.status(429).json({ error: g.error || 'Slow down' });
    const country = String(req.headers['x-vercel-ip-country'] || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2);
    const rec = { at: new Date().toISOString(), choice, version, country, member: c.member === true };
    const out = await pipeline([
      ['RPUSH', 'consent:' + id, JSON.stringify(rec)],
      ['LTRIM', 'consent:' + id, -50, -1],
      ['EXPIRE', 'consent:' + id, 730 * 86400]
    ]);
    if (!out.length || !(Number(out[0]) > 0)) {
      console.log('[CONSENT] could not save — the app will try again next visit');
      return res.status(200).json({ ok: false, reason: 'store' });
    }
    await addStats({ ['consent_' + choice]: 1 });
    console.log('[CONSENT] ' + choice + ' ' + (country || '??') + ' v' + version);
    return res.status(200).json({ ok: true });
  }

  // consentRegion: whether this visitor is in the UK or EU (from Vercel's
  // country header), so the app knows to ask before using Awin links.
  // country: the same header, so a brand with one programme per country
  // (Bloomingdale's UK and Australia, 11 Dec 2026) gets the right one.
  // "private" so a shared cache never hands one country's answer to another.
  if (req.body.affiliateConfig) {
    res.setHeader('Cache-Control', 'private, max-age=300');
    const country = String(req.headers['x-vercel-ip-country'] || '').toUpperCase();
    return res.status(200).json({ config: affiliateConfig(),
      consentRegion: consentNeeded(country),
      country: /^[A-Z]{2}$/.test(country) ? country : '' });
  }

  // ── A photo that wouldn't display (added 29 Nov 2026) ────────────────────
  // The app reports product photos that failed both directly and through the
  // photo service, so the logs show why found photos aren't appearing.
  if (req.body.imageFailed) {
    const list = (Array.isArray(req.body.imageFailed) ? req.body.imageFailed : [req.body.imageFailed])
      .slice(0, 12).map(u => String(u || '').replace(/[\r\n]/g, ' ').slice(0, 200));
    console.log('[IMG-FAIL] ' + list.join(' | '));
    const shops = {};
    list.forEach(u => { const k = shopOf(u) + '|img_failed'; shops[k] = (shops[k] || 0) + 1; });
    await addStats({ img_failed: list.length }, shops);
    return res.status(200).json({ ok: true });
  }

  // ── A search finished (added 2 Dec 2026), for the weekly report ─────────
  // What the person actually saw: the kind of search, how many pieces, and
  // whether it counted.  No search details or personal data.
  if (req.body.searchDone) {
    const d = req.body.searchDone || {};
    const kind = String(d.kind || 'other').replace(/[^a-z]/gi, '').slice(0, 12) || 'other';
    const shown = Math.max(0, Math.min(50, parseInt(d.shown, 10) || 0));
    // done_owner (21 Dec 2026): the owner's own searches, as the app says.
    // Only for the report's "of which yours"; a false claim only hides a count.
    await addStats({ ['done_' + kind]: 1, ['shown_' + kind]: shown, done_nothing: shown === 0 ? 1 : 0, done_owner: d.owner === true ? 1 : 0 });
    return res.status(200).json({ ok: true });
  }

  // ── The app showed nothing after all (8 Dec 2026): give the search back.
  if (req.body.searchEmpty) {
    const back = await refundSearch(req, String((req.body.searchEmpty || {}).ticket || '').slice(0, 40));
    return res.status(200).json({ ok: true, refunded: back });
  }

  // ── "See an example" on the opening screen (13 Dec 2026) ────────────────
  // 'get' is for anyone; 'set' and 'clear' only for the owner pass.
  if (req.body.example === 'get') {
    const g = await gate(req, 'check');
    if (!g.ok) return res.status(g.status || 429).json({ error: g.error });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ example: await readExample() });
  }
  if (req.body.example === 'set' || req.body.example === 'clear') {
    if (!(await isOwnerRequest(req))) return res.status(403).json({ error: 'Only the owner account can change the example.' });
    if (req.body.example === 'clear') { await clearExample(); console.log('[EXAMPLE] removed'); return res.status(200).json({ ok: true }); }
    const ex = cleanExample(req.body.data);
    if (!ex) return res.status(400).json({ error: 'The example needs at least 2 pieces with shop links.' });
    await saveExample(ex);
    console.log('[EXAMPLE] saved, ' + ex.items.length + ' pieces');
    return res.status(200).json({ ok: true, count: ex.items.length });
  }

  // ── Visitor steps (13 Dec 2026) ─────────────────────────────────────────
  // One anonymous count: "someone reached this step today".  No AI call,
  // nothing about the person.  The steps 'subscribed' comes from Paddle.
  if (typeof req.body.step === 'string') {
    const name = req.body.step;
    if (name === 'subscribed' || !VISIT_STEPS.some(([k]) => k === name)) return res.status(400).json({ error: 'Unknown step' });
    if (!(await stepAllowed(req))) return res.status(200).json({ ok: false });
    const counts = { ['step_' + name]: 1 };
    if (name === 'visit') {
      const src = String(req.body.src || '');
      counts['src_' + (VISIT_SOURCES.includes(src) ? src : 'other')] = 1;
    }
    await addStats(counts);
    return res.status(200).json({ ok: true });
  }

  // ── Fit Check: read the piece's page (11 Dec 2026) ──────────────────────
  // One link the person pasted.  No AI call; counted like a link check.
  if (req.body.productDetails === true) {
    const g = await gate(req, 'check');
    if (!g.ok) return res.status(g.status).json({ error: g.error, reason: g.reason });
    const url = cleanProductUrl(String(req.body.url || '').trim().slice(0, 2000));
    const x = await readProductPage(url);
    console.log('[FITLINK]', x.ok ? 'read' : x.why, (x.details || '').length, 'chars', x.image ? 'photo' : 'no photo');
    return res.status(200).json(Object.assign({ ok: x.ok, why: x.why, cleanUrl: url },
      x.ok ? { title: x.title || '', details: x.details || '', image: x.image || '', images: x.images || [],
               price: x.price ? String(x.price).slice(0, 20) : '', currency: String(x.currency || '').slice(0, 5) } : {}));
  }

  // ── URL validation mode ──────────────────────────────────────────────────
  // The frontend sends a list of URLs and we check which ones are alive.
  if (validateUrls) {
    const g = await gate(req, 'check');
    if (!g.ok) return res.status(g.status).json({ error: g.error, reason: g.reason });
    const submitted = Array.isArray(req.body.urls) ? req.body.urls : [];
    const names = Array.isArray(req.body.names) ? req.body.names : null;
    // Cap the batch so this can't be turned into a bulk scanning tool.
    const urls = submitted.slice(0, MAX_URLS_PER_CHECK);
    const colours = Array.isArray(req.body.colours) ? req.body.colours.map(c => String(c || '').slice(0, 40)) : [];
    // Check (and offer back) the link without junk; replies still use the
    // address the app sent, so it can match them up.
    const cleaned = urls.map(u => cleanProductUrl(String(u || '')));
    // With product names (the current frontend), read each page and check
    // it's really that product. Without them (an older cached frontend),
    // fall back to the original "does it load?" check.
    // A link the person pasted after a "yes" Fit Check, to watch its price
    // (9 Dec 2026).  One link; no name to match (the photo's description is
    // too loose to compare with a shop's title), so the app shows the page's
    // own title and asks them to confirm it's the piece.
    const watchCheck = req.body.watchCheck === true && urls.length === 1;
    const results = await Promise.all(urls.map((u, i) =>
      watchCheck ? checkProductPage(cleaned[i], '', colours[i])
      : names && typeof names[i] === 'string' && names[i] ? checkProductPage(cleaned[i], names[i], colours[i]) : checkUrl(u)));
    results.forEach((x, i) => { x.sentUrl = urls[i]; if (cleaned[i] !== urls[i]) x.cleanUrl = cleaned[i]; });
    // Second opinion on the ones the shop wouldn't show us (see VERIFY_ON).
    let secondLine = '';
    const so = { asked: 0, confirmed: 0, removed: 0, unopened: 0, cost: 0 };
    if (VERIFY_ON && names && !watchCheck && process.env.ANTHROPIC_API_KEY) {
      const toAsk = results.map((x, i) => ({ x, i })).filter(o => o.x.blocked).slice(0, MAX_VERIFY_PER_CHECK);
      if (toAsk.length) {
        const opinions = await Promise.all(toAsk.map(o => secondOpinion(o.x.url, names[o.i], req.body.gender, colours[o.i])));
        let confirmed = 0, removed = 0, unopened = 0, cost = 0;
        const notes = [];
        opinions.forEach((op, k) => {
          const x = results[toAsk[k].i];
          cost += op.cost || 0;
          if (!op.verdict) { unopened++; if (op.note) notes.push(op.note); return; }
          x.blocked = false;
          x.alive = op.verdict.alive;
          x.reason = op.verdict.reason;
          if (op.verdict.alive) {
            x.stock = op.verdict.stock; confirmed++;
            const img = cleanImageUrl(op.verdict.image, x.url);
            if (img) {
              x.image = img;
              const want = colours[toAsk[k].i];
              const shown = String(op.verdict.imageColour || '').toLowerCase();
              x.photoColourUnsure = !!(want && shown && shown !== 'unknown' && !sameColour(want, shown));
            }
          } else removed++;
        });
        Object.assign(so, { asked: toAsk.length, confirmed, removed, unopened, cost });
        secondLine = ' secondOpinion: asked=' + toAsk.length + ' confirmed=' + confirmed + ' removed=' + removed +
          ' couldNotOpen=' + unopened + (notes.length ? ' (' + [...new Set(notes)].join(', ') + ')' : '') +
          ' model=' + VERIFY_MODEL + ' est=$' + cost.toFixed(4);
      }
    }
    // One line per check, every time — so a quiet log means "all fine", not
    // "nobody looked". "blockedKept" counts pages the retailer wouldn't show
    // us, which were kept unchecked; if that number is high for a retailer,
    // the title and stock checks can't help there.
    const rejected = results.filter(x => !x.alive);
    const blocked = results.filter(x => x.blocked);
    // Products shown with "we couldn't confirm stock": the shop blocked the
    // check, or its page doesn't say. If this is most products, the note will
    // be everywhere and lose its point — worth watching.
    const stockOf = (x) => (x.stock === 'in' ? 'in' : 'unknown');
    const unconfirmed = results.filter(x => x.alive && names && stockOf(x) === 'unknown');
    const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return '?'; } };
    console.log('[LINKS] checked=' + results.length + ' ok=' + (results.length - rejected.length - blocked.length) +
      ' rejected=' + rejected.length + ' blockedKept=' + blocked.length +
      ' stockUnconfirmed=' + unconfirmed.length +
      (blocked.length ? ' blockedBy=' + [...new Set(blocked.map(x => hostOf(x.url)))].join(',') : '') +
      (names ? '' : ' (no names sent — old check)') + secondLine +
      (rejected.length ? ' | ' + rejected.map(x => x.url + ' (' + (x.reason || 'dead') + ')').join(' | ').slice(0, 1500) : '') +
      // Added 28 Nov 2026: the links kept unchecked, and why, so one that
      // turns out to be dead (Farfetch, in a Look test) can be traced.
      (blocked.length ? ' || kept unchecked: ' + blocked.map(x => x.url + ' (' + (x.reason || 'blocked') + ')').join(' | ').slice(0, 1500) : ''));
    // "stock" is only sent when product names were (the current frontend):
    // 'in' = the page says it can be bought; 'unknown' = couldn't tell.
    // photos found, for the log
    const withImage = results.filter(x => x.alive && x.image);
    if (names) console.log('[IMAGES] found=' + withImage.length + ' of ' + results.filter(x => x.alive).length + ' kept' +
      (withImage.length ? ' | ' + withImage.map(x => x.image.slice(0, 160)).join(' | ') : ''));
    // Running totals for the weekly report (api/weekly-report.js).
    if (names) {
      const shops = {};
      rejected.forEach(x => { const k = shopOf(x.url) + '|removed'; shops[k] = (shops[k] || 0) + 1; });
      blocked.forEach(x => { const k = shopOf(x.url) + '|unchecked'; shops[k] = (shops[k] || 0) + 1; });
      await addStats({
        links_checked: results.length, links_removed: rejected.length, links_unchecked: blocked.length,
        links_kept: results.filter(x => x.alive).length, photos_found: withImage.length,
        so_asked: so.asked, so_confirmed: so.confirmed, so_removed: so.removed, so_unopened: so.unopened,
        cost_secondopinion: so.cost ? so.cost + 1e-9 : 0
      }, shops);
    }
    if (watchCheck) {
      const x = results[0];
      return res.status(200).json({ results: [Object.assign(
        { url: x.sentUrl || x.url, alive: x.alive, checked: !x.blocked, why: watchWhy(x) },
        x.cleanUrl ? { cleanUrl: x.cleanUrl } : {},
        x.title ? { title: String(x.title).slice(0, 200) } : {},
        x.price ? { price: String(x.price).slice(0, 20), currency: String(x.currency || '').slice(0, 5) } : {},
        x.image ? { image: x.image } : {},
        x.alive ? { stock: stockOf(x) } : {})] });
    }
    return res.status(200).json({ results: results.map(x => names
      ? Object.assign({ url: x.sentUrl || x.url, alive: x.alive, stock: stockOf(x), checked: !x.blocked },
                      x.image ? { image: x.image } : {},
                      x.photoColourUnsure ? { photoColourUnsure: true } : {},
                      x.cleanUrl ? { cleanUrl: x.cleanUrl } : {})
      : { url: x.url, alive: x.alive }) });
  }

  // ── Normal search / fit check / quiz mode ────────────────────────────────
  if (!prompt) {
    return res.status(400).json({ error: 'Missing prompt' });
  }

  // Work out what kind of request this is. The frontend now sends an explicit
  // "mode", but we still fall back to reading the prompt so that any older
  // cached copy of the frontend keeps working.
  const looksLikeSearch = typeof prompt === 'string' && prompt.includes('Fashion search engine');
  // The search prompts written in index.html end with "Use at most 3 web
  // searches total." — three searches to find nine products is why the AI
  // kept guessing links (27 Nov 2026: 9 of 9 invented). The search budget is
  // now set here instead (MAX_WEB_SEARCHES, enforced by the API's max_uses),
  // so that line is taken out of whatever the browser sends, old or new.
  const cleanPrompt = typeof prompt === 'string'
    ? prompt.replace(/\s*Use at most \d+ web searches? total\.?/gi, '')
    : prompt;
  const resolvedMode = mode || (looksLikeSearch ? 'search' : 'quiz');
  const isRefill = req.body.round === 'refill';
  const isWide = !isRefill && req.body.breadth === 'wide';
  const searchBudget = isRefill ? REFILL_WEB_SEARCHES : isWide ? WIDE_WEB_SEARCHES : MAX_WEB_SEARCHES;
  const isOutfitSearch = resolvedMode === 'search';
  const isFitCheck = resolvedMode === 'fitcheck';
  const isGuide = resolvedMode === 'guide';

  // A Fit Check from a link with no photo (11 Dec 2026): the photo comes from
  // the shop's page.  Fetched before the check is counted, so a photo we
  // can't load doesn't use one up.
  let fitPhoto = null;
  const photoUrls = (Array.isArray(req.body.imageUrls) ? req.body.imageUrls : [req.body.imageUrl])
    .filter(u => typeof u === 'string' && u).slice(0, 3);
  if (isFitCheck && !imageBase64 && photoUrls.length) {
    const g = await gate(req, 'check');
    if (!g.ok) return res.status(g.status).json({ error: g.error, reason: g.reason });
    for (const u of photoUrls) {
      fitPhoto = await fetchProductImage(sizedImageUrl(u.slice(0, 1000)));
      if (fitPhoto) break;
    }
    if (!fitPhoto) return res.status(422).json({ error: "We couldn't load the photo from that page.  Please upload a screenshot of the piece instead.  This check hasn't been counted.", reason: 'noimage' });
  }

  // Limits and counting, on the server (8 Dec 2026) — see api/usage.js.
  const usage = await gate(req, isOutfitSearch ? 'search' : isFitCheck ? 'fitcheck' : isGuide ? 'guide' : 'light',
    isOutfitSearch ? String(req.body.ticket || '').slice(0, 40) : '');
  if (!usage.ok) return res.status(usage.status).json({ error: usage.error, reason: usage.reason, allowance: usage.allowance });

  let messageContent;
  if (imageBase64 && image2Base64) {
    // Camera capture: two images (front + side)
    messageContent = [
      { type: 'image', source: { type: 'base64', media_type: imageMediaType || 'image/jpeg', data: imageBase64 } },
      { type: 'image', source: { type: 'base64', media_type: image2MediaType || 'image/jpeg', data: image2Base64 } },
      { type: 'text', text: cleanPrompt }
    ];
  } else if (imageBase64) {
    messageContent = [
      { type: 'image', source: { type: 'base64', media_type: imageMediaType || 'image/jpeg', data: imageBase64 } },
      { type: 'text', text: cleanPrompt }
    ];
  } else if (fitPhoto) {
    messageContent = [
      { type: 'image', source: { type: 'base64', media_type: fitPhoto.mediaType, data: fitPhoto.data } },
      { type: 'text', text: cleanPrompt }
    ];
  } else {
    messageContent = cleanPrompt;
  }

  const requestBody = {
    model: MODEL,
    messages: [{ role: 'user', content: messageContent }]
  };
  if (isFiveGeneration(MODEL)) {
    const think = thinkingFor(MODEL);
    if (think) requestBody.thinking = think;
    if (isOutfitSearch) requestBody.output_config = { effort: EFFORT };
  }

  if (isOutfitSearch) {
    // 8000 rather than 4000: the thinking between searches counts toward
    // this limit too, and a reply cut short is a wasted (paid) search.
    requestBody.max_tokens = 8000;
    // The basic search tool, called directly — not the newer "dynamic
    // filtering" versions, which run searches from inside code and would
    // hide the result list that groundResults() checks links against.
    requestBody.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: searchBudget }];
    // One shop with a known website: only search that website. (allowed_domains
    // includes its subdomains, e.g. shop.lululemon.com for lululemon.com.)
    if (shop && shop.domain) requestBody.tools[0].allowed_domains = [shop.domain];
    requestBody.system = `You are a fashion search assistant. You MUST follow these rules strictly:

SEARCHING — how to find real product pages:
- You have up to ${searchBudget} web searches. Plan them before you start. A broad query ("best linen shorts for women") returns articles and category pages, which are useless here. A query naming one retailer and one kind of item ("Nordstrom women's linen drawstring shorts", "COS wide-leg linen trousers women") returns that shop's actual product pages.
${shop ? `- ONE SHOP ONLY: the user has asked for products from ${shop.name}${shop.domain ? ' (' + shop.domain + ')' : ''} and nowhere else. This overrides every other instruction about which retailers to use, including any list of favourite or preferred retailers and the VARIETY rule. Make every search about ${shop.name} and the kind of item you're looking for ("${shop.name} women's black leather pencil skirt").
- Every item must be sold by ${shop.name} on its own website. Never add items from any other shop, even if ${shop.name} has fewer suitable pieces than asked for: return fewer items instead.` : '- So make each search about one retailer, and use different retailers for different searches. That is also how you meet the VARIETY rule below.'}
- Only choose products whose product-page link appears in your results. If a search brings back only articles or category pages, run a more specific search; do not work out what the product link "would be".
- If you run out of searches before you have the number of items asked for, return fewer items. A shorter list of real products is always better: any made-up link is thrown away anyway.
- STOCK (added 28 Nov 2026): read each product's search result before choosing it.  If it says "sold out", "out of stock", "no longer available", "this item is unavailable" or similar, or shows no price, leave that product out.  Prefer results that show a current price and sizes to choose from.  Pre-owned and vintage one-offs sell fast, so only use one if nothing new matches.
- COLOUR (added 30 Nov 2026): every item must include "colour": the exact colour you are recommending, as the shop names it (for example "Black", "Ivory", "Light Cream").  Choose a colour that suits the person's palette, and where the shop has a separate link or option for each colour, use the link for that colour.  If the search result shows that colour as sold out or unavailable, choose another suitable colour or leave the item out.
- REGION (added 30 Nov 2026): use each shop's site for the country the person ships to, or its main international site.  Don't use a link to another country's version of the shop (for example "/ca/", "/au/", "/ae/" or "en-bh" in the address) unless that is where they ship.
- SHIPPING (added 2 Dec 2026): only recommend pieces the shop will deliver to the "Ships to" location in the request.  If a result says the item can't be shipped there, or the shop only delivers within another country, leave it out.  When unsure about a smaller shop, prefer one you know delivers there.  For Amazon, only use that country's own Amazon site (amazon.sg for Singapore, amazon.co.uk for the UK, amazon.com for the US, and so on): listings on another country's Amazon often can't be sent abroad.
- MARKETPLACES (added 2 Dec 2026): don't use Amazon, eBay, Walmart, Etsy, Poshmark, Depop, Temu, SHEIN or AliExpress unless the request names one of them (in what the user typed, or as a favourite or only retailer), or you genuinely can't find enough suitable pieces at fashion retailers — then a marketplace may fill the remaining places.
- DEPARTMENT (added 28 Nov 2026): every item must come from the department for the gender given in the request (women's or men's).  Check the result's text, breadcrumb and link (for example "/men/", "mens", "Men's", "/women/") and leave out anything from the other department.  Unisex items are fine, and if the gender is non-binary any department is fine.  Never include a men's item in a women's search, or a women's item in a men's search — except maternity pieces, when the request says the client is pregnant and allows them.

LINKS — this is critical:
- Every "url" field must be a direct, specific product page URL (e.g. https://www.net-a-porter.com/en-gb/shop/product/123456). Never use search pages, category pages, or homepage URLs.
- Before including a URL, verify it leads directly to that exact product by checking the page in your web search results.
${shop ? '' : '- Strongly prefer large, stable retailers with reliable URLs: Net-a-Porter,'} Mytheresa, Farfetch, Nordstrom, SSENSE, ASOS, Selfridges, Saks Fifth Avenue, Neiman Marcus, Shopbop, Revolve, COS, Arket, Zara, Uniqlo, ${shop ? '' : `Mr Porter, End Clothing, J.Crew. These retailers keep product pages live longer.
- Do not include URLs from small boutiques, pop-up shops, or retailers with complex/dynamic URL structures.
- VARIETY: use at least 4 different retailers, and never more than 2 items from the same retailer. This still applies when the user is petite, tall or pregnant — several of the stores above have petite, tall or maternity ranges, so spread across them rather than filling the list from one.`}
- Never recommend a retailer that has closed down. Do not use Matches / MatchesFashion — that business went into administration and its website closed.
- If you are not confident a product URL is live and correct, do not include that product — find another one instead.
- Every "url" is automatically compared against the pages your web searches actually returned. Any url that did not appear in your search results is discarded before the user sees it, so never construct, guess, shorten or edit a url — copy it exactly from a search result.
- Search in a way that returns individual product pages, not listings: include the brand, the product's name and the retailer in your query (e.g. "Isabel Marant Freya silk minidress Mytheresa").
- The "name" must be the product's real name as the retailer shows it on that page, because the page title is checked against it.
- The "retailer" is the shop whose website the link is on — never the brand, and never the seller inside a marketplace.  An amazon.com link is "Amazon", even when the piece is a Shopbop, BOP or any other brand's item.

IMAGES:
- The "imageUrl" must be a direct CDN image URL ending in .jpg, .jpeg, .png, or .webp. No redirect URLs, no tracking URLs.

Respond with a raw JSON array only. No markdown, no preamble, no explanation.`;
  } else if (isGuide) {
    // The shopping guide is the longest reply this endpoint produces: nine
    // fields, around thirty separate items. It borrowed the fit check's 1500
    // tokens at first, which usually fit but left no headroom — and because
    // a truncated reply is turned into a hard error below, running over means
    // the whole guide fails rather than arriving slightly short. 2000 gives
    // comfortable room. Still no web search, so it stays cheap.
    requestBody.max_tokens = 2000;
    requestBody.system = 'You are a warm, experienced personal stylist writing a concise reference guide for one client to use while shopping in a physical shop. It is read one-handed on a phone, so respect the word caps in the prompt — but never pad to reach one, and never drop the reason a garment works in order to meet one. Be specific and committal rather than hedging. You must respond with valid JSON only — no preamble, no explanation, no markdown, no code fences. Your entire response must be a single JSON object starting with { and ending with }. Never criticise the client or imply a flaw in their body; describe only what garments do for their proportions.';
  } else if (isFitCheck) {
    // A fit check writes several paragraphs of assessment, so 500 tokens
    // (the quiz limit) would cut the reply off mid-sentence and produce
    // broken JSON. No web search — the verdict comes from the photo alone,
    // which is what makes this feature cheap.
    requestBody.max_tokens = 1500;
    requestBody.system = 'You are a warm but genuinely honest personal stylist. You must respond with valid JSON only — no preamble, no explanation, no markdown, no code fences. Your entire response must be a single JSON object starting with { and ending with }. Never criticise the person; assess only the garment and how it works for them.';
  } else {
    requestBody.max_tokens = 500;
    requestBody.system = 'You are a helpful assistant. You must respond with valid JSON only — no preamble, no explanation, no markdown, no code fences. Your entire response must be a single JSON object starting with { and ending with }.';
  }

  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': process.env.ANTHROPIC_API_KEY,
    'anthropic-version': '2023-06-01'
  };
  // Web search left beta long ago; its old beta header is no longer sent.

  try {
    // With several searches the API may hand back a half-finished turn
    // ("pause_turn"). The way to continue is to send it straight back; up to
    // two times. Everything every round returned is kept, because the link
    // check needs all the search results, not just the last round's.
    let data;
    const allContent = [];
    let callCost = 0, webSearchCount = 0;
    for (let round = 0; round < 3; round++) {
      let response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody)
      });

      data = await response.json();

      // A model that refuses the thinking setting: try once more without it
      // rather than failing the person's search.
      if (!response.ok && requestBody.thinking && isThinkingRefusal(response.status, data.error && data.error.message)) {
        console.log('[MODEL] ' + MODEL + ' refused the thinking setting; retrying without it');
        delete requestBody.thinking;
        response = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(requestBody) });
        data = await response.json();
      }

      if (!response.ok) {
        const errMsg = data.error?.message || JSON.stringify(data);
        console.error('Anthropic API error:', response.status, errMsg);
        return res.status(response.status).json({ error: errMsg });
      }

      // Log before anything else can return early — a reply that got truncated
      // still cost money, and those are exactly the calls worth seeing.
      logCost(isRefill ? 'refill' : isWide ? resolvedMode + '-wide' : resolvedMode, data.usage);
      callCost += costOf(MODEL, data.usage);
      webSearchCount += (data.usage && data.usage.server_tool_use && data.usage.server_tool_use.web_search_requests) || 0;
      allContent.push(...(data.content || []));

      if (data.stop_reason !== 'pause_turn') break;
      requestBody.messages = [...requestBody.messages, { role: 'assistant', content: data.content }];
    }

    // Only the final round's text: that's where the answer is. Earlier text
    // is the model talking to itself between searches.
    const result = (data.content || [])
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('');

    // If the model ran out of room mid-reply the JSON will be unparseable at
    // the other end. Say so clearly rather than letting it look like a crash.
    if (data.stop_reason === 'max_tokens') {
      console.error('Reply truncated by max_tokens, mode:', resolvedMode);
      return res.status(500).json({ error: 'The reply was cut short — please try again.' });
    }

    // Product searches: keep only products whose link a search actually
    // returned. See groundResults() above.
    const costLabel = isRefill ? 'refill' : isWide ? resolvedMode + '_wide' : resolvedMode;
    if (!isOutfitSearch) await addStats({ ['calls_' + costLabel]: 1, ['cost_' + costLabel]: callCost + 1e-9 });
    if (isOutfitSearch) {
      const g = groundResults(result, allContent);
      await addStats({
        ['calls_' + costLabel]: 1, ['cost_' + costLabel]: callCost + 1e-9, websearches: webSearchCount,
        grounded_kept: g.kept || 0, grounded_invented: g.dropped.length,
        empty_replies: (g.kept === null || g.kept === 0) ? 1 : 0
      });
      if (g.kept !== null) {
        console.log('[GROUND] kept=' + g.kept + ' dropped=' + g.dropped.length +
          (g.dropped.length ? ' invented=' + g.dropped.slice(0, 5).join(' ') : '') +
          (g.relabelled && g.relabelled.length ? ' relabelled=' + g.relabelled.join(', ') : ''));
      }
      // Added 28 Nov 2026: when a search comes back with nothing at all (or
      // with something that isn't a product list), log what the AI said
      // instead, so an empty paid search can be explained from the logs.
      if (g.kept === null || (g.kept === 0 && g.dropped.length === 0)) {
        const said = String(result).replace(/\[[\s\S]*\]/, '').replace(/\s+/g, ' ').trim().slice(0, 300);
        console.log('[EMPTY] ' + (g.kept === null ? 'reply was not a product list' : 'no products returned') +
          ' | ' + (said || '(no explanation given)'));
      }
      if (shop && shop.domain && g.kept !== null) {
        const items = JSON.parse(g.text);
        const fromShop = items.filter(i => i && onShop(i.url, shop.domain));
        console.log('[SHOP] ' + shop.domain + ' kept=' + fromShop.length + ' otherShops=' + (items.length - fromShop.length));
        const ticket = await afterSearch(usage.ctx, fromShop.length > 0);
        return res.status(200).json({ result: JSON.stringify(fromShop), ticket });
      }
      const ticket = await afterSearch(usage.ctx, (g.kept || 0) > 0);
      return res.status(200).json({ result: g.text, ticket });
    }

    return res.status(200).json({ result });

  } catch (err) {
    console.error('Handler error:', err);
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
}
