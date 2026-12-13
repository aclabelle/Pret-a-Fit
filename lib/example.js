/* "See an example" on the opening screen (13 Dec 2026).

   The owner picks a real set of results (a staff-only button under results,
   "Use these as the example on the opening screen") and new visitors can
   open them from the opening screen to see what they'll get.  One example
   at a time, kept in the store under site:example until replaced or removed.

   Only what a visitor needs is kept: a short description of who the pieces
   were chosen for (body shape, colouring, style; never a name or email),
   what was asked for, and up to 6 pieces with their shop link, photo
   address, price and "why it works". */
import { getJson, setJson, redis, storeReady } from './store.js';

export const EXAMPLE_KEY = 'site:example';
export const EXAMPLE_MAX_ITEMS = 6;

const str = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
function webUrl(v, httpsOnly) {
  try {
    const u = new URL(String(v || ''));
    if (u.protocol !== 'https:' && (httpsOnly || u.protocol !== 'http:')) return '';
    return u.href.length <= 2000 ? u.href : '';
  } catch { return ''; }
}

// What the app sends, tidied and trimmed.  null if there's too little to show.
export function cleanExample(raw, now = new Date()) {
  if (!raw || typeof raw !== 'object') return null;
  const items = (Array.isArray(raw.items) ? raw.items : []).map(i => i && typeof i === 'object' ? {
    name: str(i.name, 160),
    retailer: str(i.retailer, 60),
    price: str(i.price, 40),
    colour: str(i.colour, 40),
    url: webUrl(i.url, false),
    imageUrl: webUrl(i.imageUrl, true),
    whyItWorks: str(i.whyItWorks, 600)
  } : null).filter(i => i && i.name && i.url).slice(0, EXAMPLE_MAX_ITEMS);
  if (items.length < 2) return null;
  return { who: str(raw.who, 200), asked: str(raw.asked, 200), items, savedAt: now.toISOString() };
}

export async function readExample() {
  if (!storeReady()) return null;
  const ex = await getJson(EXAMPLE_KEY, null);
  return ex && Array.isArray(ex.items) && ex.items.length ? ex : null;
}
export async function saveExample(ex) { await setJson(EXAMPLE_KEY, ex); }
export async function clearExample() { await redis('DEL', EXAMPLE_KEY); }
