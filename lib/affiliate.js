/* Affiliate links (9 Dec 2026).
 *
 * Turns a shop's product link into an Awin tracking link — but only for
 * brands whose Awin programme has approved us.  Everything else is left
 * exactly as it is, so with nothing switched on, nothing changes.
 *
 * SWITCHING A BRAND ON (no code changes):
 *   Vercel → the project → Settings → Environment Variables →
 *   AWIN_ADVERTISERS, one entry per approved brand, separated by commas:
 *       brora.co.uk=12345, wax-london.com=67890, paulsmith.com/uk=1111, paulsmith.com/us=2222
 *   The number is the brand's "Advertiser ID" (Awin: the brand's profile, or
 *   My Programmes).  The part before "=" is the shop's web address; add a
 *   path ("/uk") when one site has separate UK and US programmes.  Then
 *   redeploy (Deployments → ⋯ → Redeploy) so the change takes effect.
 *
 * AWIN_PUBLISHER_ID is our own Awin ID.  It is public (it appears in every
 * Awin link), so it defaults to ours; the variable only overrides it.
 *
 * Link format, from Awin's help pages:
 *   https://www.awin1.com/cread.php?awinmid=ADVERTISER&awinaffid=PUBLISHER&clickref=REF&ued=ENCODED_LINK
 * clickref says where the click came from (search / saved / email) and is
 * shown in Awin's reports.  No personal data ever goes in it.
 *
 * The app (index.html) asks for the same settings through /api/search
 * ({ affiliateConfig: true }) and builds links with the same rules —
 * keep affiliateLink() here and shopLink() there in step.
 */

export const DEFAULT_AWIN_PUBLISHER_ID = '3182032';

/* "brora.co.uk=12345, paulsmith.com/uk=1111" → [{ host, path, mid }] */
export function parseAdvertisers(text) {
  return String(text || '')
    .split(/[,\n;]+/)
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const m = part.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(\/[^\s=]*)?\s*=\s*(\d{1,10})$/i);
      if (!m) return null;
      const path = (m[2] || '').replace(/\/+$/, '').toLowerCase();
      return { host: m[1].toLowerCase(), path, mid: m[3] };
    })
    .filter(Boolean);
}

/* What the app needs to build links: nothing secret. null = switched off. */
export function affiliateConfig(env = process.env) {
  const advertisers = parseAdvertisers(env.AWIN_ADVERTISERS);
  if (!advertisers.length) return null;
  const pub = String(env.AWIN_PUBLISHER_ID || DEFAULT_AWIN_PUBLISHER_ID).replace(/\D/g, '');
  if (!pub) return null;
  return { awin: { pub, advertisers } };
}

/* The advertiser for a link, or null.  Subdomains count (shop.brand.com
   matches brand.com); a path entry wins over a whole-site entry. */
export function advertiserFor(url, cfg) {
  if (!cfg || !cfg.awin) return null;
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.toLowerCase();
  let best = null;
  for (const a of cfg.awin.advertisers) {
    const hostOk = host === a.host || host.endsWith('.' + a.host);
    const pathOk = !a.path || path === a.path || path.startsWith(a.path + '/');
    if (hostOk && pathOk && (!best || a.path.length > best.path.length)) best = a;
  }
  return best;
}

export function affiliateLink(url, clickref, cfg) {
  if (typeof url !== 'string' || !url) return url;
  if (/^https?:\/\/(www\.)?awin1\.com\//i.test(url)) return url;   // already wrapped
  const a = advertiserFor(url, cfg);
  if (!a) return url;
  const ref = String(clickref || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 50);
  return 'https://www.awin1.com/cread.php?awinmid=' + a.mid +
    '&awinaffid=' + cfg.awin.pub +
    (ref ? '&clickref=' + ref : '') +
    '&ued=' + encodeURIComponent(url);
}
