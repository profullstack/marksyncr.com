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
export function parseUrl(value) {
  if (typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = `https://${raw}`;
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

/**
 * How well one saved URI matches a page: 2 for the same host, 1 for a
 * subdomain/parent relationship, 0 for no match.
 * @param {string} savedUri
 * @param {string} pageUrl
 */
export function uriMatchScore(savedUri, pageUrl) {
  const saved = parseUrl(savedUri);
  const page = parseUrl(pageUrl);
  if (!saved || !page) return 0;

  // Never downgrade: a login saved on https stays off plain-http pages.
  if (saved.protocol === 'https:' && page.protocol !== 'https:' && !isLocalHost(page.host)) {
    return 0;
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
    if (entry?.match === 'never') continue;
    best = Math.max(best, uriMatchScore(uri, pageUrl));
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
