/**
 * Finding login and payment fields on a page, and filling them.
 *
 * Bundled into the content script, so this module must stay free of imports:
 * content scripts are classic scripts and cannot load ES modules (the build
 * fails if the bundle ends up with an import statement).
 *
 * Detection is lazy. Nothing scans the page on load; the content script
 * classifies the field the user focused and the form around it. That keeps the
 * cost on pages without a login form at zero and sidesteps forms that render
 * after load.
 */

/** Inputs that can hold typed text. */
const TEXTLIKE = new Set(['text', 'email', 'tel', 'number', 'password', 'search', 'url', '']);

/** Card parts and the hints that identify them, checked in this order. */
const CARD_PATTERNS = [
  ['ccCsc', /\b(cc-csc|cvc2?|cvv2?|csc|cid)\b|security.?code|card.?code|card.?verification|verification.?(code|number)/i],
  // A combined "MM / YY" field, before month and year so it is not read as either.
  ['ccExp', /\bmm\s*[/-]?\s*(yy|aa|jj)|\bmmyy\b/i],
  ['ccExpMonth', /\bcc-exp-month\b|\bexp\w*[\s_-]?(month|mon|mm)\b|\b(cc|card)[\s_-]?month\b/i],
  ['ccExpYear', /\bcc-exp-year\b|\bexp\w*[\s_-]?(year|yr|yy|yyyy)\b|\b(cc|card)[\s_-]?year\b/i],
  ['ccExp', /\bcc-exp\b|\bexp(iry|iration|ires)?([\s_-]?date)?\b|valid.?thru/i],
  ['ccName', /\bcc-name\b|name.?on.?(the.?)?card|card.?holder|holder.?name|\bcc.?name\b|card.?name|nameoncard/i],
  ['ccNumber', /\bcc-number\b|card.?(number|num|no)\b|\bcardnumber\b|\bccnum|\bcc.?number|credit.?card|\bpan\b|debit.?card/i],
  ['ccType', /\bcc-type\b|card.?(type|brand)\b/i],
];

const USERNAME_HINT = /user(name)?|e-?mail|login|account|\bid\b|identifier|phone|mobile/i;
const SKIP_HINT = /search|captcha|coupon|promo|otp|one.?time|2fa|totp|verification.?code|zip|postal/i;

/**
 * Whether a person could actually see and type into this field. Hidden
 * honeypot fields are how a page harvests autofilled secrets, so a field that
 * is not visible is never filled.
 * @param {Element} el
 */
export function isVisible(el) {
  if (!el || el.disabled || el.readOnly) return false;
  if (el.type === 'hidden' || el.hidden) return false;
  const view = el.ownerDocument?.defaultView;
  const style = view?.getComputedStyle?.(el);
  if (style) {
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (Number(style.opacity) === 0) return false;
  }
  const rect = el.getBoundingClientRect?.();
  if (rect && (rect.width < 2 || rect.height < 2)) return false;
  return true;
}

/** The label text a person reads next to the field. */
function labelText(el) {
  const parts = [];
  if (el.labels) for (const label of el.labels) parts.push(label.textContent || '');
  const labelledBy = el.getAttribute?.('aria-labelledby');
  if (labelledBy) {
    for (const id of labelledBy.split(/\s+/)) {
      const node = el.ownerDocument?.getElementById(id);
      if (node) parts.push(node.textContent || '');
    }
  }
  return parts.join(' ');
}

/** Everything that hints at what a field is for, as one lowercase string. */
export function fieldHints(el) {
  return [
    el.getAttribute?.('autocomplete'),
    el.name,
    el.id,
    el.getAttribute?.('placeholder'),
    el.getAttribute?.('aria-label'),
    el.getAttribute?.('data-elements-stable-field-name'),
    el.getAttribute?.('data-testid'),
    labelText(el),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/** The autocomplete tokens, e.g. "section-a shipping cc-number" → [..]. */
function autocompleteTokens(el) {
  return String(el.getAttribute?.('autocomplete') || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isTextLike(el) {
  if (el.tagName === 'SELECT') return false;
  if (el.tagName !== 'INPUT') return false;
  return TEXTLIKE.has((el.getAttribute('type') || '').toLowerCase());
}

/**
 * What a single field is for: 'password', 'username', one of the card parts,
 * or null.
 * @param {Element} el
 */
export function classifyField(el) {
  if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'SELECT')) return null;
  const tokens = autocompleteTokens(el);

  // An explicit autocomplete token is the page telling us; believe it first.
  for (const token of tokens) {
    if (token === 'cc-number') return 'ccNumber';
    if (token === 'cc-csc') return 'ccCsc';
    if (token === 'cc-exp') return 'ccExp';
    if (token === 'cc-exp-month') return 'ccExpMonth';
    if (token === 'cc-exp-year') return 'ccExpYear';
    if (token === 'cc-name') return 'ccName';
    if (token === 'cc-type') return 'ccType';
  }

  const type = (el.getAttribute('type') || '').toLowerCase();
  const hints = fieldHints(el);
  // Some checkouts mask the CVV with a password input; it is still a card field.
  if (el.tagName === 'INPUT' && type === 'password') {
    return CARD_PATTERNS[0][1].test(hints) ? 'ccCsc' : 'password';
  }
  if (tokens.includes('current-password') || tokens.includes('new-password')) return 'password';
  if (tokens.includes('one-time-code')) return null;

  for (const [kind, pattern] of CARD_PATTERNS) {
    if (pattern.test(hints)) {
      if (kind === 'ccExpMonth' || kind === 'ccExpYear' || kind === 'ccType') return kind;
      if (el.tagName === 'SELECT') continue;
      return kind;
    }
  }

  if (!isTextLike(el)) return null;
  if (tokens.includes('username') || tokens.includes('email')) return 'username';
  if (type === 'email') return 'username';
  if (SKIP_HINT.test(hints)) return null;
  if (USERNAME_HINT.test(hints)) return 'username';
  return null;
}

export const CARD_KINDS = ['ccName', 'ccNumber', 'ccExp', 'ccExpMonth', 'ccExpYear', 'ccCsc', 'ccType'];

/** The form-ish container a field belongs to. */
function scopeOf(el) {
  return el.form || el.closest?.('form') || el.ownerDocument;
}

function fieldsIn(scope, visible) {
  return Array.from(scope.querySelectorAll('input, select')).filter((el) => visible(el));
}

/**
 * The login fields around a focused element, or null when it is not part of a
 * login form. Sign-up and change-password forms (every password marked
 * new-password, or more than two password fields) are not login forms.
 *
 * Identifier-first logins (the username on one page, the password on the
 * next) are handled: a lone username field fills on its own.
 *
 * @param {Element} focused
 * @param {{ isVisible?: (el: Element) => boolean }} [opts]
 * @returns {{ username: Element|null, password: Element|null }|null}
 */
export function findLoginFields(focused, opts = {}) {
  const visible = opts.isVisible || isVisible;
  const kind = classifyField(focused);
  if (kind !== 'password' && kind !== 'username') return null;

  const scope = scopeOf(focused);
  const fields = fieldsIn(scope, visible);
  const passwords = fields.filter((el) => classifyField(el) === 'password');

  if (passwords.length > 2) return null;
  const current = passwords.filter(
    (el) => !autocompleteTokens(el).includes('new-password')
  );
  if (passwords.length > 0 && current.length === 0) return null;

  const password = kind === 'password' && current.includes(focused) ? focused : current[0] || null;

  // The username is the closest username-like field before the password, or
  // the focused field itself.
  let username = null;
  if (kind === 'username') {
    username = focused;
  } else if (password) {
    const before = fields.slice(0, fields.indexOf(password)).reverse();
    username =
      before.find((el) => {
        const t = autocompleteTokens(el);
        return t.includes('username') || t.includes('email');
      }) ||
      before.find((el) => classifyField(el) === 'username') ||
      before.find((el) => isTextLike(el) && classifyField(el) === null && el.type !== 'password') ||
      null;
  }

  if (!password && !username) return null;
  // A lone "username" with no password anywhere in a big form is more likely a
  // newsletter box or a profile page than a login.
  if (!password && fields.filter(isTextLike).length > 3) return null;
  return { username, password };
}

/**
 * The card fields around a focused element, or null.
 * @param {Element} focused
 * @param {{ isVisible?: (el: Element) => boolean, any?: boolean }} [opts]
 *   `any` looks through the whole scope even when the focused element is not
 *   itself a card field (used when filling from the popup or a shortcut).
 * @returns {Object<string, Element>|null}
 */
export function findCardFields(focused, opts = {}) {
  const visible = opts.isVisible || isVisible;
  if (!opts.any && !CARD_KINDS.includes(classifyField(focused))) return null;

  const scope = focused ? scopeOf(focused) : opts.root;
  const found = {};
  for (const el of fieldsIn(scope, visible)) {
    const kind = classifyField(el);
    if (CARD_KINDS.includes(kind) && !found[kind]) found[kind] = el;
  }
  return Object.keys(found).length ? found : null;
}

/* ------------------------------------------------------------------ filling */

/**
 * Set a field's value the way typing would, so React, Vue and Stripe-style
 * controlled inputs see the change instead of reverting it on next render.
 * @param {HTMLInputElement|HTMLSelectElement} el
 * @param {string} value
 */
export function setFieldValue(el, value) {
  const view = el.ownerDocument?.defaultView || globalThis;
  const proto =
    el.tagName === 'SELECT' ? view.HTMLSelectElement?.prototype : view.HTMLInputElement?.prototype;
  const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;

  el.focus?.();
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new view.Event('input', { bubbles: true }));
  el.dispatchEvent(new view.Event('change', { bubbles: true }));
}

/** "7" | "07" → "07". */
export function twoDigitMonth(month) {
  const n = parseInt(String(month || '').replace(/\D/g, ''), 10);
  if (!Number.isFinite(n) || n < 1 || n > 12) return '';
  return String(n).padStart(2, '0');
}

/** "27" | "2027" → "2027". */
export function fourDigitYear(year) {
  const digits = String(year || '').replace(/\D/g, '');
  if (digits.length === 4) return digits;
  if (digits.length === 2) return `20${digits}`;
  return '';
}

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/** Pick the option of a <select> that best represents `candidates`. */
function selectOption(el, candidates) {
  const wanted = candidates.filter(Boolean).map((c) => String(c).toLowerCase());
  for (const option of el.options || []) {
    const value = String(option.value).toLowerCase().trim();
    const text = String(option.textContent || '').toLowerCase().trim();
    if (wanted.includes(value) || wanted.includes(text)) return option.value;
  }
  // "01 - January", "Jan (01)": accept an option that starts with a candidate.
  for (const option of el.options || []) {
    const text = String(option.textContent || '').toLowerCase().trim();
    if (wanted.some((w) => w.length > 1 && text.startsWith(w))) return option.value;
  }
  return null;
}

/** The expiry string a combined MM/YY field expects, read from its own hints. */
export function formatExpiry(el, month, year) {
  const mm = twoDigitMonth(month);
  const yyyy = fourDigitYear(year);
  if (!mm || !yyyy) return '';
  const placeholder = String(el.getAttribute?.('placeholder') || '').toLowerCase();
  const maxLength = Number(el.maxLength) > 0 ? Number(el.maxLength) : 0;
  const longYear = /yyyy|aaaa|jjjj/.test(placeholder) || (maxLength >= 7 && !/yy/.test(placeholder));
  const year2 = yyyy.slice(2);
  const sep = /\s\/\s/.test(placeholder) ? ' / ' : placeholder.includes('-') ? '-' : '/';
  if (maxLength === 4) return `${mm}${year2}`;
  return `${mm}${sep}${longYear ? yyyy : year2}`;
}

/**
 * Fill a login form.
 * @param {{ username: Element|null, password: Element|null }} fields
 * @param {{ username?: string, password?: string }} login
 * @returns {number} how many fields were filled
 */
export function fillLogin(fields, login) {
  let filled = 0;
  if (fields.username && login.username) {
    setFieldValue(fields.username, login.username);
    filled += 1;
  }
  if (fields.password && login.password) {
    setFieldValue(fields.password, login.password);
    filled += 1;
  }
  return filled;
}

/**
 * Fill a payment form.
 * @param {Object<string, Element>} fields from {@link findCardFields}
 * @param {Object} card the vault item's card group
 * @returns {number} how many fields were filled
 */
export function fillCard(fields, card) {
  let filled = 0;
  const mm = twoDigitMonth(card.expMonth);
  const yyyy = fourDigitYear(card.expYear);
  const put = (el, value) => {
    if (!el || !value) return;
    setFieldValue(el, value);
    filled += 1;
  };

  put(fields.ccName, card.cardholderName);
  put(fields.ccNumber, String(card.number || '').replace(/[\s-]/g, ''));
  put(fields.ccCsc, card.code);
  if (fields.ccExp) put(fields.ccExp, formatExpiry(fields.ccExp, mm, yyyy));

  const month = fields.ccExpMonth;
  if (month && mm) {
    if (month.tagName === 'SELECT') {
      const n = String(parseInt(mm, 10));
      const name = MONTH_NAMES[parseInt(mm, 10) - 1];
      put(month, selectOption(month, [mm, n, name, name.slice(0, 3), `${mm} - ${name}`]));
    } else {
      put(month, mm);
    }
  }

  const year = fields.ccExpYear;
  if (year && yyyy) {
    if (year.tagName === 'SELECT') {
      put(year, selectOption(year, [yyyy, yyyy.slice(2)]));
    } else {
      const placeholder = String(year.getAttribute('placeholder') || '').toLowerCase();
      const short = Number(year.maxLength) === 2 || (/\byy\b/.test(placeholder) && !/yyyy/.test(placeholder));
      put(year, short ? yyyy.slice(2) : yyyy);
    }
  }

  if (fields.ccType && card.brand) {
    if (fields.ccType.tagName === 'SELECT') put(fields.ccType, selectOption(fields.ccType, [card.brand]));
    else put(fields.ccType, card.brand);
  }
  return filled;
}
