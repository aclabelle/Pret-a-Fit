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
 * CONSENT (added 9 Dec 2026).  UK and EU visitors must agree before Awin's
 * cookie can be set, so for them a link goes through Awin only after they've
 * tapped Accept on our banner, and carries &cons=1 (Awin's Consent Signals:
 * "1" = the visitor agreed).  Until then, or if they tap Reject, the link
 * goes straight to the shop: no Awin, no cookie, no commission.  Outside the
 * UK and EU the link goes through Awin with no cons setting.  Where we can't
 * tell the country, we treat it as UK/EU.
 *
 * RAKUTEN (added 10 Dec 2026).  Same idea, for brands approved on Rakuten
 * Advertising: Vercel variable RAKUTEN_ADVERTISERS, e.g.
 *       bloomingdales.com=37206
 * (the number is the brand's MID in Rakuten).  RAKUTEN_PUBLISHER_ID is our
 * own Rakuten ID; it is public (in every link) and defaults to ours.
 * Link format, checked against a link Rakuten's own deep-link tool made:
 *   https://click.linksynergy.com/deeplink?id=PUBLISHER&mid=MID&u1=REF&murl=ENCODED_LINK
 * u1 is Rakuten's sub-reference (search / saved), like Awin's clickref.
 * Two rules stricter than Awin's:
 *   • UK and EU visitors: never through Rakuten for now, even after Accept.
 *     Rakuten wants consent to cover more than our banner asks (including
 *     personalised advertising), and we've asked Rakuten support what to
 *     do.  Until it answers, their links go straight to the shop.
 *   • Emails: never through Rakuten (it requires sign-up records for every
 *     address we email, which we don't keep).
 *
 * The app (index.html) asks for the same settings through /api/search
 * ({ affiliateConfig: true }) and builds links with the same rules —
 * keep affiliateLink() here and shopLink() there in step.
 */

export const DEFAULT_AWIN_PUBLISHER_ID = '3182032';
export const DEFAULT_RAKUTEN_PUBLISHER_ID = 'SnTcq6Uc2lg';

/* "brora.co.uk=12345, paulsmith.com/uk=1111" → [{ host, path, mid }] */
/* Each entry: shop-address=number, optionally @COUNTRY codes (11 Dec 2026)
   for a brand with one programme per country on the same website, e.g.
     bloomingdales.com=37981@AU, bloomingdales.com=37206
   An entry with countries is used only for visitors in those countries
   (two-letter codes; several joined with +, e.g. @AU+NZ).  An entry
   without is used for everyone else.  So a visitor in Australia gets 37981,
   anyone else 37206.  If every entry for a shop has countries, visitors
   elsewhere get the shop's own link. */
export function parseAdvertisers(text) {
  return String(text || '')
    .split(/[,\n;]+/)
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => {
      const m = part.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(\/[^\s=@]*)?\s*=\s*(\d{1,10})(?:\s*@\s*([a-z]{2}(?:\s*[+\/]\s*[a-z]{2})*))?$/i);
      if (!m) return null;
      const path = (m[2] || '').replace(/\/+$/, '').toLowerCase();
      const countries = m[4] ? m[4].toUpperCase().split(/\s*[+\/]\s*/) : [];
      return { host: m[1].toLowerCase(), path, mid: m[3], countries };
    })
    .filter(Boolean);
}

/* Brands a programme doesn't allow tracked links to (11 Dec 2026).  For a
   piece by one of these, the app still recommends it but links to the shop's
   own page, with no tracking.  Keyed by network, then programme number.
   Bloomingdale's Australia (37981): its terms say these "may never be
   promoted" and deep links to them need Bloomingdale's permission.  Swiss
   Army is sold as Victorinox; "Techno" is TechnoMarine.  Owner's view: a
   recommendation is not a promotion, so they stay in results. */
export const NO_TRACK_BRANDS = {
  rakuten: {
    '37981': ['coach', 'chanel', 'rimowa', 'michael aram', 'tag heuer', 'movado', 'rado',
      'raymond weil', 'swiss army', 'victorinox', 'technomarine', 'techno marine', 'tissot', 'wittnauer'],
  },
};

/* "Tag Heuer" → "tag-heuer", so names and web addresses compare the same way. */
export function brandKey(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/* Is this piece by one of these brands?  Looks at the start of the product's
   name and of the last part of its web address (Bloomingdale's addresses
   start with the brand: /shop/product/coach-tabby-…). */
export function isNoTrackBrand(url, name, brands) {
  if (!Array.isArray(brands) || !brands.length) return false;
  let slug = '';
  try { slug = brandKey(decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '')); } catch (e) {}
  const n = brandKey(name);
  return brands.some(b => {
    const k = brandKey(b);
    return !!k && [slug, n].some(s => s === k || s.startsWith(k + '-'));
  });
}

/* What the app needs to build links: nothing secret. null = switched off. */
export function affiliateConfig(env = process.env) {
  const cfg = {};
  const advertisers = parseAdvertisers(env.AWIN_ADVERTISERS);
  const pub = String(env.AWIN_PUBLISHER_ID || DEFAULT_AWIN_PUBLISHER_ID).replace(/\D/g, '');
  if (advertisers.length && pub) cfg.awin = { pub, advertisers };
  const rAdvertisers = parseAdvertisers(env.RAKUTEN_ADVERTISERS);
  const rPub = String(env.RAKUTEN_PUBLISHER_ID || DEFAULT_RAKUTEN_PUBLISHER_ID).replace(/[^A-Za-z0-9*/_-]/g, '');
  if (rAdvertisers.length && rPub) cfg.rakuten = { pub: rPub, advertisers: rAdvertisers };
  for (const net of ['awin', 'rakuten']) {
    if (!cfg[net]) continue;
    cfg[net].advertisers.forEach(a => {
      const list = NO_TRACK_BRANDS[net] && NO_TRACK_BRANDS[net][a.mid];
      if (list) a.noTrack = list.slice();
    });
  }
  return cfg.awin || cfg.rakuten ? cfg : null;
}

/* The advertiser for a link, or null.  Subdomains count (shop.brand.com
   matches brand.com); a path entry wins over a whole-site entry, and an
   entry for the visitor's country wins over one without countries.
   country: two letters, or '' if unknown (then only entries without
   countries are used). */
export function advertiserFor(url, cfg, network = 'awin', country = '', name = '') {
  if (!cfg || !cfg[network]) return null;
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.toLowerCase();
  const c = String(country || '').toUpperCase();
  let best = null, bestScore = -1;
  for (const a of cfg[network].advertisers) {
    const hostOk = host === a.host || host.endsWith('.' + a.host);
    const pathOk = !a.path || path === a.path || path.startsWith(a.path + '/');
    const list = Array.isArray(a.countries) ? a.countries : [];
    const countryOk = !list.length || (c && list.includes(c));
    if (!hostOk || !pathOk || !countryOk) continue;
    const score = a.path.length * 2 + (list.length ? 1 : 0);
    if (score > bestScore) { best = a; bestScore = score; }
  }
  if (best && isNoTrackBrand(url, name, best.noTrack)) return null;
  return best;
}

/* UK, the EU and the rest of the European Economic Area, and Switzerland. */
export const CONSENT_COUNTRIES = new Set(('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE ' +
  'IS LI NO GB CH').split(' '));

/* Does this visitor need to agree first?  country: two letters, or '' if unknown. */
export function consentNeeded(country) {
  const c = String(country || '').toUpperCase();
  return !/^[A-Z]{2}$/.test(c) || CONSENT_COUNTRIES.has(c);
}

/* consent: 'yes' (agreed — UK/EU), 'notneeded' (outside the UK/EU),
   anything else (not asked yet, or said no) → the shop's own link. */
/* consentId: the visitor's consent-record code (UK/EU, after Accept) — sent
   as clickref2, which Awin keeps in its own reports but never passes to the
   shop, so a click can be matched to our record if Awin asks (9 Dec 2026). */
export function affiliateLink(url, clickref, cfg, consent, consentId, country = '', name = '') {
  if (typeof url !== 'string' || !url) return url;
  if (/^https?:\/\/(www\.)?awin1\.com\//i.test(url)) return url;   // already wrapped
  if (/^https?:\/\/click\.linksynergy\.com\//i.test(url)) return url;
  if (consent !== 'yes' && consent !== 'notneeded') return url;
  const ref = String(clickref || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 50);
  const a = advertiserFor(url, cfg, 'awin', country, name);
  if (!a) {
    // Rakuten: only outside the UK/EU, and never in emails (see the top).
    const r = consent === 'notneeded' && ref !== 'email' ? advertiserFor(url, cfg, 'rakuten', country, name) : null;
    return r ? rakutenLink(url, r.mid, cfg.rakuten.pub, ref) : url;
  }
  return 'https://www.awin1.com/cread.php?awinmid=' + a.mid +
    '&awinaffid=' + cfg.awin.pub +
    (consent === 'yes' ? '&cons=1' : '') +
    (ref ? '&clickref=' + ref : '') +
    (consent === 'yes' && /^[a-f0-9]{16,32}$/.test(String(consentId || '')) ? '&clickref2=' + consentId : '') +
    '&ued=' + encodeURIComponent(url);
}

/* ── Shops we mustn't name or link to in emails (10 Dec 2026) ─────────────
   Bloomingdale's affiliate agreement: no email may refer to Bloomingdale's
   or link to bloomingdales.com without a separate agreement with them.  So
   a price or stock email about one of their pieces gives the piece and the
   price, but not the shop's name, and its link opens the Saved list in the
   app instead of the shop.

   An entry without a dot is a name: it matches any address with that name
   in it (bloomingdales → bloomingdales.com, www.bloomingdales.ae…).  An
   entry with a dot is one address (and its subdomains).  More can be added
   without a code change: Vercel variable EMAIL_NO_SHOP_LINKS, entries
   separated by commas, e.g. "bloomingdales, example.co.uk". */
export const DEFAULT_EMAIL_NO_SHOP_LINKS = ['bloomingdales'];

export function emailRestrictedList(env = process.env) {
  const extra = String((env && env.EMAIL_NO_SHOP_LINKS) || '').split(',')
    .map(s => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, ''))
    .filter(s => /^[a-z0-9.-]+$/.test(s));
  return Array.from(new Set(DEFAULT_EMAIL_NO_SHOP_LINKS.concat(extra)));
}

// "bloomingdales" also catches "Bloomingdale's" and "Bloomingdale’s".
function nameRegex(word) {
  const w = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(/s$/.test(w) ? w.slice(0, -1) + "[\\s'’‘]*s" : w, 'i');
}

/* Is this piece (its address and shop name) from a shop on the list? */
export function emailRestricted(url, retailer, list = emailRestrictedList()) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch {}
  const labels = host.split('.');
  return list.some(e => e.includes('.')
    ? (host === e || host.endsWith('.' + e))
    : (labels.includes(e) || nameRegex(e).test(String(retailer || ''))));
}

/* The piece's name without the shop's name in it, for those emails. */
export function withoutShopName(name, retailer, list = emailRestrictedList()) {
  let s = String(name || '');
  const words = list.filter(e => !e.includes('.'));
  if (retailer && String(retailer).trim().length > 2) words.push(String(retailer).trim().toLowerCase());
  for (const w of words) s = s.replace(new RegExp(nameRegex(w).source, 'gi'), '');
  s = s.replace(/^[\s\-–—:|,·]+|[\s\-–—:|,·]+$/g, '').replace(/\s{2,}/g, ' ').replace(/\(\s*\)/g, '').trim();
  return s || 'A piece you saved';
}

/* https://click.linksynergy.com/deeplink?id=…&mid=…&u1=…&murl=… */
export function rakutenLink(url, mid, pub, ref) {
  return 'https://click.linksynergy.com/deeplink?id=' + encodeURIComponent(pub) + '&mid=' + mid +
    (ref ? '&u1=' + ref : '') + '&murl=' + encodeURIComponent(url);
}
