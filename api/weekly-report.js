/* ── api/weekly-report.js ─────────────────────────────────────────────────
   Once a week (Monday morning, Singapore time — see "crons" in vercel.json)
   emails the owner how searches went over the last 7 days, from the running
   totals that api/search.js, api/style.js and api/price-watch.js keep in the
   shared database (api/store.js).  Added 2 Dec 2026, because Vercel keeps
   its logs for about an hour on the current plan.

   It holds no personal data: counts and costs only, plus shop names.

   ENVIRONMENT VARIABLES (Vercel):
     CRON_SECRET        required (already set for the renewal reminders)
     RESEND_API_KEY     already set
     KV_REST_API_URL, KV_REST_API_TOKEN   set when the database is connected
     REPORT_TO          optional.  Who gets it.  Default: support@pret-a-fit.com
     REPORT_FROM        optional.  Default: Prêt-à-Fit <support@pret-a-fit.com>
     REPORT_DRY_RUN     optional.  '1' = build it and return it, send nothing.
   ──────────────────────────────────────────────────────────────────────── */

import { Resend } from 'resend';
import { pipeline, storeReady, dayKey, jsonResponse, VISIT_STEPS, VISIT_SOURCES } from '../lib/store.js';

const SUPPORT = 'support@pret-a-fit.com';
const DAY = 24 * 60 * 60 * 1000;

// Totals over a run of days.  `days` is a list of { stats, shops } objects,
// each the contents of one day's hashes (field → number).
export function sumDays(days) {
  const t = {}, shops = {};
  for (const d of days) {
    for (const [k, v] of Object.entries(d.stats || {})) t[k] = (t[k] || 0) + Number(v || 0);
    for (const [k, v] of Object.entries(d.shops || {})) shops[k] = (shops[k] || 0) + Number(v || 0);
  }
  return { t, shops };
}

const n = (t, k) => Number(t[k] || 0);
const money = x => '$' + (Math.round(x * 100) / 100).toFixed(2);
const cents = x => (Math.round(x * 1000) / 10).toFixed(1) + '¢';
const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '—';

const KINDS = [
  ['item', 'Specific item'], ['occasion', 'Occasion'], ['look', 'Look (photo)'],
  ['pairing', 'Pairing'], ['shopmore', 'Shop more at…'], ['more', 'Discover more']
];

// The report's figures, worked out from the totals.  Kept separate from the
// wording so it can be tested.
export function figures(week, prev) {
  const t = week.t, p = prev ? prev.t : {};
  const doneOf = x => KINDS.reduce((s, [k]) => s + n(x, 'done_' + k), 0);
  const searchCost = x => n(x, 'cost_search') + n(x, 'cost_search_wide') + n(x, 'cost_refill') + n(x, 'cost_secondopinion');
  const otherCost = x => n(x, 'cost_quiz') + n(x, 'cost_fitcheck') + n(x, 'cost_guide');
  const firstRounds = n(t, 'calls_search') + n(t, 'calls_search_wide');
  const done = doneOf(t), prevDone = doneOf(p);
  const topShops = (suffix) => Object.entries(week.shops)
    .filter(([k]) => k.endsWith('|' + suffix))
    .map(([k, v]) => [k.slice(0, -suffix.length - 1), v])
    .sort((a, b) => b[1] - a[1]).slice(0, 5);
  return {
    done, prevDone,
    byKind: KINDS.map(([k, label]) => ({ label, done: n(t, 'done_' + k), avgShown: n(t, 'done_' + k) ? n(t, 'shown_' + k) / n(t, 'done_' + k) : 0 }))
                 .filter(r => r.done),
    nothingShown: n(t, 'done_nothing'),
    searchCost: searchCost(t), otherCost: otherCost(t),
    perSearch: done ? searchCost(t) / done : 0,
    prevPerSearch: prevDone ? searchCost(p) / prevDone : 0,
    topUpRate: firstRounds ? n(t, 'calls_refill') / firstRounds : 0,
    refills: n(t, 'calls_refill'), firstRounds,
    ownerDone: n(t, 'done_owner'),                       // your own searches (21 Dec 2026)
    watchPerDay: n(t, 'watch_runs') ? n(t, 'watch_checked') / n(t, 'watch_runs') : 0,
    shopsWatchBlocked: topShops('watch_blocked'),
    invented: n(t, 'grounded_invented'), emptyReplies: n(t, 'empty_replies'),
    links: { checked: n(t, 'links_checked'), removed: n(t, 'links_removed'), unchecked: n(t, 'links_unchecked'),
             kept: n(t, 'links_kept'), photos: n(t, 'photos_found'), imgFailed: n(t, 'img_failed') },
    so: { asked: n(t, 'so_asked'), confirmed: n(t, 'so_confirmed'), removed: n(t, 'so_removed'), unopened: n(t, 'so_unopened') },
    shopsRemoved: topShops('removed'), shopsUnchecked: topShops('unchecked'), shopsImgFailed: topShops('img_failed'),
    likes: n(t, 'fb_up'), dislikes: n(t, 'fb_down'),
    watch: { checked: n(t, 'watch_checked'), blocked: n(t, 'watch_blocked'), emails: n(t, 'alerts_sent'),
             priceDrops: n(t, 'alert_price'), backInStock: n(t, 'alert_stock') },
    // Visitor steps and where visits came from (13 Dec 2026)
    steps: VISIT_STEPS.map(([k, label]) => ({ key: k, label, n: n(t, 'step_' + k), prev: n(p, 'step_' + k) })),
    sources: VISIT_SOURCES.map(k => [k, n(t, 'src_' + k)]).filter(([, v]) => v).sort((a, b) => b[1] - a[1])
  };
}

const SOURCE_LABELS = { instagram: 'Instagram', tiktok: 'TikTok', whatsapp: 'WhatsApp', facebook: 'Facebook',
  pinterest: 'Pinterest', linkedin: 'LinkedIn', youtube: 'YouTube', threads: 'Threads', google: 'Google', bing: 'Bing',
  email: 'Email', invite: 'Invite links (?code=)', guides: 'Our style guides', homescreen: 'Home-screen icon', direct: 'Direct or unknown', other: 'Other sites' };

/* Each step as a count, with the share of the step before that matters:
   Begin out of the opening screen, a search out of finishing the questions,
   and so on.  Visits and the example have no share. */
const STEP_BASE = { begin: 'hero', quiz_done: 'begin', search: 'quiz_done', fitcheck: 'quiz_done', limit: 'search', account: 'search',
  plans: 'search', checkout: 'plans', subscribed: 'checkout', example: 'hero' };
export function stepRows(f) {
  const by = Object.fromEntries(f.steps.map(s => [s.key, s]));
  return f.steps.map(s => {
    const base = STEP_BASE[s.key] && by[STEP_BASE[s.key]];
    const share = base && base.n ? '  (' + pct(s.n, base.n) + ')' : '';
    const before = s.prev ? '  · week before ' + s.prev : '';
    return [s.label, s.n + share + before];
  });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function buildReport(f, fromDate, toDate) {
  const range = fromDate.toISOString().slice(0, 10) + ' to ' + toDate.toISOString().slice(0, 10);
  const sections = [];
  const add = (title, rows) => sections.push({ title, rows: rows.filter(Boolean) });

  if (f.steps && f.steps.some(s => s.n || s.prev)) {
    add('Visitors', stepRows(f));
    if (f.sources.length) add('Where visits came from', f.sources.map(([k, v]) => [SOURCE_LABELS[k] || k, v]));
  }
  add('Searches', [
    ['Searches finished', f.done + (f.ownerDone ? '  (of which yours: ' + f.ownerDone + ')' : '') + (f.prevDone ? '  (week before: ' + f.prevDone + ')' : '')],
    ...f.byKind.map(r => ['  ' + r.label, r.done + ' · ' + r.avgShown.toFixed(1) + ' pieces shown on average']),
    f.nothingShown ? ['Finished with nothing to show (not counted)', f.nothingShown] : null
  ]);
  add('AI costs', [
    ['Product searches, in all', money(f.searchCost)],
    ['Per finished search', f.done ? cents(f.perSearch) + (f.prevPerSearch ? '  (week before: ' + cents(f.prevPerSearch) + ')' : '') : '—'],
    // Was "Searches that needed a top-up round: 175%" — really rounds per search.
    ['Extra rounds to replace removed links', f.firstRounds ? f.topUpRate.toFixed(1) + ' per search  (' + f.refills + ' in ' + f.firstRounds + ' searches)' : '—'],
    ['Quizzes, photo checks, fit checks, guides', money(f.otherCost)]
  ]);
  add('Links', [
    ['Checked', f.links.checked],
    ['Removed (dead, sold out, wrong page)', f.links.removed + ' (' + pct(f.links.removed, f.links.checked) + ')'],
    ['Shown unchecked (shop blocked the check)', f.links.unchecked + ' (' + pct(f.links.unchecked, f.links.checked) + ')'],
    ['Invented links caught before checking', f.invented],
    ['Second opinion: asked / confirmed / removed / couldn\'t open',
      f.so.asked + ' / ' + f.so.confirmed + ' / ' + f.so.removed + ' / ' + f.so.unopened],
    f.shopsRemoved.length ? ['Most links removed', f.shopsRemoved.map(([s, v]) => s + ' ' + v).join(', ')] : null,
    f.shopsUnchecked.length ? ['Most often unchecked', f.shopsUnchecked.map(([s, v]) => s + ' ' + v).join(', ')] : null
  ]);
  add('Photos', [
    ['Real photos found', f.links.photos + ' of ' + f.links.kept + ' pieces kept (' + pct(f.links.photos, f.links.kept) + ')'],
    ['Photos that wouldn\'t display', f.links.imgFailed],
    f.shopsImgFailed.length ? ['Mostly from', f.shopsImgFailed.map(([s, v]) => s + ' ' + v).join(', ')] : null
  ]);
  add('Likes and saved pieces', [
    ['👍 / 👎 on results', f.likes + ' / ' + f.dislikes],
    ['Saved pieces checked for price and stock', f.watch.checked + ' checks' + (f.watchPerDay ? ', about ' + Math.round(f.watchPerDay) + ' pieces a day' : '') + (f.watch.blocked ? '  (' + f.watch.blocked + ' blocked by the shop)' : '')],
    f.shopsWatchBlocked.length ? ['Shops that block the check', f.shopsWatchBlocked.map(([s, v]) => s + ' ' + v).join(', ')] : null,
    ['Emails sent about saved pieces', f.watch.emails + (f.watch.emails ? ' (' + f.watch.priceDrops + ' price drops, ' + f.watch.backInStock + ' back in stock)' : '')]
  ]);

  const subject = 'Prêt-à-Fit weekly report: ' + f.done + ' searches, ' + (f.done ? cents(f.perSearch) : '—') + ' each';
  const text = 'Prêt-à-Fit — the week of ' + range + '\n\n' +
    sections.map(s => s.title.toUpperCase() + '\n' + s.rows.map(([a, b]) => a + ': ' + b).join('\n')).join('\n\n') +
    '\n\nCosts are the AI and web-search charges only, estimated from usage.  Visitor steps are counted once per browser visit; percentages are of the step before.';
  const html =
    '<div style="background:#F5F0E8;padding:28px 14px;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#3D3530;">' +
    '<div style="max-width:600px;margin:0 auto;background:#F9F6F0;border:0.5px solid #EDE6D6;padding:28px 24px;">' +
    '<div style="font-family:Georgia,serif;font-size:18px;color:#1C1712;margin-bottom:4px;">prêt-à-<em style="color:#8B6F47;">fit</em> · weekly report</div>' +
    '<div style="font-size:12px;color:#8B6F47;margin-bottom:20px;">' + esc(range) + '</div>' +
    sections.map(s =>
      '<div style="font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#8B6F47;margin:18px 0 6px;">' + esc(s.title) + '</div>' +
      '<table style="width:100%;border-collapse:collapse;font-size:13px;line-height:1.5;">' +
      s.rows.map(([a, b]) => '<tr><td style="padding:5px 8px 5px 0;border-bottom:0.5px solid #EDE6D6;vertical-align:top;">' + esc(a) +
        '</td><td style="padding:5px 0;border-bottom:0.5px solid #EDE6D6;text-align:right;vertical-align:top;color:#1C1712;">' + esc(b) + '</td></tr>').join('') +
      '</table>').join('') +
    '<p style="font-size:11px;color:#8B6F47;margin:20px 0 0;">Costs are the AI and web-search charges only, estimated from usage.  Visitor steps are counted once per browser visit; percentages are of the step before.  Your own visits are left out on devices where you\'ve signed in with your owner account, and so are robots such as search-engine crawlers.  Search and cost figures include your own searches (shown as "of which yours").</p>' +
    '</div></div>';
  return { subject, text, html };
}

async function readDays(endDate, count) {
  const keys = [];
  for (let i = 1; i <= count; i++) keys.push(dayKey(new Date(endDate.getTime() - i * DAY)));
  const res = await pipeline(keys.flatMap(k => [['HGETALL', k], ['HGETALL', k + ':shops']]));
  const toObj = arr => { const o = {}; if (Array.isArray(arr)) for (let i = 0; i < arr.length; i += 2) o[arr[i]] = arr[i + 1]; return o; };
  const days = [];
  for (let i = 0; i < keys.length; i++) days.push({ stats: toObj(res[2 * i]), shops: toObj(res[2 * i + 1]) });
  return days;
}

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== 'Bearer ' + secret) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }
  if (!storeReady()) return jsonResponse({ ok: false, why: 'database not connected' });

  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
  const fourteen = await readDays(today, 14);
  const week = sumDays(fourteen.slice(0, 7)), prev = sumDays(fourteen.slice(7));
  const report = buildReport(figures(week, prev), new Date(today.getTime() - 7 * DAY), new Date(today.getTime() - DAY));

  if ((process.env.REPORT_DRY_RUN || '') === '1') {
    console.log('[REPORT] dry run: ' + report.subject);
    return jsonResponse({ ok: true, dryRun: true, subject: report.subject, text: report.text });
  }
  const resend = new Resend(process.env.RESEND_API_KEY);
  const from = process.env.REPORT_FROM || 'Prêt-à-Fit <' + SUPPORT + '>';
  const to = process.env.REPORT_TO || SUPPORT;
  const { error } = await resend.emails.send({ from, to, subject: report.subject, text: report.text, html: report.html });
  if (error) {
    console.error('[REPORT] failed: ' + (error.message || JSON.stringify(error)));
    return jsonResponse({ ok: false, error: error.message || 'send failed' }, 500);
  }
  console.log('[REPORT] sent to ' + to + ': ' + report.subject);
  return jsonResponse({ ok: true, subject: report.subject });
}
