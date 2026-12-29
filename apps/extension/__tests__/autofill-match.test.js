/**
 * Which login fills where. These are the rules that keep a password off a
 * look-alike or sibling site, so each one is pinned here.
 */
import { describe, it, expect } from 'vitest';
import {
  uriMatchScore,
  loginMatchScore,
  isSecurePage,
  sameSite,
  isPaymentFrame,
  parseUrl,
} from '../src/autofill/match.js';

const login = (...uris) => ({ type: 'login', login: { uris: uris.map((uri) => ({ uri })) } });

describe('uriMatchScore', () => {
  it('matches the same host, ignoring www and path', () => {
    expect(uriMatchScore('https://github.com/login', 'https://www.github.com/session')).toBe(2);
  });

  it('reads a bare host as https', () => {
    expect(parseUrl('github.com')).toEqual({ protocol: 'https:', host: 'github.com' });
    expect(uriMatchScore('github.com', 'https://github.com/')).toBe(2);
  });

  it('matches subdomains of the saved host and the parent of a saved subdomain', () => {
    expect(uriMatchScore('https://example.com', 'https://login.example.com')).toBe(1);
    expect(uriMatchScore('https://login.example.com', 'https://example.com')).toBe(1);
  });

  it('never matches sibling subdomains', () => {
    expect(uriMatchScore('https://alice.github.io', 'https://mallory.github.io')).toBe(0);
    expect(uriMatchScore('https://a.example.com', 'https://b.example.com')).toBe(0);
  });

  it('does not widen to a public suffix', () => {
    expect(uriMatchScore('https://alice.github.io', 'https://github.io')).toBe(0);
    expect(uriMatchScore('https://shop.co.uk', 'https://co.uk')).toBe(0);
  });

  it('rejects look-alikes', () => {
    expect(uriMatchScore('https://paypal.com', 'https://paypal.com.evil.net')).toBe(0);
    expect(uriMatchScore('https://paypal.com', 'https://evilpaypal.com')).toBe(0);
  });

  it('never fills an https login into an http page', () => {
    expect(uriMatchScore('https://example.com', 'http://example.com')).toBe(0);
    expect(uriMatchScore('http://example.com', 'http://example.com')).toBe(2);
    expect(uriMatchScore('https://localhost:3000', 'http://localhost:3000')).toBe(2);
  });

  it('ignores non-web schemes', () => {
    expect(uriMatchScore('javascript:alert(1)', 'https://example.com')).toBe(0);
    expect(uriMatchScore('https://example.com', 'file:///etc/passwd')).toBe(0);
  });
});

describe('loginMatchScore', () => {
  it('takes the best of several URIs and skips "never"', () => {
    expect(loginMatchScore(login('https://a.com', 'https://b.com'), 'https://b.com')).toBe(2);
    const never = { type: 'login', login: { uris: [{ uri: 'https://a.com', match: 'never' }] } };
    expect(loginMatchScore(never, 'https://a.com')).toBe(0);
  });

  it('is zero for a login with no URI and for other types', () => {
    expect(loginMatchScore(login(), 'https://a.com')).toBe(0);
    expect(loginMatchScore({ type: 'card', card: {} }, 'https://a.com')).toBe(0);
  });
});

describe('addresses written without a scheme', () => {
  it('reads host:port as a host and a port, not as a scheme', () => {
    expect(parseUrl('localhost:8080')).toEqual({ protocol: 'https:', host: 'localhost' });
    expect(uriMatchScore('localhost:8080', 'http://localhost:8080/', 'host')).toBe(2);
    expect(uriMatchScore('localhost:8080', 'http://localhost:9090/', 'host')).toBe(0);
    expect(uriMatchScore('nas.local:5001/login', 'https://nas.local:5001/login', 'exact')).toBe(2);
    expect(uriMatchScore('192.168.1.10:8080', 'https://192.168.1.10:8080/', 'host')).toBe(2);
    // A real scheme is still a scheme.
    expect(parseUrl('ftp://example.com')).toBeNull();
    expect(parseUrl('mailto:someone@example.com')).toBeNull();
  });
});

describe('a login for this site, whatever its rule', async () => {
  const { loginSiteScore } = await import('../src/autofill/match.js');
  const rule = (uri, match) => ({ type: 'login', login: { uris: [{ uri, match }] } });

  it('is still recognised when its rule keeps it off this page', () => {
    const never = rule('https://example.com', 'never');
    const pinned = rule('https://example.com/login', 'exact');
    expect(loginMatchScore(never, 'https://example.com/login')).toBe(0);
    expect(loginSiteScore(never, 'https://example.com/login')).toBe(2);
    expect(loginMatchScore(pinned, 'https://example.com/login?next=/')).toBe(0);
    expect(loginSiteScore(pinned, 'https://example.com/login?next=/')).toBe(2);
    expect(loginSiteScore(pinned, 'https://app.example.com/')).toBe(1);
  });

  it('is not recognised on another site, across a downgrade, or from a pattern', () => {
    expect(loginSiteScore(rule('https://example.com', 'never'), 'https://example.org/')).toBe(0);
    expect(
      loginSiteScore(rule('https://alice.github.io', 'exact'), 'https://mallory.github.io/')
    ).toBe(0);
    expect(loginSiteScore(rule('https://example.com', 'exact'), 'http://example.com/')).toBe(0);
    expect(loginSiteScore(rule('example', 'regex'), 'https://example.com/')).toBe(0);
    expect(loginSiteScore({ type: 'card' }, 'https://example.com/')).toBe(0);
  });
});

describe('page and frame checks', () => {
  it('treats only https and local hosts as secure', () => {
    expect(isSecurePage('https://shop.example')).toBe(true);
    expect(isSecurePage('http://localhost:5173/checkout')).toBe(true);
    expect(isSecurePage('http://shop.example')).toBe(false);
    expect(isSecurePage('about:blank')).toBe(false);
  });

  it('knows same-site frames and payment processor frames', () => {
    expect(sameSite('https://shop.example.com/cart', 'https://pay.example.com/frame')).toBe(true);
    expect(sameSite('https://a.github.io', 'https://b.github.io')).toBe(false);
    expect(isPaymentFrame('https://js.stripe.com/v3/elements-inner-card.html')).toBe(true);
    expect(isPaymentFrame('https://checkout.shopifycs.com/number')).toBe(true);
    expect(isPaymentFrame('https://ads.example.net/frame')).toBe(false);
    expect(isPaymentFrame('https://stripe.com.evil.net/')).toBe(false);
  });
});

describe('registrable domains', async () => {
  const { registrableDomain } = await import('../src/autofill/match.js');
  it('handles plain, multi-label and ccTLD second-level suffixes', () => {
    expect(registrableDomain('a.b.example.com')).toBe('example.com');
    expect(registrableDomain('shop.example.co.uk')).toBe('example.co.uk');
    expect(registrableDomain('x.alice.github.io')).toBe('alice.github.io');
    expect(registrableDomain('www.sklep.com.pl')).toBe('sklep.com.pl');
  });
});

describe('URI match rules, as an import from Bitwarden carries them', () => {
  const rule = (uri, match) => ({ type: 'login', login: { uris: [{ uri, match }] } });

  it('exact fills on that one URL only', () => {
    const item = rule('https://example.com/login', 'exact');
    expect(loginMatchScore(item, 'https://example.com/login')).toBe(2);
    expect(loginMatchScore(item, 'https://example.com/login#top')).toBe(2);
    expect(loginMatchScore(item, 'https://example.com/login?next=/')).toBe(0);
    expect(loginMatchScore(item, 'https://example.com/')).toBe(0);
    expect(loginMatchScore(item, 'https://sub.example.com/login')).toBe(0);
    // A bare origin and the same origin with its slash are the same URL.
    expect(uriMatchScore('https://example.com', 'https://example.com/', 'exact')).toBe(2);
  });

  it('startsWith fills under the prefix, and a bare origin is not a string prefix', () => {
    const item = rule('https://example.com/app', 'startsWith');
    expect(loginMatchScore(item, 'https://example.com/app/login')).toBe(2);
    expect(loginMatchScore(item, 'https://example.com/other')).toBe(0);
    expect(uriMatchScore('https://example.com', 'https://example.com/a/b', 'startsWith')).toBe(2);
    expect(
      uriMatchScore('https://example.com', 'https://example.com.evil.test/', 'startsWith')
    ).toBe(0);
  });

  it('host fills on that host and port only', () => {
    const item = rule('https://app.example.com:8443/x', 'host');
    expect(loginMatchScore(item, 'https://app.example.com:8443/login')).toBe(2);
    expect(loginMatchScore(item, 'https://app.example.com/login')).toBe(0);
    expect(loginMatchScore(item, 'https://example.com:8443/')).toBe(0);
    expect(loginMatchScore(item, 'https://x.app.example.com:8443/')).toBe(0);
    // "www." is a different host under this rule, unlike the default.
    expect(uriMatchScore('https://example.com', 'https://www.example.com/', 'host')).toBe(0);
    expect(uriMatchScore('https://example.com', 'https://www.example.com/')).toBe(2);
  });

  it('regex fills where the pattern matches, case-insensitively', () => {
    const item = rule('^https://[a-z]+\\.example\\.com/sso', 'regex');
    expect(loginMatchScore(item, 'https://eu.example.com/sso/start')).toBe(2);
    expect(loginMatchScore(item, 'https://EU.example.com/SSO')).toBe(2);
    expect(loginMatchScore(item, 'https://example.org/sso')).toBe(0);
  });

  it('regex is matched against where the page is, not text before an "@"', () => {
    const pattern = '^https://.*\\.example\\.com';
    expect(uriMatchScore(pattern, 'https://a.example.com/', 'regex')).toBe(2);
    expect(uriMatchScore(pattern, 'https://a.example.com@evil.test/', 'regex')).toBe(0);
    expect(uriMatchScore('https://example.com/', 'https://user:pw@example.com/', 'exact')).toBe(2);
  });

  it('regex never fills a plain-http page, and a broken or huge pattern matches nothing', () => {
    expect(uriMatchScore('example', 'http://example.com/', 'regex')).toBe(0);
    expect(uriMatchScore('example', 'http://localhost:3000/example', 'regex')).toBe(2);
    expect(uriMatchScore('([unclosed', 'https://example.com/', 'regex')).toBe(0);
    expect(uriMatchScore('a'.repeat(501), 'https://aaaa.example/', 'regex')).toBe(0);
  });

  it('no rule lets an https login onto a plain-http page', () => {
    for (const match of ['domain', 'host', 'startsWith', 'exact']) {
      expect(uriMatchScore('https://example.com/', 'http://example.com/', match), match).toBe(0);
    }
  });

  it('never matches nothing, and an unknown rule is read as the default', () => {
    expect(uriMatchScore('https://example.com', 'https://example.com', 'never')).toBe(0);
    expect(uriMatchScore('https://example.com', 'https://sub.example.com', 'made-up')).toBe(1);
    expect(
      loginMatchScore(
        { type: 'login', login: { uris: ['https://example.com'] } },
        'https://example.com'
      )
    ).toBe(2);
  });

  it('a narrow rule on one URI does not narrow the others', () => {
    const item = {
      type: 'login',
      login: {
        uris: [
          { uri: 'https://example.com/only-here', match: 'exact' },
          { uri: 'https://other.example', match: 'domain' },
        ],
      },
    };
    expect(loginMatchScore(item, 'https://example.com/elsewhere')).toBe(0);
    expect(loginMatchScore(item, 'https://login.other.example/')).toBe(1);
  });
});
