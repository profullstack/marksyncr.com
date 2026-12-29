/**
 * Which saved login belongs to which page.
 *
 * This is the check that stands between a phishing page and a password, so it
 * is deliberately narrower than "looks similar":
 *
 * - The page URL always comes from the browser (`sender.url` of the frame that
 *   asked), never from anything a content script or page put in a message.
 * - A login matches its own host and that host's subdomains, and a saved
 *   subdomain matches its parent site (`login.example.com` fills on
 *   `example.com`). Sibling subdomains do not: a login saved for
 *   `alice.github.io` never fills on `mallory.github.io`.
 * - The parent direction is refused when the shorter host is a public suffix
 *   (`github.io`, `co.uk`), because "everything under co.uk" is not a site.
 * - A login saved on https is never filled into a plain-http page.
 *
 * A saved URI can carry a narrower rule, which is how Bitwarden pins a login
 * (and what an import from it brings along): `exact` fills on that one URL,
 * `startsWith` under that prefix, `host` on that host and port only, `regex`
 * where the pattern matches, and `never` nowhere. A rule only ever narrows:
 * none of them can make a login fill somewhere the default would refuse on
 * the grounds of a downgrade to plain http.
 *
 * Cards are not bound to a site (you pay on many), so they only need a secure
 * page.
 */

/**
 * Multi-label public suffixes common enough to matter. Not the full Public
 * Suffix List, which is ~200 KB and would be shipped in every content script
 * otherwise; it only has to stop the parent-direction match from widening to a
 * shared hosting or country-code suffix.
 */
const PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp', 'co.kr', 'co.in', 'co.za',
  'com.br', 'com.mx', 'com.ar', 'com.cn', 'com.hk', 'com.sg', 'com.tr', 'com.tw',
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'netlify.app', 'vercel.app',
  'herokuapp.com', 'appspot.com', 'web.app', 'firebaseapp.com', 'azurewebsites.net',
  'cloudfront.net', 'blogspot.com', 'wordpress.com', 'onrender.com', 'fly.dev',
  'railway.app', 'surge.sh', 'glitch.me', 'repl.co', 'ngrok.io', 'ngrok-free.app',
]);

/** True for a bare TLD or a known multi-label public suffix. */
export function isPublicSuffix(host) {
  if (!host) return true;
  if (!host.includes('.')) return true;
  return PUBLIC_SUFFIXES.has(host);
}

/**
 * Parse a saved URI or a page URL into `{ protocol, host }`, or null.
 *
 * Saved URIs are often typed by hand or imported without a scheme
 * ("github.com", "github.com/login"), so a bare host is read as https.
 * @param {string} value
 */
/**
 * Whether a saved address needs "https://" put in front of it. True for a bare
 * host, and for a bare host with a port: "localhost:8080" and "nas.local:5001"
 * look like a scheme followed by a path to a URL parser, and were rejected as
 * an unknown scheme.
 */
function lacksScheme(raw) {
  if (/^[^/?#:@]+:\d{1,5}(?:[/?#]|$)/.test(raw)) return true;
  return !/^[a-z][a-z0-9+.-]*:/i.test(raw);
}

export function parseUrl(value) {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  if (lacksScheme(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!host) return null;
  return { protocol: url.protocol, host };
}

function isLocalHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost');
}

/** A page secure enough to receive any secret: https, or a local dev host. */
export function isSecurePage(pageUrl) {
  const page = parseUrl(pageUrl);
  if (!page) return false;
  return page.protocol === 'https:' || isLocalHost(page.host);
}

/** The rules a saved URI can carry. Anything else is read as `domain`. */
export const URI_MATCH_RULES = Object.freeze(['domain', 'host', 'startsWith', 'exact', 'regex', 'never']);

/** Longest regex rule that will be compiled. A real one is a line, not a page. */
const MAX_REGEX_LENGTH = 500;

/**
 * A saved URI or page URL as a full, normalised http(s) URL without its
 * fragment, or null. A bare host is read as https, as in {@link parseUrl}.
 */
function fullUrl(value) {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  if (lacksScheme(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  url.hash = '';
  // "https://bank.example@evil.test/" is evil.test. A rule is matched against
  // where the page actually is, never against text in front of the "@".
  url.username = '';
  url.password = '';
  return url;
}

/**
 * How well one saved URI matches a page: 2 for the same host (or a narrower
 * rule that matched), 1 for a subdomain/parent relationship, 0 for no match.
 * @param {string} savedUri
 * @param {string} pageUrl
 * @param {string} [rule] one of {@link URI_MATCH_RULES}; default `domain`
 */
export function uriMatchScore(savedUri, pageUrl, rule = 'domain') {
  if (rule === 'never') return 0;

  const page = parseUrl(pageUrl);
  if (!page) return 0;
  const pageSecure = page.protocol === 'https:' || isLocalHost(page.host);

  if (rule === 'regex') {
    // The pattern says nothing reliable about the scheme, so a regex rule is
    // only honoured on a secure page: it must not be the way around the
    // no-downgrade rule below.
    if (!pageSecure) return 0;
    const pattern = typeof savedUri === 'string' ? savedUri : '';
    if (!pattern || pattern.length > MAX_REGEX_LENGTH) return 0;
    const target = fullUrl(pageUrl);
    if (!target) return 0;
    try {
      return new RegExp(pattern, 'i').test(target.href) ? 2 : 0;
    } catch {
      // A pattern that does not compile matches nothing.
      return 0;
    }
  }

  const saved = parseUrl(savedUri);
  if (!saved) return 0;

  // Never downgrade: a login saved on https stays off plain-http pages.
  if (saved.protocol === 'https:' && !pageSecure) return 0;

  if (rule === 'exact' || rule === 'startsWith' || rule === 'host') {
    const savedFull = fullUrl(savedUri);
    const pageFull = fullUrl(pageUrl);
    if (!savedFull || !pageFull) return 0;
    if (rule === 'host') {
      // Host and port, exactly: no subdomains, and "www." is not dropped.
      return savedFull.host === pageFull.host ? 2 : 0;
    }
    if (rule === 'exact') return savedFull.href === pageFull.href ? 2 : 0;
    // The saved prefix is normalised first, which gives a bare origin its
    // trailing slash: "https://example.com" must not be a prefix of
    // "https://example.com.evil.test/".
    return pageFull.href.startsWith(savedFull.href) ? 2 : 0;
  }

  if (saved.host === page.host) return 2;
  if (page.host.endsWith(`.${saved.host}`) && !isPublicSuffix(saved.host)) return 1;
  if (saved.host.endsWith(`.${page.host}`) && !isPublicSuffix(page.host)) return 1;
  return 0;
}

/**
 * Best match score of a login item against a page, across all its URIs.
 * @param {Object} item a decrypted vault item
 * @param {string} pageUrl
 */
export function loginMatchScore(item, pageUrl) {
  if (item?.type !== 'login') return 0;
  const uris = Array.isArray(item.login?.uris) ? item.login.uris : [];
  let best = 0;
  for (const entry of uris) {
    const uri = typeof entry === 'string' ? entry : entry?.uri;
    const rule = typeof entry === 'string' ? 'domain' : entry?.match || 'domain';
    best = Math.max(best, uriMatchScore(uri, pageUrl, rule));
    if (best === 2) break;
  }
  return best;
}

/**
 * Whether a login is for this site at all, whatever its rules say about this
 * page: 2 for the same host, 1 for a subdomain or parent, 0 for another site.
 *
 * Not a test for filling; that is {@link loginMatchScore}. This answers a
 * different question, "is the vault's copy of this login already here?", which
 * a rule must not hide: a login pinned to one address, or set never to fill,
 * is still saved, and offering to save it again would make a second copy.
 * A `regex` entry is skipped, since a pattern has no host to compare.
 *
 * @param {Object} item a decrypted vault item
 * @param {string} pageUrl
 */
export function loginSiteScore(item, pageUrl) {
  if (item?.type !== 'login') return 0;
  const uris = Array.isArray(item.login?.uris) ? item.login.uris : [];
  let best = 0;
  for (const entry of uris) {
    if (typeof entry !== 'string' && entry?.match === 'regex') continue;
    const uri = typeof entry === 'string' ? entry : entry?.uri;
    best = Math.max(best, uriMatchScore(uri, pageUrl, 'domain'));
    if (best === 2) break;
  }
  return best;
}

/** The host a login is saved for, for messages like "saved for github.com". */
export function savedHostOf(item) {
  const first = item?.login?.uris?.[0];
  return parseUrl(typeof first === 'string' ? first : first?.uri)?.host || '';
}

/**
 * The registrable domain ("eTLD+1") of a host, approximately: two labels, or
 * three under a known multi-label suffix or a ccTLD second level such as
 * "com.pl" or "co.id".
 */
export function registrableDomain(host) {
  const labels = String(host || '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  const ccSecondLevel =
    labels[labels.length - 1].length === 2 &&
    /^(com|net|org|co|gov|edu|ac|ne|or|go|gob|mil)$/.test(labels[labels.length - 2]);
  if (PUBLIC_SUFFIXES.has(lastTwo) || ccSecondLevel) return labels.slice(-3).join('.');
  return lastTwo;
}

/** Two URLs or hosts belong to the same site (same registrable domain). */
export function sameSite(a, b) {
  const hostA = parseUrl(a)?.host;
  const hostB = parseUrl(b)?.host;
  if (!hostA || !hostB) return false;
  if (hostA === hostB) return true;
  const siteA = registrableDomain(hostA);
  return !isPublicSuffix(siteA) && siteA === registrableDomain(hostB);
}

/**
 * Payment processors that host card fields in their own iframes on a
 * merchant's checkout. A card is filled into a cross-site iframe only when it
 * is one of these (or the user clicked the menu inside that frame), so a
 * hidden ad or tracker frame on a checkout page never receives the card.
 */
const PAYMENT_FRAME_SUFFIXES = [
  'stripe.com', 'stripecdn.com', 'braintreegateway.com', 'braintree-api.com', 'adyen.com',
  'adyenpayments.com', 'paypal.com', 'paypalobjects.com', 'squareup.com', 'squarecdn.com',
  'checkout.com', 'recurly.com', 'chargebee.com', 'paddle.com', 'shopifycs.com',
  'authorize.net', 'spreedly.com', 'verygoodvault.com', 'vgs.io', 'basistheory.com',
  'worldpay.com', 'cybersource.com', 'mollie.com', 'razorpay.com', 'klarna.com',
  'globalpay.com', 'globalpaymentsinc.com', 'nmi.com', 'bluesnap.com', 'payfast.co.za',
  'cardknox.com', 'chase.com', 'paymentus.com', 'forter.com', 'checkoutshopper-live.adyen.com',
];

/** True when a frame URL belongs to a known payment processor. */
export function isPaymentFrame(frameUrl) {
  const host = parseUrl(frameUrl)?.host;
  if (!host) return false;
  return PAYMENT_FRAME_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}
