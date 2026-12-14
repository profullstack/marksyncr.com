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
