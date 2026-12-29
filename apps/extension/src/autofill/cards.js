/**
 * Reading a payment card out of what was typed into a checkout.
 *
 * Used by the background only. The content script reports raw field values
 * (see captureCard in ./fields.js) and everything that decides whether those
 * values are a card worth offering to save happens here: a number that fails
 * its check digit is a typo or not a card at all, and is never offered.
 *
 * Do not import this from the content script. A module shared between it and
 * another entry makes the bundler split a chunk, and a content script cannot
 * load one (scripts/build.js fails the build if that happens).
 */

/** The digits of a card number, with spaces and dashes removed. */
export function cardDigits(value) {
  const text = String(value ?? '').trim();
  // Anything other than digits, spaces and dashes means this is not a typed
  // number: a masked "•••• 4242" must not be read as the card 4242.
  if (!/^[\d\s-]+$/.test(text)) return '';
  return text.replace(/[\s-]/g, '');
}

/** The Luhn check, over a string of digits of a plausible card length. */
export function luhnValid(digits) {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Brand prefixes, most specific first. Names match the ones Bitwarden uses. */
const BRANDS = [
  ['Amex', /^3[47]/],
  ['Diners Club', /^3(?:0[0-5]|[68])/],
  ['JCB', /^35/],
  ['Visa', /^4/],
  ['Mastercard', /^(?:5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/],
  ['Discover', /^(?:6011|65|64[4-9])/],
  ['UnionPay', /^62/],
  ['Maestro', /^(?:5[0678]|6304|67)/],
];

/** The brand a card number belongs to, or ''. */
export function cardBrand(digits) {
  const text = String(digits || '');
  for (const [name, pattern] of BRANDS) {
    if (pattern.test(text)) return name;
  }
  return '';
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/** "4" | "04" | "April" | "04 - April" → "04", or ''. */
export function parseMonth(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!text) return '';
  const leading = text.match(/^(\d{1,2})(?!\d)/);
  if (leading) {
    const n = Number(leading[1]);
    return n >= 1 && n <= 12 ? String(n).padStart(2, '0') : '';
  }
  const word = text.match(/[a-z]{3,}/)?.[0];
  if (!word) return '';
  const index = MONTHS.findIndex((month) => month === word || month.slice(0, 3) === word);
  return index === -1 ? '' : String(index + 1).padStart(2, '0');
}

/** "27" | "2027" → "2027", or ''. */
export function parseYear(value) {
  const digits = String(value ?? '').trim();
  if (/^\d{4}$/.test(digits)) return digits;
  if (/^\d{2}$/.test(digits)) return `20${digits}`;
  return '';
}

/**
 * A combined expiry field: "04/27", "04 / 2027", "0427", "04-27", or the
 * "2027-04" of a month input.
 * @returns {{ month: string, year: string }|null}
 */
export function parseExpiry(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;

  const iso = text.match(/^(\d{4})-(\d{1,2})$/);
  if (iso) {
    const month = parseMonth(iso[2]);
    return month ? { month, year: iso[1] } : null;
  }

  const split = text.match(/^(\d{1,2})\s*[/\-.\s]\s*(\d{2}|\d{4})$/);
  const packed = text.match(/^(\d{2})(\d{2}|\d{4})$/);
  const found = split || packed;
  if (!found) return null;
  const month = parseMonth(found[1]);
  const year = parseYear(found[2]);
  return month && year ? { month, year } : null;
}

/**
 * Put the reported parts together into a card.
 *
 * Returns null unless the number passes its check digit; the rest is filled in
 * as far as the parts allow.
 * @param {Object<string, string>} parts raw values keyed by field kind
 * @returns {{ number: string, expMonth: string, expYear: string, code: string,
 *   cardholderName: string, brand: string }|null}
 */
export function assembleCard(parts) {
  const number = cardDigits(parts?.ccNumber);
  if (!luhnValid(number)) return null;

  let expMonth = parseMonth(parts.ccExpMonth);
  let expYear = parseYear(parts.ccExpYear);
  const combined = parseExpiry(parts.ccExp);
  if (combined) {
    expMonth = expMonth || combined.month;
    expYear = expYear || combined.year;
  }

  const code = /^\d{3,4}$/.test(String(parts.ccCsc ?? '').trim()) ? String(parts.ccCsc).trim() : '';
  const cardholderName = String(parts.ccName ?? '')
    .trim()
    .slice(0, 128);
  return { number, expMonth, expYear, code, cardholderName, brand: cardBrand(number) };
}

/** A card worth offering to save: a valid number and an expiry. */
export function isCompleteCard(card) {
  return Boolean(card && luhnValid(card.number) && card.expMonth && card.expYear);
}

/** "Visa •••• 4242". Never the full number. */
export function cardLabel(card) {
  const digits = cardDigits(card?.number);
  const tail = digits.length >= 4 ? `•••• ${digits.slice(-4)}` : '';
  return [card?.brand || cardBrand(digits) || 'Card', tail].filter(Boolean).join(' ');
}

/** "04/2027", or '' when there is no expiry. */
export function expiryLabel(card) {
  const month = parseMonth(card?.expMonth);
  const year = parseYear(card?.expYear);
  return month && year ? `${month}/${year}` : '';
}

/** Two card items or captures hold the same card number. */
export function sameCardNumber(a, b) {
  const first = cardDigits(a?.number);
  return first !== '' && first === cardDigits(b?.number);
}

/** Two cards expire in the same month, however each wrote it down. */
export function sameExpiry(a, b) {
  return (
    parseMonth(a?.expMonth) === parseMonth(b?.expMonth) &&
    parseYear(a?.expYear) === parseYear(b?.expYear)
  );
}
