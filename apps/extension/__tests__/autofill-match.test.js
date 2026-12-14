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
