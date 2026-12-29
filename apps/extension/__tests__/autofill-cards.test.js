/**
 * Reading a card out of what a checkout reported. A number is only ever
 * offered for saving when it passes its check digit.
 */
import { describe, it, expect } from 'vitest';
import {
  cardDigits,
  luhnValid,
  cardBrand,
  parseMonth,
  parseYear,
  parseExpiry,
  assembleCard,
  isCompleteCard,
  cardLabel,
  expiryLabel,
  sameCardNumber,
  sameExpiry,
} from '../src/autofill/cards.js';

describe('card numbers', () => {
  it('strips spaces and dashes, and refuses anything that is not a typed number', () => {
    expect(cardDigits('4242 4242 4242 4242')).toBe('4242424242424242');
    expect(cardDigits('4242-4242-4242-4242')).toBe('4242424242424242');
    expect(cardDigits('•••• 4242')).toBe('');
    expect(cardDigits('**** **** **** 4242')).toBe('');
    expect(cardDigits('')).toBe('');
    expect(cardDigits(null)).toBe('');
  });

  it('checks the Luhn digit and a plausible length', () => {
    expect(luhnValid('4242424242424242')).toBe(true);
    expect(luhnValid('378282246310005')).toBe(true);
    expect(luhnValid('4242424242424241')).toBe(false);
    expect(luhnValid('4242')).toBe(false);
    expect(luhnValid('0000000000000000000000')).toBe(false);
    expect(luhnValid('')).toBe(false);
  });

  it('names the brand', () => {
    expect(cardBrand('4242424242424242')).toBe('Visa');
    expect(cardBrand('5555555555554444')).toBe('Mastercard');
    expect(cardBrand('2223003122003222')).toBe('Mastercard');
    expect(cardBrand('378282246310005')).toBe('Amex');
    expect(cardBrand('6011111111111117')).toBe('Discover');
    expect(cardBrand('30569309025904')).toBe('Diners Club');
    expect(cardBrand('3566002020360505')).toBe('JCB');
    expect(cardBrand('6200000000000005')).toBe('UnionPay');
    expect(cardBrand('9999999999999995')).toBe('');
  });
});

describe('expiry', () => {
  it('reads a month however a checkout wrote it', () => {
    expect(parseMonth('4')).toBe('04');
    expect(parseMonth('04')).toBe('04');
    expect(parseMonth('12')).toBe('12');
    expect(parseMonth('April')).toBe('04');
    expect(parseMonth('apr')).toBe('04');
    expect(parseMonth('04 - April')).toBe('04');
    expect(parseMonth('13')).toBe('');
    expect(parseMonth('0')).toBe('');
    expect(parseMonth('Month')).toBe('');
    expect(parseMonth('')).toBe('');
  });

  it('reads a two or four digit year', () => {
    expect(parseYear('27')).toBe('2027');
    expect(parseYear('2027')).toBe('2027');
    expect(parseYear('7')).toBe('');
    expect(parseYear('Year')).toBe('');
  });

  it('reads a combined field', () => {
    expect(parseExpiry('04/27')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('4/2027')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('04 / 27')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('04-27')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('0427')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('042027')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('2027-04')).toEqual({ month: '04', year: '2027' });
    expect(parseExpiry('13/27')).toBeNull();
    expect(parseExpiry('MM / YY')).toBeNull();
    expect(parseExpiry('')).toBeNull();
  });
});

describe('assembling a card from reported parts', () => {
  it('builds a card from split fields', () => {
    const card = assembleCard({
      ccNumber: '4242 4242 4242 4242',
      ccExpMonth: 'April',
      ccExpYear: '27',
      ccCsc: '123',
      ccName: ' Ada Lovelace ',
    });
    expect(card).toEqual({
      number: '4242424242424242',
      expMonth: '04',
      expYear: '2027',
      code: '123',
      cardholderName: 'Ada Lovelace',
      brand: 'Visa',
    });
    expect(isCompleteCard(card)).toBe(true);
  });

  it('builds a card from a combined expiry', () => {
    const card = assembleCard({ ccNumber: '5555555555554444', ccExp: '11 / 2030' });
    expect(card).toMatchObject({ expMonth: '11', expYear: '2030', code: '', brand: 'Mastercard' });
  });

  it('refuses a number that fails its check digit, or is masked', () => {
    expect(assembleCard({ ccNumber: '4242424242424241', ccExp: '04/27' })).toBeNull();
    expect(assembleCard({ ccNumber: '•••• 4242', ccExp: '04/27' })).toBeNull();
    expect(assembleCard({ ccExp: '04/27' })).toBeNull();
    expect(assembleCard(null)).toBeNull();
  });

  it('is not complete without an expiry, and drops a code that is not one', () => {
    const card = assembleCard({ ccNumber: '4242424242424242', ccCsc: '12' });
    expect(card.code).toBe('');
    expect(isCompleteCard(card)).toBe(false);
    expect(isCompleteCard(null)).toBe(false);
  });
});

describe('describing and comparing cards', () => {
  it('labels a card without its number', () => {
    const card = { number: '4242424242424242', brand: 'Visa', expMonth: '4', expYear: '27' };
    expect(cardLabel(card)).toBe('Visa •••• 4242');
    expect(cardLabel(card)).not.toContain('42424242');
    expect(expiryLabel(card)).toBe('04/2027');
    expect(expiryLabel({})).toBe('');
    expect(cardLabel({ number: '9999999999999995' })).toBe('Card •••• 9995');
  });

  it('compares numbers and expiries however they were written', () => {
    expect(sameCardNumber({ number: '4242 4242 4242 4242' }, { number: '4242424242424242' })).toBe(
      true
    );
    expect(sameCardNumber({ number: '' }, { number: '' })).toBe(false);
    expect(sameExpiry({ expMonth: '4', expYear: '27' }, { expMonth: '04', expYear: '2027' })).toBe(
      true
    );
    expect(sameExpiry({ expMonth: '4', expYear: '27' }, { expMonth: '05', expYear: '2027' })).toBe(
      false
    );
  });
});
