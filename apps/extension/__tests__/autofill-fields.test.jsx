/**
 * Finding and filling login and payment fields. jsdom has no layout, so these
 * pass an isVisible that trusts the markup; the real check is covered on its
 * own below.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  classifyField,
  findLoginFields,
  findCardFields,
  fillLogin,
  fillCard,
  formatExpiry,
  isVisible,
  classifyIdentity,
  findIdentityFields,
  fillIdentity,
  findNewPasswordFields,
} from '../src/autofill/fields.js';

const visible = (el) => !el.hidden && el.type !== 'hidden' && !el.disabled;
const $ = (sel) => document.querySelector(sel);

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('classifyField', () => {
  it('trusts autocomplete tokens', () => {
    document.body.innerHTML = `
      <input id="a" autocomplete="cc-number">
      <input id="b" autocomplete="section-pay billing cc-exp">
      <input id="c" autocomplete="username">
      <input id="d" type="password" autocomplete="current-password">`;
    expect(classifyField($('#a'))).toBe('ccNumber');
    expect(classifyField($('#b'))).toBe('ccExp');
    expect(classifyField($('#c'))).toBe('username');
    expect(classifyField($('#d'))).toBe('password');
  });

  it('reads names, placeholders and labels', () => {
    document.body.innerHTML = `
      <input id="n" name="cardnumber">
      <input id="e" name="expiry" placeholder="MM / YY">
      <input id="m" name="exp_month">
      <input id="y" name="exp_year">
      <input id="c" name="cvc">
      <label for="h">Name on card</label><input id="h">
      <input id="u" type="email" name="whatever">
      <input id="s" type="search" name="q">`;
    expect(classifyField($('#n'))).toBe('ccNumber');
    expect(classifyField($('#e'))).toBe('ccExp');
    expect(classifyField($('#m'))).toBe('ccExpMonth');
    expect(classifyField($('#y'))).toBe('ccExpYear');
    expect(classifyField($('#c'))).toBe('ccCsc');
    expect(classifyField($('#h'))).toBe('ccName');
    expect(classifyField($('#u'))).toBe('username');
    expect(classifyField($('#s'))).toBe(null);
  });

  it('treats a password-masked CVV as a card field', () => {
    document.body.innerHTML = `<input id="v" type="password" name="cvv">`;
    expect(classifyField($('#v'))).toBe('ccCsc');
  });
});

describe('findLoginFields', () => {
  it('pairs the password with the username before it', () => {
    document.body.innerHTML = `
      <form><input name="q" type="search"><input id="u" name="login"><input id="p" type="password"></form>`;
    expect(findLoginFields($('#p'), { isVisible: visible })).toEqual({ username: $('#u'), password: $('#p') });
    expect(findLoginFields($('#u'), { isVisible: visible })).toEqual({ username: $('#u'), password: $('#p') });
  });

  it('skips hidden honeypot fields', () => {
    document.body.innerHTML = `
      <form><input id="u" type="email"><input id="trap" type="password" hidden><input id="p" type="password"></form>`;
    expect(findLoginFields($('#u'), { isVisible: visible }).password).toBe($('#p'));
  });

  it('handles identifier-first logins', () => {
    document.body.innerHTML = `<form><input id="u" autocomplete="username"><button>Next</button></form>`;
    expect(findLoginFields($('#u'), { isVisible: visible })).toEqual({ username: $('#u'), password: null });
  });

  it('ignores sign-up and change-password forms', () => {
    document.body.innerHTML = `
      <form><input id="u" type="email"><input id="p" type="password" autocomplete="new-password">
      <input type="password" autocomplete="new-password"></form>`;
    expect(findLoginFields($('#p'), { isVisible: visible })).toBe(null);
  });
});

describe('fill', () => {
  it('fills a login so controlled inputs see input events', () => {
    document.body.innerHTML = `<form><input id="u"  name="user"><input id="p" type="password"></form>`;
    const seen = [];
    $('#p').addEventListener('input', () => seen.push('input'));
    $('#p').addEventListener('change', () => seen.push('change'));
    const fields = findLoginFields($('#p'), { isVisible: visible });
    expect(fillLogin(fields, { username: 'ada', password: 's3cret' })).toBe(2);
    expect($('#u').value).toBe('ada');
    expect($('#p').value).toBe('s3cret');
    expect(seen).toEqual(['input', 'change']);
  });

  it('fills a card form with split expiry selects', () => {
    document.body.innerHTML = `
      <form>
        <input id="name" autocomplete="cc-name">
        <input id="num" autocomplete="cc-number">
        <select id="mm" name="exp_month"><option value="">--</option><option value="1">01 - January</option><option value="7">07 - July</option></select>
        <select id="yy" name="exp_year"><option value="">--</option><option value="2026">2026</option><option value="2027">2027</option></select>
        <input id="cvc" autocomplete="cc-csc">
      </form>`;
    const fields = findCardFields($('#num'), { isVisible: visible });
    const n = fillCard(fields, {
      cardholderName: 'Ada Lovelace', number: '4242 4242 4242 4242', expMonth: '7', expYear: '27', code: '123',
    });
    expect(n).toBe(5);
    expect($('#name').value).toBe('Ada Lovelace');
    expect($('#num').value).toBe('4242424242424242');
    expect($('#mm').value).toBe('7');
    expect($('#yy').value).toBe('2027');
    expect($('#cvc').value).toBe('123');
  });

  it('formats a combined expiry from the field hints', () => {
    const field = (attrs) => Object.assign(document.createElement('input'), attrs);
    expect(formatExpiry(field({ placeholder: 'MM / YY' }), '7', '2027')).toBe('07 / 27');
    expect(formatExpiry(field({ placeholder: 'MM/YYYY' }), '12', '27')).toBe('12/2027');
    expect(formatExpiry(field({ maxLength: 4 }), '1', '2030')).toBe('0130');
    expect(formatExpiry(field({}), '13', '2030')).toBe('');
  });

  it('finds card fields anywhere when filling from the popup', () => {
    document.body.innerHTML = `<div><input id="num" name="cardnumber"><input id="exp" autocomplete="cc-exp"></div>`;
    const fields = findCardFields(null, { any: true, root: document, isVisible: visible });
    expect(Object.keys(fields).sort()).toEqual(['ccExp', 'ccNumber']);
  });
});

describe('isVisible', () => {
  it('refuses hidden, disabled, read-only and zero-size fields', () => {
    document.body.innerHTML = `
      <input id="a" type="hidden"><input id="b" disabled><input id="c" readonly>
      <input id="d" style="display:none"><input id="e" style="visibility:hidden"><input id="f">`;
    for (const id of ['a', 'b', 'c', 'd', 'e']) expect(isVisible($(`#${id}`))).toBe(false);
    // jsdom reports a 0x0 rect for everything, which reads as invisible.
    expect(isVisible($('#f'))).toBe(false);
  });
});

describe('one-time codes are not passwords', async () => {
  it('leaves a masked code field alone', () => {
    document.body.innerHTML = `
      <input id="a" type="password" name="otp">
      <input id="b" type="password" autocomplete="one-time-code">
      <input id="c" type="password" placeholder="Verification code">
      <input id="d" type="password" name="totp_code">
      <input id="e" type="password" name="password">
      <input id="f" type="password" autocomplete="current-password" name="otp_looking_password">`;
    expect(classifyField($('#a'))).toBeNull();
    expect(classifyField($('#b'))).toBeNull();
    // "Verification code" is also what a checkout calls the CVV, and is read
    // as that. Either way it is not the account's password.
    expect(classifyField($('#c'))).not.toBe('password');
    expect(classifyField($('#d'))).toBeNull();
    expect(classifyField($('#e'))).toBe('password');
    // The page saying "this is the password" outranks a guess from its name.
    expect(classifyField($('#f'))).toBe('password');
  });
});

describe('captureLogin', async () => {
  const { captureLogin } = await import('../src/autofill/fields.js');
  const opts = { isVisible: visible };
  const set = (sel, value) => {
    $(sel).value = value;
  };

  it('reads a sign-in form', () => {
    document.body.innerHTML = `
      <form><input id="u" name="email" type="email"><input id="p" type="password"></form>`;
    set('#u', ' ann@example.com ');
    set('#p', 'hunter2');
    expect(captureLogin($('form'), opts)).toEqual({
      username: 'ann@example.com',
      password: 'hunter2',
      kind: 'login',
    });
  });

  it('prefers the field the page marks as the username', () => {
    document.body.innerHTML = `
      <form>
        <input id="e" autocomplete="username" name="who">
        <input id="ph" name="phone">
        <input id="p" type="password">
      </form>`;
    set('#e', 'ann');
    set('#ph', '555-0100');
    set('#p', 'pw');
    expect(captureLogin($('form'), opts).username).toBe('ann');
  });

  it('reads a sign-up form as the new password', () => {
    document.body.innerHTML = `
      <form>
        <input id="n" name="fullname"><input id="e" type="email">
        <input id="p1" type="password" autocomplete="new-password">
        <input id="p2" type="password" autocomplete="new-password">
      </form>`;
    set('#n', 'Ann');
    set('#e', 'ann@example.com');
    set('#p1', 'brand-new');
    set('#p2', 'brand-new');
    expect(captureLogin($('form'), opts)).toEqual({
      username: 'ann@example.com',
      password: 'brand-new',
      kind: 'signup',
    });
  });

  it('reads a change-password form as the new password, with no username', () => {
    document.body.innerHTML = `
      <form>
        <input id="note" name="reason">
        <input id="c" type="password" autocomplete="current-password">
        <input id="n1" type="password"><input id="n2" type="password">
      </form>`;
    set('#note', 'rotating');
    set('#c', 'old-one');
    set('#n1', 'new-one');
    set('#n2', 'new-one');
    expect(captureLogin($('form'), opts)).toEqual({ username: '', password: 'new-one', kind: 'change' });
  });

  it('reads current plus new when one of them is marked', () => {
    document.body.innerHTML = `
      <form><input id="c" type="password" autocomplete="current-password"><input id="n" type="password"></form>`;
    set('#c', 'old-one');
    set('#n', 'new-one');
    expect(captureLogin($('form'), opts)).toMatchObject({ password: 'new-one', kind: 'change' });
  });

  it('gives up rather than guess between two different unmarked passwords', () => {
    // A sign-up with a mistyped confirmation looks exactly like this.
    document.body.innerHTML = `<form><input id="a" type="password"><input id="b" type="password"></form>`;
    set('#a', 'one');
    set('#b', 'two');
    expect(captureLogin($('form'), opts)).toBeNull();
  });

  it('does not take a mistyped sign-up confirmation for a change of password', () => {
    // Only the first field is marked new, and the two differ.
    document.body.innerHTML = `
      <form><input id="e" type="email">
        <input id="a" type="password" autocomplete="new-password"><input id="b" type="password">
      </form>`;
    set('#e', 'ann@example.com');
    set('#a', 'intended');
    set('#b', 'intendde');
    expect(captureLogin($('form'), opts)).toBeNull();
  });

  it('reads current then new when only the second is marked new', () => {
    document.body.innerHTML = `
      <form><input id="a" type="password"><input id="b" type="password" autocomplete="new-password"></form>`;
    set('#a', 'old-one');
    set('#b', 'new-one');
    expect(captureLogin($('form'), opts)).toMatchObject({ password: 'new-one', kind: 'change' });
  });

  it('does not take the current password for the new one when the confirmation is wrong', () => {
    // Current and new typed the same, confirmation different: the pair is at
    // the wrong end, and the form will not go through.
    document.body.innerHTML = `
      <form><input id="a" type="password"><input id="b" type="password"><input id="c" type="password"></form>`;
    set('#a', 'same');
    set('#b', 'same');
    set('#c', 'other');
    expect(captureLogin($('form'), opts)).toBeNull();
  });

  it('gives up on three passwords with no matching pair', () => {
    document.body.innerHTML = `
      <form><input id="a" type="password"><input id="b" type="password"><input id="c" type="password"></form>`;
    set('#a', 'one');
    set('#b', 'two');
    set('#c', 'three');
    expect(captureLogin($('form'), opts)).toBeNull();
  });

  it('finds the username a two-step sign-in carries in a hidden field', () => {
    document.body.innerHTML = `
      <form>
        <input type="hidden" name="csrf_token" value="abc123">
        <input type="hidden" name="user_id" value="99812">
        <input type="hidden" name="identifier" value="ann@example.com">
        <input id="p" type="password">
      </form>`;
    set('#p', 'pw');
    expect(captureLogin($('form'), opts)).toEqual({
      username: 'ann@example.com',
      password: 'pw',
      kind: 'login',
    });
  });

  it('does not take a flag in a hidden field for a username', () => {
    document.body.innerHTML = `
      <form><input type="hidden" name="login" value="1"><input type="hidden" name="user" value="true">
        <input id="p" type="password"></form>`;
    set('#p', 'pw');
    expect(captureLogin($('form'), opts).username).toBe('');
  });

  it('does not take a database id or a token for a username', () => {
    document.body.innerHTML = `
      <form>
        <input type="hidden" name="user_id" value="99812">
        <input type="hidden" name="account_id" value="4">
        <input id="p" type="password">
      </form>`;
    set('#p', 'pw');
    expect(captureLogin($('form'), opts).username).toBe('');
  });

  it('reports the username step of a two-step sign-in on its own', () => {
    document.body.innerHTML = `<form><input id="u" type="email" name="email"></form>`;
    set('#u', 'ann@example.com');
    expect(captureLogin($('form'), opts)).toEqual({
      username: 'ann@example.com',
      password: '',
      kind: 'identifier',
    });
  });

  it('does not report a newsletter box or a profile form', () => {
    document.body.innerHTML = `
      <form><input name="first"><input name="last"><input name="city"><input id="e" type="email"><input name="zip"></form>`;
    set('#e', 'ann@example.com');
    expect(captureLogin($('form'), opts)).toBeNull();
  });

  it('still sees a password after "show password" turned it into text', () => {
    document.body.innerHTML = `<form><input id="u" name="username"><input id="p" type="text" name="secret"></form>`;
    set('#u', 'ann');
    set('#p', 'revealed-pw');
    const p = $('#p');
    expect(captureLogin($('form'), opts)).not.toMatchObject({ password: 'revealed-pw' });
    expect(captureLogin($('form'), { ...opts, wasPassword: (el) => el === p })).toEqual({
      username: 'ann',
      password: 'revealed-pw',
      kind: 'login',
    });
  });

  it('ignores a masked CVV and an empty or oversized password', () => {
    document.body.innerHTML = `<form><input id="cvv" type="password" name="cvv"><input id="p" type="password"></form>`;
    set('#cvv', '123');
    expect(captureLogin($('form'), opts)).toBeNull();
    set('#p', 'x'.repeat(1025));
    expect(captureLogin($('form'), opts)).toBeNull();
  });

  it('never reads a hidden password field', () => {
    document.body.innerHTML = `<form><input id="u" name="username"><input id="p" type="password" hidden></form>`;
    set('#u', 'ann');
    set('#p', 'planted');
    expect(captureLogin($('form'), opts)?.password || '').toBe('');
  });
});

describe('captureCard', async () => {
  const { captureCard } = await import('../src/autofill/fields.js');
  const opts = { isVisible: visible };

  it('reports the raw parts it can see, by kind', () => {
    document.body.innerHTML = `
      <form>
        <input id="n" autocomplete="cc-number">
        <select id="m" autocomplete="cc-exp-month">
          <option value="">Month</option><option value="4">04 - April</option>
        </select>
        <select id="y" autocomplete="cc-exp-year"><option>2026</option><option>2027</option></select>
        <input id="c" autocomplete="cc-csc" type="password">
        <input id="h" autocomplete="cc-name">
        <input id="other" name="coupon">
      </form>`;
    $('#n').value = '4242 4242 4242 4242';
    $('#m').value = '4';
    $('#y').value = '2027';
    $('#c').value = '123';
    $('#h').value = 'Ada Lovelace';
    $('#other').value = 'SAVE10';
    expect(captureCard($('form'), opts)).toEqual({
      ccNumber: '4242 4242 4242 4242',
      ccExpMonth: '4',
      ccExpYear: '2027',
      ccCsc: '123',
      ccName: 'Ada Lovelace',
    });
  });

  it('reads a month select by its label when its value is not a number', () => {
    document.body.innerHTML = `
      <select id="m" name="exp-month"><option value="m0">Choose</option><option value="m4">April</option></select>`;
    $('#m').value = 'm4';
    expect(captureCard(document, opts)).toEqual({ ccExpMonth: 'April' });
  });

  it('is null where there is no card, and skips hidden and empty fields', () => {
    document.body.innerHTML = `<input name="q"><input autocomplete="cc-number"><input autocomplete="cc-csc" hidden value="999">`;
    expect(captureCard(document, opts)).toBeNull();
  });
});

describe('a name and address form', () => {
  const ADDRESS = `<form>
    <input id="fn" name="firstName"><input id="ln" name="last_name">
    <input id="em" type="email" name="email">
    <input id="a1" name="address1"><input id="a2" name="address2" placeholder="Apartment, suite">
    <input id="ct" name="city"><input id="zp" name="postal_code">
    <select id="co" name="country"><option value="">Choose</option><option value="US">United States</option><option value="PL">Poland</option></select>
  </form>`;

  it('is recognised field by field', () => {
    document.body.innerHTML = ADDRESS;
    const kinds = ['fn', 'ln', 'em', 'a1', 'a2', 'ct', 'zp', 'co'].map((id) =>
      classifyIdentity($(`#${id}`))
    );
    expect(kinds).toEqual([
      'firstName', 'lastName', 'email', 'address1', 'address2', 'city', 'postalCode', 'country',
    ]);
  });

  it('is filled, leaving alone what is already there', () => {
    document.body.innerHTML = ADDRESS;
    $('#ct').value = 'Typed';
    const fields = findIdentityFields($('#fn'), { isVisible: visible });
    fillIdentity(fields, {
      firstName: 'Ada', lastName: 'L', email: 'a@b.test', address1: '1 Way', city: 'X',
      postalCode: '95032', country: 'Poland',
    });
    expect($('#fn').value).toBe('Ada');
    expect($('#zp').value).toBe('95032');
    expect($('#ct').value).toBe('Typed');
    expect($('#co').value).toBe('PL');
    expect($('#a2').value).toBe('');
  });

  it('is not a newsletter box, a search page or a card form', () => {
    document.body.innerHTML = `<form><input id="e" type="email" name="email"></form>`;
    expect(findIdentityFields($('#e'), { isVisible: visible })).toBeNull();
    document.body.innerHTML = `<form><input id="n" autocomplete="cc-name"><input autocomplete="cc-number"><input autocomplete="cc-exp"></form>`;
    expect(findIdentityFields($('#n'), { isVisible: visible })).toBeNull();
  });
});

describe('where a new password goes', () => {
  it('is both boxes marked new, and never the current one', () => {
    document.body.innerHTML = `<form><input id="c" type="password" autocomplete="current-password">
      <input id="n" type="password" autocomplete="new-password"><input id="a" type="password" autocomplete="new-password"></form>`;
    const fields = findNewPasswordFields($('#n'), { isVisible: visible });
    expect(fields.map((el) => el.id)).toEqual(['n', 'a']);
    expect(findNewPasswordFields($('#c'), { isVisible: visible })).toBeNull();
  });
});

describe('a sign-up form that says nothing about itself', () => {
  const SIGNUP = `<form>
    <input id="em" type="email" name="email"><input id="em2" name="confirm_email">
    <input id="p1" type="password" name="password"><input id="p2" type="password" name="password_confirm">
    <button>Create account</button></form>`;

  it('takes an identity from its email box, and one new password in both', () => {
    document.body.innerHTML = SIGNUP;
    const fields = findIdentityFields($('#em'), { isVisible: visible });
    fillIdentity(fields, { email: 'a@b.test' });
    expect([$('#em').value, $('#em2').value]).toEqual(['a@b.test', 'a@b.test']);
    expect(findNewPasswordFields($('#p1'), { isVisible: visible }).map((el) => el.id)).toEqual(['p1', 'p2']);
  });

  it('is not a sign-in form, nor a change of password', () => {
    const signIn = `<input id="e" type="email"><input id="p" type="password">`;
    for (const html of [
      `<form id="login">${signIn}<button>Sign in</button></form>`,
      `<form class="join">${signIn}<button>Log in</button></form>`,
      `<form><input id="p" type="password" name="old_password"><input type="password" name="new_password"><button>Register change</button></form>`,
    ]) {
      document.body.innerHTML = html;
      expect(findNewPasswordFields($('#p'), { isVisible: visible })).toBeNull();
    }
  });
});

describe('states, countries and phones', () => {
  const fill = (html, identity) => {
    document.body.innerHTML = `<form><input name="first_name"><input name="last_name">${html}</form>`;
    fillIdentity(findIdentityFields(document.querySelector('input'), { isVisible: visible }), {
      firstName: 'A',
      ...identity,
    });
    return $('#x').value;
  };

  it('match whether saved and listed as a code or a name', () => {
    const states = `<select id="x" name="state"><option value="">-</option><option value="6">California</option><option value="7">Colorado</option></select>`;
    expect(fill(states, { state: 'CA' })).toBe('6');
    expect(fill(`<input id="x" name="state" maxlength="2">`, { state: 'California' })).toBe('CA');
    const countries = `<select id="x" name="country"><option value="">-</option><option>United States Minor Outlying Islands</option><option>United States of America</option><option>Germany</option></select>`;
    expect(fill(countries, { country: 'US' })).toBe('United States of America');
    expect(fill(countries, { country: 'de' })).toBe('Germany');
    expect(fill(states, { state: 'Mazovia' })).toBe('');
  });

  it('puts the phone in its box, not its country code list', () => {
    const phone = `<select name="phone_country_code"><option>+1</option></select><input id="x" name="phone">`;
    expect(fill(phone, { phone: '4085551234' })).toBe('4085551234');
  });

  it('fills the address the person is in, of two', () => {
    const block = (id) => `<input id="${id}-n" name="${id}_first_name"><input name="${id}_last_name"><input id="${id}-c" name="${id}_city">`;
    document.body.innerHTML = `<form>${block('ship')}${block('bill')}</form>`;
    fillIdentity(findIdentityFields($('#bill-n'), { isVisible: visible }), { city: 'Gdynia' });
    expect([$('#ship-c').value, $('#bill-c').value]).toEqual(['', 'Gdynia']);
  });
});

it('reads card field names written with underscores', () => {
  document.body.innerHTML = `<select name="cc_exp_month"></select><select name="card_exp_year"></select><input name="card_cvc"><input name="utm_cid">`;
  expect([...document.querySelectorAll('input, select')].map(classifyField)).toEqual([
    'ccExpMonth', 'ccExpYear', 'ccCsc', null,
  ]);
});
