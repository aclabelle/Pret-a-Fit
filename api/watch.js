/* ── api/watch.js ─────────────────────────────────────────────────────────
   Saved pieces being watched for a lower price or a return to stock (added
   2 Dec 2026).  The daily check itself is api/price-watch.js.

   The app sends the person's whole saved list whenever it changes ('sync'),
   so the watch list always matches it: new pieces are added, removed ones
   dropped, and what we already know about the rest (the price we first saw,
   whether it was sold out) is kept.

   Kept in the shared database (api/store.js), not in Clerk:
     watch:<userId>    { items: { <url>: { name, retailer, colour, firstPrice, … } } }
     watch:users       everyone with something being watched
     watchoff:<userId> "1" when they've turned these emails off

   POST, signed in (Authorization: Bearer <Clerk session token>):
     { action: 'sync', items: [{ url, name, retailer, colour }] }
     { action: 'get' }                    → { emailsOn }
     { action: 'settings', emailsOn }     → turn the emails on or off
   GET ?off=1&u=<userId>&t=<signature>   — the "stop these emails" link in
     each email; works without signing in.
   ──────────────────────────────────────────────────────────────────────── */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { getJson, setJson, redis, pipeline, storeReady, signedInUserId, jsonResponse } from '../lib/store.js';

export const MAX_WATCHED = 40;
const SITE = 'https://pret-a-fit.com';

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

// The watch list after the saved list changes.  Pure, so it can be tested.
export function syncWatch(current, items, now = new Date().toISOString()) {
  const before = (current && current.items) || {};
  const next = {};
  for (const it of (Array.isArray(items) ? items : []).slice(0, MAX_WATCHED)) {
    const url = clean(it && it.url, 500);
    if (!/^https:\/\//i.test(url) || next[url]) continue;
    next[url] = Object.assign(
      { addedAt: now, lastChecked: '' },
      before[url] || {},
      { name: clean(it.name, 120), retailer: clean(it.retailer, 60), colour: clean(it.colour, 40) }
    );
  }
  // Keep anything else stored alongside (e.g. lastEmailDay, used by price-watch).
  return Object.assign({}, current || {}, { items: next });
}

// The signature on a "stop these emails" link, so nobody can switch off
// someone else's emails by guessing their id.
export function offSignature(userId) {
  const key = process.env.CRON_SECRET || '';
  if (!key || !userId) return '';
  return createHmac('sha256', key).update('watchoff:' + userId).digest('hex').slice(0, 32);
}
export function offLink(userId) {
  return SITE + '/api/watch?off=1&u=' + encodeURIComponent(userId) + '&t=' + offSignature(userId);
}
function signatureOk(userId, t) {
  const want = offSignature(userId);
  if (!want || typeof t !== 'string' || t.length !== want.length) return false;
  try { return timingSafeEqual(Buffer.from(want), Buffer.from(t)); } catch { return false; }
}

export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const userId = await signedInUserId(request.headers.get('authorization'));
  if (!userId) return jsonResponse({ error: 'Please sign in.' }, 401);
  if (!storeReady()) return jsonResponse({ ok: false, ready: false, emailsOn: true });

  if (body.action === 'get') {
    const off = await redis('GET', 'watchoff:' + userId);
    return jsonResponse({ ok: true, ready: true, emailsOn: off !== '1' });
  }
  if (body.action === 'settings') {
    if (body.emailsOn === false) await redis('SET', 'watchoff:' + userId, '1');
    else await redis('DEL', 'watchoff:' + userId);
    return jsonResponse({ ok: true, ready: true, emailsOn: body.emailsOn !== false });
  }
  if (body.action === 'sync') {
    const key = 'watch:' + userId;
    const next = syncWatch(await getJson(key, { items: {} }), body.items);
    const count = Object.keys(next.items).length;
    if (count) await pipeline([['SET', key, JSON.stringify(next)], ['SADD', 'watch:users', userId]]);
    else await pipeline([['DEL', key], ['SREM', 'watch:users', userId]]);
    return jsonResponse({ ok: true, ready: true, watching: count });
  }
  return jsonResponse({ error: 'Unknown action' }, 400);
}

const page = (title, text) => new Response(
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title>' +
  '<body style="margin:0;background:#F5F0E8;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#3D3530;">' +
  '<div style="max-width:480px;margin:12vh auto;padding:32px 28px;background:#F9F6F0;border:0.5px solid #EDE6D6;">' +
  '<div style="font-family:Georgia,serif;font-size:18px;color:#1C1712;margin-bottom:20px;">prêt-à-<em style="color:#8B6F47;">fit</em></div>' +
  '<p style="font-size:15px;line-height:1.7;">' + text + '</p>' +
  '<p style="margin-top:24px;"><a href="' + SITE + '" style="color:#8B6F47;">Back to Prêt-à-Fit</a></p></div></body>',
  { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

export async function GET(request) {
  const q = new URL(request.url).searchParams;
  const userId = q.get('u') || '';
  if (q.get('off') !== '1' || !signatureOk(userId, q.get('t') || '')) {
    return page('Link not recognised', "That link doesn't look right.  You can turn these emails off on your Profile, under Account.");
  }
  await redis('SET', 'watchoff:' + userId, '1');
  return page('Emails turned off', "Done — we won't email you about your saved pieces any more.  You can turn these emails back on at any time on your Profile, under Account.");
}
