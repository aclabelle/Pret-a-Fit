/* ── api/price-watch.js ───────────────────────────────────────────────────
   Once a day (see "crons" in vercel.json) looks at everyone's saved pieces
   and emails them when one is noticeably cheaper, or back in stock after
   being sold out (added 2 Dec 2026).  The watch list is kept in step with
   their saved pieces by api/watch.js.

   HOW IT DECIDES
   • The first time a piece is looked at, its price and stock are noted.
     Nothing is sent.
   • Cheaper: at least 5% below the first price we saw (same currency), and
     at least 5% below any price we've already told them about — so a slow
     slide doesn't send an email every day.
   • Back in stock: it was sold out (in their colour, where we can tell) and
     now isn't.
   • At most one email a day per person, listing up to five pieces.  Never
     to anyone who has turned these emails off (Profile, or the link at the
     foot of every email).
   • Shops that block our checker (Net-a-Porter, COS…) can't be watched;
     they're counted for the weekly report and simply skipped.

   It only reads product pages — no AI is used, so it costs nothing beyond
   the function's running time.  Checks are spread over the day's run: the
   pieces looked at longest ago go first, and it stops starting new ones
   after RUN_SECONDS, so a long list is worked through over several days.

   ENVIRONMENT VARIABLES (Vercel):
     CRON_SECRET, RESEND_API_KEY, CLERK_SECRET_KEY   already set
     KV_REST_API_URL, KV_REST_API_TOKEN              set when the database is connected
     WATCH_FROM       optional.  Default: Prêt-à-Fit <support@pret-a-fit.com>
     WATCH_DRY_RUN    optional.  '1' = check and log, send nothing, save nothing.
   ──────────────────────────────────────────────────────────────────────── */

import { affiliateConfig, affiliateLink, emailRestricted, emailRestrictedList, withoutShopName } from '../lib/affiliate.js';
import { createClerkClient } from '@clerk/backend';
import { Resend } from 'resend';
import { checkProductPage } from './search.js';
import { getJson, setJson, redis, storeReady, addStats, shopOf, jsonResponse } from '../lib/store.js';
import { offLink } from './watch.js';

const SITE = 'https://pret-a-fit.com';
const SUPPORT = 'support@pret-a-fit.com';
const DROP = 0.95;            // 5% or more
const RUN_SECONDS = 45;
const AT_ONCE = 6;
const MAX_IN_EMAIL = 5;
const SAVED_URL = SITE + '/?open=saved';

const SYMBOLS = { USD: '$', GBP: '£', EUR: '€', SGD: 'S$', AUD: 'A$', CAD: 'C$', JPY: '¥', HKD: 'HK$', AED: 'AED ', INR: '₹', BRL: 'R$', ZAR: 'R' };
export function money(n, cur) {
  const s = SYMBOLS[cur] || (cur ? cur + ' ' : '');
  const v = cur === 'JPY' ? Math.round(n).toLocaleString('en-US') : n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  return s + v;
}

/* What today's look at a piece means.  `entry` is what we knew; `seen` is
   { status: 'ok' | 'sold out' | 'gone' | 'blocked', price, currency }.
   Returns { entry: updated, alert: null | { type: 'price', was, now, currency } | { type: 'stock' } }.
   Pure, so it can be tested. */
export function decide(entry, seen, now = new Date().toISOString()) {
  const e = Object.assign({}, entry, { lastChecked: now });
  if (seen.status === 'blocked') { e.blocked = true; return { entry: e, alert: null }; }
  e.blocked = false;
  if (seen.status === 'gone') { e.gone = true; return { entry: e, alert: null }; }
  e.gone = false;

  let alert = null;
  const firstLook = !e.firstChecked;
  if (firstLook) e.firstChecked = now;

  if (seen.status === 'sold out') {
    e.stock = 'out';
  } else {
    if (e.stock === 'out' && !firstLook) alert = { type: 'stock' };
    e.stock = 'in';
  }

  if (seen.status === 'ok' && seen.price) {
    if (!e.firstPrice || (e.currency && seen.currency && e.currency !== seen.currency)) {
      e.firstPrice = seen.price; e.currency = seen.currency || ''; e.alertedPrice = null;
    } else if (!alert) {
      const ref = Math.min(e.firstPrice, e.alertedPrice || Infinity);
      if (seen.price <= ref * DROP) {
        alert = { type: 'price', was: e.firstPrice, now: seen.price, currency: e.currency || seen.currency || '' };
        e.alertedPrice = seen.price;
      }
    }
    e.lastPrice = seen.price;
  }
  return { entry: e, alert };
}

export function seenFrom(result) {
  if (!result) return { status: 'blocked' };
  if (result.blocked) return { status: 'blocked' };
  if (result.alive) return { status: 'ok', price: result.price || null, currency: result.currency || '' };
  if (/^sold out/i.test(result.reason || '')) return { status: 'sold out' };
  return { status: 'gone' };
}

const escH = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildAlertEmail(firstName, alerts, unsubscribeUrl, cfg = affiliateConfig(), consent = '', consentId = '') {
  // Links to approved brands go through Awin (lib/affiliate.js) — only if the
  // person agreed on the site (UK/EU) or doesn't need to (elsewhere); the app
  // keeps their answer on their account as affiliateConsent.  Otherwise the
  // shop's own link.  The commission note is there either way (9 Dec 2026).
  // Shops whose agreement bars them from emails (Bloomingdale's, 10 Dec
  // 2026 — see lib/affiliate.js): no shop name, and the link opens the
  // Saved list in the app instead of the shop.
  const noShop = emailRestrictedList();
  const list = alerts.slice(0, MAX_IN_EMAIL).map(a => {
    if (emailRestricted(a.url, a.item.retailer, noShop)) {
      const item = Object.assign({}, a.item, { name: withoutShopName(a.item.name, a.item.retailer, noShop), retailer: '' });
      return Object.assign({}, a, { item, url: SAVED_URL, inApp: true });
    }
    return Object.assign({}, a, { url: affiliateLink(a.url, 'email', cfg, consent, consentId, '', a.item.name) });
  });
  const one = list.length === 1 ? list[0] : null;
  const subject = one
    ? (one.alert.type === 'price' ? 'Now ' + money(one.alert.now, one.alert.currency) + ': ' + one.item.name : 'Back in stock: ' + one.item.name)
    : list.length + ' of your saved pieces have news';
  const lineFor = a => a.alert.type === 'price'
    ? a.item.name + (a.item.retailer ? ' at ' + a.item.retailer : '') + ' is now ' + money(a.alert.now, a.alert.currency) + ' (was ' + money(a.alert.was, a.alert.currency) + ').'
    : a.item.name + (a.item.retailer ? ' at ' + a.item.retailer : '') + ' is back in stock' + (a.item.colour ? ' in ' + a.item.colour : '') + '.';
  const hello = 'Hi' + (firstName ? ' ' + firstName : '') + ',';
  const intro = one ? 'Something you saved on Prêt-à-Fit has changed:' : 'A few things you saved on Prêt-à-Fit have changed:';
  const close = 'Prices and stock change quickly, so check your size' + (list.some(a => a.item.colour) ? ' and colour' : '') + ' on the shop\'s site before you buy.';
  const linkText = a => a.inApp ? 'See it in your Saved list →' : 'See it on ' + (a.item.retailer || 'the shop\'s site') + ' →';
  // Rakuten's disclosure rules (10 Dec 2026): starts with "Disclosure:", as
  // large as the main text (15px here), placed before the links.
  const commission = 'Disclosure: we earn a commission from some shops when you buy through our links.  It never changes what we recommend.';
  const foot = "You're getting this because you saved these pieces.  To stop these emails: " + unsubscribeUrl;
  const text = [hello, intro, commission, ...list.map(a => '• ' + lineFor(a) + '\n  ' + a.url), close, '—\nPrêt-à-Fit · ' + SITE, foot].join('\n\n');
  const html =
    '<div style="background:#F5F0E8;padding:32px 16px;font-family:system-ui,-apple-system,Segoe UI,sans-serif;">' +
    '<div style="max-width:520px;margin:0 auto;background:#F9F6F0;border:0.5px solid #EDE6D6;padding:32px 28px;color:#3D3530;">' +
    '<div style="font-family:Georgia,serif;font-size:18px;color:#1C1712;margin-bottom:24px;">prêt-à-<em style="color:#8B6F47;">fit</em></div>' +
    '<p style="margin:0 0 16px;font-size:15px;line-height:1.7;">' + escH(hello) + '</p>' +
    '<p style="margin:0 0 16px;font-size:15px;line-height:1.7;">' + escH(intro) + '</p>' +
    '<p style="margin:0 0 16px;font-size:15px;line-height:1.7;color:#8B6F47;"><strong>Disclosure:</strong> ' + escH(commission.replace(/^Disclosure: /, '')) + '</p>' +
    list.map(a => '<p style="margin:0 0 14px;font-size:15px;line-height:1.6;padding-left:12px;border-left:2px solid #C4A882;">' +
      escH(lineFor(a)) + '<br><a href="' + escH(a.url) + '"' + (a.inApp ? '' : ' rel="sponsored"') + ' style="color:#8B6F47;font-size:13px;">' + escH(linkText(a)) + '</a></p>').join('') +
    '<p style="margin:16px 0 0;font-size:13px;line-height:1.7;color:#8B6F47;">' + escH(close) + '</p>' +
    '</div>' +
    '<p style="max-width:520px;margin:16px auto 0;font-size:11px;line-height:1.7;color:#8B6F47;text-align:center;">You\'re getting this because you saved these pieces on Prêt-à-Fit.  ' +
    '<a href="' + escH(unsubscribeUrl) + '" style="color:#8B6F47;">Stop these emails</a></p></div>';
  return { subject, text, html };
}

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== 'Bearer ' + secret) return jsonResponse({ error: 'Unauthorized' }, 401);
  if (!storeReady()) return jsonResponse({ ok: false, why: 'database not connected' });

  const dryRun = (process.env.WATCH_DRY_RUN || '') === '1';
  const started = Date.now();
  const users = (await redis('SMEMBERS', 'watch:users')) || [];
  const lists = {};
  const queue = [];
  for (const uid of users) {
    const w = await getJson('watch:' + uid, { items: {} });
    lists[uid] = w;
    for (const [url, entry] of Object.entries(w.items || {})) queue.push({ uid, url, entry });
  }
  queue.sort((a, b) => String(a.entry.lastChecked || '').localeCompare(String(b.entry.lastChecked || '')));

  const alertsByUser = {};
  const touched = {};   // uid → { url: true } for every piece looked at this run
  const summary = { users: users.length, pieces: queue.length, checked: 0, blocked: 0, gone: 0, alerts: 0, emails: 0, failed: 0, dryRun };
  const shopBlocked = {};
  let next = 0;
  async function worker() {
    while (next < queue.length && (Date.now() - started) / 1000 < RUN_SECONDS) {
      const q = queue[next++];
      let result = null;
      try { result = await checkProductPage(q.url, q.entry.name || 'product', q.entry.colour || ''); } catch {}
      const { entry, alert } = decide(q.entry, seenFrom(result));
      lists[q.uid].items[q.url] = entry;
      (touched[q.uid] = touched[q.uid] || {})[q.url] = true;
      summary.checked++;
      if (entry.blocked) { summary.blocked++; const k = shopOf(q.url) + '|watch_blocked'; shopBlocked[k] = (shopBlocked[k] || 0) + 1; }
      if (entry.gone) summary.gone++;
      if (alert) { summary.alerts++; (alertsByUser[q.uid] = alertsByUser[q.uid] || []).push({ url: q.url, item: entry, alert }); }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, worker));

  const today = new Date().toISOString().slice(0, 10);
  let priceAlerts = 0, stockAlerts = 0;
  if (!dryRun) {
    const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
    const resend = new Resend(process.env.RESEND_API_KEY);
    const from = process.env.WATCH_FROM || 'Prêt-à-Fit <' + SUPPORT + '>';
    for (const [uid, alerts] of Object.entries(alertsByUser)) {
      try {
        if ((await redis('GET', 'watchoff:' + uid)) === '1') continue;
        if (lists[uid].lastEmailDay === today) continue;
        const user = await clerk.users.getUser(uid);
        const to = user.primaryEmailAddress?.emailAddress || user.emailAddresses?.[0]?.emailAddress;
        if (!to) continue;
        const ac = (user.unsafeMetadata || {}).affiliateConsent || {};
        const email = buildAlertEmail(user.firstName || '', alerts, offLink(uid), affiliateConfig(), String(ac.choice || ''), String(ac.id || ''));
        const { error } = await resend.emails.send({ from, to, replyTo: SUPPORT, subject: email.subject, text: email.text, html: email.html });
        if (error) throw new Error(error.message || JSON.stringify(error));
        lists[uid].lastEmailDay = today;
        summary.emails++;
        alerts.slice(0, MAX_IN_EMAIL).forEach(a => a.alert.type === 'price' ? priceAlerts++ : stockAlerts++);
      } catch (e) {
        summary.failed++;
        console.error('[WATCH] email failed for ' + uid + ': ' + (e.message || e));
      }
    }
    // Save what we learned.  Re-read each list first: someone may have saved
    // or removed a piece while this was running, and that change wins.
    for (const uid of users) {
      if (!touched[uid] && lists[uid].lastEmailDay !== today) continue;
      const fresh = await getJson('watch:' + uid, null);
      if (!fresh || !fresh.items) continue;
      for (const url of Object.keys(touched[uid] || {})) {
        if (fresh.items[url]) fresh.items[url] = Object.assign({}, lists[uid].items[url], {
          name: fresh.items[url].name, retailer: fresh.items[url].retailer, colour: fresh.items[url].colour });
      }
      if (lists[uid].lastEmailDay) fresh.lastEmailDay = lists[uid].lastEmailDay;
      await setJson('watch:' + uid, fresh);
    }
    // watch_runs: one per daily run, so the report can say pieces per day.
    await addStats({ watch_checked: summary.checked, watch_blocked: summary.blocked, alerts_sent: summary.emails, watch_runs: summary.checked ? 1 : 0,
                     alert_price: priceAlerts, alert_stock: stockAlerts }, shopBlocked);
  }
  console.log('[WATCH] ' + JSON.stringify(summary));
  return jsonResponse({ ok: true, summary });
}
