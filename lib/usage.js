/* ── lib/usage.js ─────────────────────────────────────────────────────────
   Counting and limits for the paid AI calls, done on the server where nobody
   can change them (added 8 Dec 2026).

   Before this, the number of searches someone had used lived in their own
   account data, which the browser can write — so anyone with the browser's
   developer tools open could reset it — and nothing stopped a program from
   calling /api/search directly, as often as it liked.  Each search costs
   about 21–27¢, so either could have run up a large bill.

   This is a helper used by api/search.js, not a web address of its own.  It
   lives in lib/, not api/, because every file in api/ counts towards the
   Hobby plan's limit of 12 functions (moved 8 Dec 2026).

   WHAT IT DOES
   1. Works out who is asking: a signed-in person (from their sign-in token)
      or a guest (from their internet address, stored only as a scrambled
      code, and kept for two days).
   2. Speed limits for every AI call — no more than BURST_PER_MINUTE a minute
      each, and a daily ceiling for the small calls (quizzes, photo checks).
   3. Search allowances, the same as the app shows:
        guests ............. GUEST_SEARCHES_PER_DAY per internet address a day
                             (generous, because a family or office, or a phone
                             network, can share one address)
        free accounts ...... FREE_SEARCHES in all
        Standard / Premium . 20 / 50 per billing month (or gift month)
        owner pass ......... no limit (speed limits still apply)
      A search is counted once, on the server, as soon as it brings back at
      least one product.  The extra rounds that fill a page carry a "ticket"
      from that search, so they don't count again — and can't be used to get
      free searches, since each ticket allows only TICKET_REFILLS of them.
      If the app ends up showing nothing (every link failed its checks), it
      says so and the search is given back — at most REFUNDS_PER_DAY times a
      day per person, so that can't be abused either.
   4. Fit checks: FREE_FIT_CHECKS in all for free accounts (and per day for
      a guest's internet address); unlimited with a plan.
   5. The shopping guide: plans and the owner pass only.

   The count of what's been used is the higher of our own count and the one
   the app keeps, so nobody's allowance resets when this goes live, and
   lowering the app's copy changes nothing.

   If the database isn't connected or doesn't answer, everything is allowed
   (as before) rather than blocking real customers.
   ──────────────────────────────────────────────────────────────────────── */

import { createHash, randomBytes } from 'node:crypto';
import { createClerkClient } from '@clerk/backend';
import { redis, pipeline, getJson, setJson, storeReady, signedInUserId } from './store.js';

export const LIMITS = {
  FREE_SEARCHES: 1,
  FREE_FIT_CHECKS: 3,
  GUEST_SEARCHES_PER_DAY: 3,
  GUEST_FIT_CHECKS_PER_DAY: 6,
  PLAN_SEARCHES: { standard: 20, premium: 50 },
  BURST_PER_MINUTE: 10,          // AI calls of any kind, per person
  BURST_PER_MINUTE_IP: 30,       // and per internet address, signed in or not
  CHECKS_PER_MINUTE: 20,         // link checks (cheap, but they fetch pages)
  LIGHT_PER_DAY: { guest: 25, free: 60, paid: 300 },   // quizzes, photo looks, fit checks with a plan
  TICKET_REFILLS: 3,
  TICKET_SECONDS: 20 * 60,
  REFUNDS_PER_DAY: 3
};

const ACCOUNT_CACHE_SECONDS = 60;
const today = (now = new Date()) => now.toISOString().slice(0, 10);
const minute = (now = new Date()) => now.toISOString().slice(0, 16);

/* ── Plans, gifts and billing months (mirrors index.html) ───────────────── */
export function isSubscriber(pub) {
  pub = pub || {};
  return pub.subscriber === true || pub.subscriptionStatus === 'active' || pub.subscriptionStatus === 'trialing';
}
export function addMonthsIso(iso, months) {
  const d = new Date(iso);
  const day = d.getUTCDate();
  const out = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1,
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out.toISOString();
}
function activeGift(pub, kind, now) {
  const gifts = Array.isArray((pub || {}).gifts) ? pub.gifts : [];
  return gifts.filter(g => (!kind || g.kind === kind) && Date.parse(g.start) <= now && now < Date.parse(g.end))
    .sort((a, b) => Date.parse(b.end) - Date.parse(a.end))[0] || null;
}
function paidTier(pub, now) {
  if (!isSubscriber(pub)) return null;
  if (pub.pendingTier === 'standard' && pub.premiumUntil && Number.isFinite(Date.parse(pub.premiumUntil))) {
    return now < Date.parse(pub.premiumUntil) ? 'premium' : 'standard';
  }
  return LIMITS.PLAN_SEARCHES[pub.tier] ? pub.tier : 'standard';
}
export function planTier(pub, now = Date.now()) {
  const base = paidTier(pub, now);
  const g = activeGift(pub, null, now);
  if (!base) return g && g.kind === 'access' ? (LIMITS.PLAN_SEARCHES[g.tier] ? g.tier : 'standard') : null;
  if (g && LIMITS.PLAN_SEARCHES[g.tier] && LIMITS.PLAN_SEARCHES[g.tier] > LIMITS.PLAN_SEARCHES[base]) return g.tier;
  return base;
}
export function periodKey(pub, now = Date.now()) {
  if (!isSubscriber(pub)) {
    const g = activeGift(pub, 'access', now);
    if (g) {
      let k = 0;
      while (k < 60 && Date.parse(addMonthsIso(g.start, k + 1)) <= now) k++;
      return 'gift:' + g.id + ':' + k;
    }
  }
  if (pub && pub.periodStart) return String(pub.periodStart);
  const d = new Date(now);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

/* What this person may use.  acct = { pub, unsafe } from Clerk. */
export function allowanceFor(acct, now = Date.now()) {
  const pub = (acct && acct.pub) || {};
  const unsafe = (acct && acct.unsafe) || {};
  // The owner pass always means unlimited, even with a (test) plan on the same
  // account — changed 9 Dec 2026; before, the plan's limit won.
  if (pub.staff === true) return { kind: 'staff', paid: true };
  const tier = planTier(pub, now);
  if (tier) {
    const key = periodKey(pub, now);
    const appCount = unsafe.periodSearches && unsafe.periodSearches.period === key ? (unsafe.periodSearches.count || 0) : 0;
    return { kind: 'plan', paid: true, tier, limit: LIMITS.PLAN_SEARCHES[tier], field: 'p:' + key, appCount };
  }
  return { kind: 'free', paid: false, limit: LIMITS.FREE_SEARCHES, field: 'free_searches', appCount: unsafe.searchCount || 0,
           fitLimit: LIMITS.FREE_FIT_CHECKS, fitAppCount: unsafe.fitCheckCount || 0 };
}

/* ── Who is asking ───────────────────────────────────────────────────────── */
export function guestCode(ip) {
  return createHash('sha256').update('pf-guest:' + (process.env.CRON_SECRET || 'pret-a-fit') + ':' + ip).digest('hex').slice(0, 24);
}
export function clientIp(headers) {
  const h = headers || {};
  const get = k => (typeof h.get === 'function' ? h.get(k) : h[k]) || '';
  return String(get('x-forwarded-for')).split(',')[0].trim() || String(get('x-real-ip')).trim() || 'unknown';
}

let clerk;
async function loadAccount(uid, fresh) {
  const key = 'acct:' + uid;
  if (!fresh) {
    const cached = await getJson(key, null);
    if (cached) return cached;
  }
  try {
    clerk = clerk || createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
    const u = await clerk.users.getUser(uid);
    const acct = { pub: u.publicMetadata || {}, unsafe: {
      searchCount: (u.unsafeMetadata || {}).searchCount || 0,
      fitCheckCount: (u.unsafeMetadata || {}).fitCheckCount || 0,
      periodSearches: (u.unsafeMetadata || {}).periodSearches || null } };
    await redis('SET', key, JSON.stringify(acct), 'EX', ACCOUNT_CACHE_SECONDS);
    return acct;
  } catch (e) {
    console.warn('[USAGE] could not read account ' + uid + ': ' + (e.message || e));
    return null;
  }
}

export async function identify(req) {
  const ip = clientIp(req.headers);
  const uid = await signedInUserId((req.headers || {}).authorization);
  return uid ? { kind: 'user', uid, key: 'u:' + uid, ipKey: 'ip:' + guestCode(ip) }
             : { kind: 'guest', key: 'g:' + guestCode(ip), ipKey: 'ip:' + guestCode(ip) };
}

/* ── Speed limits ────────────────────────────────────────────────────────── */
async function bump(key, seconds) {
  const r = await pipeline([['INCR', key], ['EXPIRE', key, seconds]]);
  return r && r[0] != null ? Number(r[0]) : 0;
}
const SLOW_DOWN = { status: 429, error: "You're going a little fast — please wait a minute and try again.", reason: 'rate' };

/* Is this request from the owner (an account with the owner pass)?  Read
   fresh from Clerk, not the cache, as it guards a site-wide change. */
export async function isOwnerRequest(req) {
  if (!storeReady()) return false;
  const uid = await signedInUserId((req.headers || {}).authorization);
  if (!uid) return false;
  const acct = await loadAccount(uid, true);
  return !!(acct && acct.pub && acct.pub.staff === true);
}

/* Visitor step counts (13 Dec 2026): at most 30 a minute from one internet
   address, so nobody can inflate the totals.  A person sends about ten in a
   whole visit.  Separate from the link-check limit. */
export async function stepAllowed(req) {
  if (!storeReady()) return false;
  const ip = clientIp(req.headers || {});
  const n = await bump('rl:step:' + guestCode(ip) + ':' + minute(new Date()), 120);
  return n <= 30;
}

/* ── The gate ────────────────────────────────────────────────────────────
   kind: 'search' (a product search; ticket = from the first round, or none),
         'fitcheck', 'guide', 'light' (anything else that calls the AI),
         'check' (a link check).
   Returns { ok: true, ctx } or { ok: false, status, error, reason }.        */
export async function gate(req, kind, ticketId) {
  if (!storeReady()) return { ok: true, ctx: { open: true } };
  const who = await identify(req);
  const now = new Date();

  if (kind === 'check') {
    const n = await bump('rl:chk:' + who.key + ':' + minute(now), 120);
    return n > LIMITS.CHECKS_PER_MINUTE ? Object.assign({ ok: false }, SLOW_DOWN) : { ok: true, ctx: { who } };
  }

  const [a, b] = await Promise.all([bump('rl:' + who.key + ':' + minute(now), 120), bump('rl:' + who.ipKey + ':' + minute(now), 120)]);
  if (a > LIMITS.BURST_PER_MINUTE || b > LIMITS.BURST_PER_MINUTE_IP) {
    console.log('[USAGE] slow down ' + who.key + ' (' + a + '/min, address ' + b + '/min)');
    return Object.assign({ ok: false }, SLOW_DOWN);
  }

  const acct = who.kind === 'user' ? await loadAccount(who.uid) : null;
  let allow = who.kind === 'user' ? (acct ? allowanceFor(acct) : { kind: 'unknown', paid: false }) : { kind: 'guest', paid: false };
  if (allow.kind === 'unknown') return { ok: true, ctx: { who, open: true } };   // Clerk didn't answer: don't block

  const ctx = { who, allow, day: today(now) };

  if (kind === 'search') {
    if (ticketId) {
      const t = await getJson('tk:' + ticketId, null);
      if (t && t.owner === who.key && t.refills < LIMITS.TICKET_REFILLS) {
        t.refills++;
        await redis('SET', 'tk:' + ticketId, JSON.stringify(t), 'EX', LIMITS.TICKET_SECONDS);
        return { ok: true, ctx: Object.assign(ctx, { ticketId, ticket: t }) };
      }
      // A missing, used-up or someone else's ticket: treated as a new search.
    }
    if (allow.kind === 'staff') return { ok: true, ctx };
    let left = await searchesLeft(who, allow, ctx.day);
    if (left <= 0 && who.kind === 'user') {
      // Just subscribed or claimed a gift?  Check the account afresh before saying no.
      const freshAcct = await loadAccount(who.uid, true);
      if (freshAcct) { allow = ctx.allow = allowanceFor(freshAcct); if (allow.kind === 'staff') return { ok: true, ctx }; left = await searchesLeft(who, allow, ctx.day); }
    }
    if (left <= 0) {
      console.log('[USAGE] search refused for ' + who.key + ' (' + allow.kind + (allow.tier ? ' ' + allow.tier : '') + ')');
      return { ok: false, status: 402, reason: 'limit', allowance: allow.kind,
               error: allow.kind === 'plan' ? "You've used this month's searches." : allow.kind === 'guest'
                 ? "You've used the free searches for now — create a free account or choose a plan to keep going."
                 : "You've used your free search — choose a plan to keep going." };
    }
    return { ok: true, ctx };
  }

  if (kind === 'guide') {
    if (!allow.paid) return { ok: false, status: 402, reason: 'paid', error: 'The shopping guide comes with a plan.' };
    return lightCheck(ctx, who, 'paid');
  }

  if (kind === 'fitcheck') {
    if (allow.paid) return lightCheck(ctx, who, 'paid');
    const used = who.kind === 'user'
      ? Math.max(Number(await redis('HGET', 'use:' + who.key, 'fitchecks')) || 0, allow.fitAppCount || 0)
      : Number(await redis('HGET', 'use:' + who.key + ':' + ctx.day, 'fitchecks')) || 0;
    const limit = who.kind === 'user' ? LIMITS.FREE_FIT_CHECKS : LIMITS.GUEST_FIT_CHECKS_PER_DAY;
    if (used >= limit) return { ok: false, status: 402, reason: 'limit', error: "You've used your free fit checks — choose a plan for unlimited ones." };
    if (who.kind === 'user') await pipeline([['HSET', 'use:' + who.key, 'fitchecks', used + 1]]);
    else await pipeline([['HINCRBY', 'use:' + who.key + ':' + ctx.day, 'fitchecks', 1], ['EXPIRE', 'use:' + who.key + ':' + ctx.day, 172800]]);
    return { ok: true, ctx };
  }

  return lightCheck(ctx, who, allow.paid ? 'paid' : who.kind === 'user' ? 'free' : 'guest');
}

async function lightCheck(ctx, who, level) {
  const n = await bump('lt:' + who.key + ':' + ctx.day, 172800);
  if (n > LIMITS.LIGHT_PER_DAY[level]) {
    console.log('[USAGE] daily limit for small calls reached by ' + who.key);
    return { ok: false, status: 429, reason: 'daily', error: "You've reached today's limit — please try again tomorrow." };
  }
  return { ok: true, ctx };
}

async function searchesLeft(who, allow, day) {
  if (who.kind === 'guest') {
    const used = Number(await redis('HGET', 'use:' + who.key + ':' + day, 'searches')) || 0;
    return LIMITS.GUEST_SEARCHES_PER_DAY - used;
  }
  const used = Math.max(Number(await redis('HGET', 'use:' + who.key, allow.field)) || 0, allow.appCount || 0);
  return allow.limit - used;
}

/* After a product search round has run.  Counts the search the first time a
   round brings back something, and hands back the ticket for its top-ups.
   Returns the ticket id, or '' when nothing could be stored. */
export async function afterSearch(ctx, foundSomething) {
  if (!ctx || ctx.open || !storeReady()) return '';
  const who = ctx.who;
  let t = ctx.ticket, id = ctx.ticketId;
  if (!t) {
    id = randomBytes(12).toString('hex');
    t = { owner: who.key, refills: 0, counted: false, field: ctx.allow && ctx.allow.field, kind: ctx.allow && ctx.allow.kind, day: ctx.day };
  }
  if (foundSomething && !t.counted && t.kind !== 'staff') {
    if (who.kind === 'guest') {
      await pipeline([['HINCRBY', 'use:' + who.key + ':' + t.day, 'searches', 1], ['EXPIRE', 'use:' + who.key + ':' + t.day, 172800]]);
    } else if (t.field) {
      // Start from the app's own count the first time, so nothing resets.
      const have = Number(await redis('HGET', 'use:' + who.key, t.field)) || 0;
      const start = Math.max(have, (ctx.allow && ctx.allow.appCount) || 0);
      await redis('HSET', 'use:' + who.key, t.field, start + 1);
    }
    t.counted = true;
  }
  await redis('SET', 'tk:' + id, JSON.stringify(t), 'EX', LIMITS.TICKET_SECONDS);
  return id;
}

/* The app showed nothing in the end: give the search back (limited). */
export async function refundSearch(req, ticketId) {
  if (!storeReady() || !ticketId) return false;
  const who = await identify(req);
  const t = await getJson('tk:' + ticketId, null);
  if (!t || t.owner !== who.key || !t.counted || t.refunded) return false;
  const n = await bump('rf:' + who.key + ':' + today(), 172800);
  if (n > LIMITS.REFUNDS_PER_DAY) return false;
  if (who.kind === 'guest') await redis('HINCRBY', 'use:' + who.key + ':' + t.day, 'searches', -1);
  else if (t.field) await redis('HINCRBY', 'use:' + who.key, t.field, -1);
  t.refunded = true;
  await setJson('tk:' + ticketId, t);
  await redis('EXPIRE', 'tk:' + ticketId, LIMITS.TICKET_SECONDS);
  return true;
}
