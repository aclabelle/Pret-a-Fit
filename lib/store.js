/* ── lib/store.js ─────────────────────────────────────────────────────────
   A small shared database (Upstash Redis, added through Vercel's Marketplace)
   for things that don't belong in Clerk, whose user metadata is capped at
   8KB per person:

     • stats:YYYY-MM-DD          running totals for the weekly report
     • stats:YYYY-MM-DD:shops    per-shop counts (links removed / unchecked)
     • style:<userId>            the pieces someone liked or passed on
     • watch:<userId>            saved pieces being watched for price / stock
     • watch:users               everyone with something being watched
     • watchoff:<userId>         "1" if they've turned saved-piece emails off

   Added 2 Dec 2026.  Nothing here is required for the app to work: if the
   database isn't connected, every function quietly does nothing, searches
   run as before, likes are remembered for the visit only, and no saved-piece
   emails are sent.

   ENVIRONMENT VARIABLES — set automatically when the database is connected
   to the project in Vercel (Storage → Upstash for Redis → Connect):
     KV_REST_API_URL, KV_REST_API_TOKEN
   (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN also work.)
   Redeploy after connecting so the settings take effect.
   ──────────────────────────────────────────────────────────────────────── */

import { verifyToken } from '@clerk/backend';

const URL_ = () => (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const TOKEN = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';

export function storeReady() { return !!(URL_() && TOKEN()); }

// One command, e.g. redis('GET', 'style:user_1').  null if not connected or on error.
export async function redis(...cmd) {
  if (!storeReady()) return null;
  try {
    const r = await fetch(URL_(), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN(), 'Content-Type': 'application/json' },
      body: JSON.stringify(cmd.map(String))
    });
    if (!r.ok) return null;
    const data = await r.json();
    return data && 'result' in data ? data.result : null;
  } catch { return null; }
}

// Several commands in one round trip.  Returns their results in order.
export async function pipeline(cmds) {
  if (!storeReady() || !cmds.length) return [];
  try {
    const r = await fetch(URL_() + '/pipeline', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN(), 'Content-Type': 'application/json' },
      body: JSON.stringify(cmds.map(c => c.map(String)))
    });
    if (!r.ok) return [];
    const data = await r.json();
    return Array.isArray(data) ? data.map(x => x && 'result' in x ? x.result : null) : [];
  } catch { return []; }
}

export async function getJson(key, fallback) {
  const v = await redis('GET', key);
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}
export async function setJson(key, value) {
  return redis('SET', key, JSON.stringify(value));
}

/* ── Running totals for the weekly report ─────────────────────────────── */
const STATS_KEEP_DAYS = 400;

export function dayKey(date = new Date()) {
  return 'stats:' + date.toISOString().slice(0, 10);
}

// add({ searches_item: 1, cost_item: 0.21 }, { 'nordstrom.com|unchecked': 1 })
export async function addStats(counts, shopCounts) {
  if (!storeReady()) return;
  const key = dayKey();
  const cmds = [];
  for (const [field, n] of Object.entries(counts || {})) {
    if (!n) continue;
    cmds.push(Number.isInteger(n) ? ['HINCRBY', key, field, n] : ['HINCRBYFLOAT', key, field, n]);
  }
  for (const [field, n] of Object.entries(shopCounts || {})) {
    if (n) cmds.push(['HINCRBY', key + ':shops', field, n]);
  }
  if (!cmds.length) return;
  cmds.push(['EXPIRE', key, STATS_KEEP_DAYS * 86400]);
  if (shopCounts && Object.keys(shopCounts).length) cmds.push(['EXPIRE', key + ':shops', STATS_KEEP_DAYS * 86400]);
  await pipeline(cmds);
}

/* Visitor steps, in the order a visitor meets them (13 Dec 2026).  Counted
   once per browser visit, anonymously: a total per day, nothing about the
   person.  'subscribed' is counted by the Paddle webhook. */
export const VISIT_STEPS = [
  ['visit', 'Visits'],
  ['hero', 'New visitors who saw the opening screen'],
  ['example', 'Looked at the example'],
  ['begin', 'Tapped Begin'],
  ['quiz_done', 'Finished the questions'],
  ['search', 'Ran a search'],
  ['fitcheck', 'Ran a Fit Check'],
  ['limit', 'Reached the free limit'],
  ['account', 'Created an account'],
  ['plans', 'Opened the plans'],
  ['checkout', 'Started checkout'],
  ['subscribed', 'Subscribed']
];
export const VISIT_SOURCES = ['instagram', 'tiktok', 'whatsapp', 'facebook', 'pinterest', 'linkedin', 'youtube',
  'threads', 'google', 'bing', 'email', 'invite', 'guides', 'homescreen', 'direct', 'other'];

// A shop's name for the report: "www.nordstrom.com" → "nordstrom.com".
export function shopOf(url) {
  try { return new URL(url).hostname.replace(/^www\.|^shop\.|^us\./, ''); } catch { return 'unknown'; }
}

/* ── Who is asking ────────────────────────────────────────────────────────
   The signed-in person's Clerk id, from the session token the app sends as
   "Authorization: Bearer …".  null for guests or a bad token. */
export async function signedInUserId(authHeader) {
  const auth = String(authHeader || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || !process.env.CLERK_SECRET_KEY) return null;
  try { return (await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY })).sub || null; }
  catch { return null; }
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
