/* ── api/style.js ─────────────────────────────────────────────────────────
   Style memory (added 2 Dec 2026).  The 👍 / 👎 on each result used to last
   only for that visit.  Now, for signed-in people, the pieces they like or
   pass on are kept (the most recent 25 of each) and every search is told
   about them, so recommendations improve the more someone uses the app.
   They can see and clear them on their Profile.

   Kept in the shared database (api/store.js) as style:<userId>, not in
   Clerk, whose per-person metadata is capped at 8KB.  Without the database
   the app falls back to remembering for the visit only, as before.

   POST, signed in (Authorization: Bearer <Clerk session token>):
     { action: 'get' }
     { action: 'rate', item: { name, retailer, colour, url }, type: 'up' | 'down' | 'none' }
     { action: 'forget', which: 'likes' | 'dislikes', index }   — one piece
     { action: 'forget', which: 'all' }
   ──────────────────────────────────────────────────────────────────────── */

import { getJson, setJson, redis, storeReady, addStats, signedInUserId, jsonResponse } from '../lib/store.js';

export const KEEP = 25;

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);

export function cleanPiece(item) {
  const i = item || {};
  let url = clean(i.url, 500);
  if (!/^https:\/\//i.test(url)) url = '';
  return { name: clean(i.name, 120), retailer: clean(i.retailer, 60), colour: clean(i.colour, 40), url, at: new Date().toISOString().slice(0, 10) };
}

const samePiece = (a, b) => (a.url && b.url) ? a.url === b.url
  : a.name.toLowerCase() === b.name.toLowerCase() && a.retailer.toLowerCase() === b.retailer.toLowerCase();

// The memory after a 👍 / 👎 (or taking one back).  Pure, so it can be tested.
export function applyRating(memory, item, type) {
  const m = { likes: [...(memory.likes || [])], dislikes: [...(memory.dislikes || [])] };
  const piece = cleanPiece(item);
  if (!piece.name) return m;
  m.likes = m.likes.filter(p => !samePiece(p, piece));
  m.dislikes = m.dislikes.filter(p => !samePiece(p, piece));
  if (type === 'up') m.likes.unshift(piece);
  if (type === 'down') m.dislikes.unshift(piece);
  m.likes = m.likes.slice(0, KEEP);
  m.dislikes = m.dislikes.slice(0, KEEP);
  return m;
}

export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch {}
  const userId = await signedInUserId(request.headers.get('authorization'));
  if (!userId) return jsonResponse({ error: 'Please sign in.' }, 401);
  if (!storeReady()) return jsonResponse({ ok: false, ready: false, likes: [], dislikes: [] });

  const key = 'style:' + userId;
  const memory = await getJson(key, { likes: [], dislikes: [] });

  if (body.action === 'get') {
    return jsonResponse({ ok: true, ready: true, likes: memory.likes || [], dislikes: memory.dislikes || [] });
  }
  if (body.action === 'rate') {
    const type = ['up', 'down', 'none'].includes(body.type) ? body.type : 'none';
    const next = applyRating(memory, body.item, type);
    await setJson(key, next);
    if (type === 'up' || type === 'down') await addStats({ ['fb_' + type]: 1 });
    return jsonResponse({ ok: true, ready: true, likes: next.likes, dislikes: next.dislikes });
  }
  if (body.action === 'forget') {
    let next = { likes: memory.likes || [], dislikes: memory.dislikes || [] };
    if (body.which === 'all') next = { likes: [], dislikes: [] };
    else if (body.which === 'likes' || body.which === 'dislikes') {
      const i = parseInt(body.index, 10);
      if (Number.isInteger(i) && i >= 0) next[body.which] = next[body.which].filter((_, k) => k !== i);
    }
    if (!next.likes.length && !next.dislikes.length) await redis('DEL', key);
    else await setJson(key, next);
    return jsonResponse({ ok: true, ready: true, likes: next.likes, dislikes: next.dislikes });
  }
  return jsonResponse({ error: 'Unknown action' }, 400);
}
