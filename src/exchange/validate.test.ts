import { describe, it, expect } from 'vitest';
import { checkAgainstSchema, isMaskShaped } from './validate.js';
import { publicState } from './shareable.js';

const schema = {
  required: ['role', 'natureOfJob', 'hiringManagerName'],
  properties: {
    role: { type: 'string' },
    natureOfJob: { type: 'string', enum: ['Full-time', 'Part-time', 'Contract'] },
    positions: { type: 'integer' },
    salary: { type: 'number' },
    remote: { type: 'boolean' },
    languages: { type: 'array', items: { type: 'string', enum: ['Kannada', 'Hindi'] } },
    pay: {
      type: 'object',
      required: ['currency'],
      properties: { min: { type: 'number' }, currency: { type: 'string', enum: ['INR'] } },
    },
    note: { type: ['string', 'null'] },
    hiringManagerName: { type: 'string', private: true },
  },
};

const valid = { role: 'Driver', natureOfJob: 'Contract' };

describe('checkAgainstSchema (R1.9)', () => {
  it('accepts a record of the right types and allowed values', () => {
    const state = {
      ...valid, positions: 3, salary: 12000.5, remote: false, languages: ['Kannada'],
      pay: { min: 10000, currency: 'INR' }, note: null,
    };
    expect(checkAgainstSchema(state, schema)).toEqual({ state, invalid: [] });
  });

  it('rejects a value outside the enum, as a mapping that missed a value leaves it', () => {
    expect(checkAgainstSchema({ ...valid, natureOfJob: 'SHIFT_BASED' }, schema).invalid)
      .toEqual(['natureOfJob: not an allowed value']);
  });

  it('rejects wrong types: a fraction for an integer, a string for a number or boolean', () => {
    expect(checkAgainstSchema({ ...valid, positions: 2.5, salary: '12000', remote: 'yes' }, schema).invalid)
      .toEqual(['positions: not integer', 'salary: not number', 'remote: not boolean']);
  });

  it('checks every element of an array and every declared key of a nested object', () => {
    expect(checkAgainstSchema({ ...valid, languages: ['Kannada', 'Tamil'], pay: { min: 'low' } }, schema).invalid)
      .toEqual(['languages[1]: not an allowed value', 'pay.min: not number', 'pay.currency: required']);
  });

  it('requires a public required field, but not a private one (never shared, R1.6)', () => {
    expect(checkAgainstSchema({ role: 'Driver' }, schema).invalid).toEqual(['natureOfJob: required']);
    expect(checkAgainstSchema(valid, schema).invalid).toEqual([]);
  });

  it('keeps a private field as its mask without type checks', () => {
    expect(checkAgainstSchema({ ...valid, hiringManagerName: 'R***' }, schema))
      .toEqual({ state: { ...valid, hiringManagerName: 'R***' }, invalid: [] });
  });

  it('keeps a mask in a public field as it is, without type or enum checks, and counts it as present (G9)', () => {
    expect(checkAgainstSchema({ ...valid, note: 'S***' }, schema)).toEqual({ state: { ...valid, note: 'S***' }, invalid: [] });
    expect(checkAgainstSchema({ ...valid, role: 'R***' }, schema)).toEqual({ state: { ...valid, role: 'R***' }, invalid: [] });
    expect(checkAgainstSchema({ ...valid, natureOfJob: 'F***' }, schema).invalid).toEqual([]);
  });

  it('checks nothing without a schema', () => {
    expect(checkAgainstSchema({ anything: 1 }, undefined)).toEqual({ state: { anything: 1 }, invalid: [] });
  });
});

describe('isMaskShaped', () => {
  it('recognises Signals-DPG masks and nothing else', () => {
    for (const mask of ['R***', '987***', 'r***@gmail.com', '***', 'XXXX-XX-XX', 'https://***', 'XXXXXXXX1234']) {
      expect(isMaskShaped(mask)).toBe(true);
    }
    for (const value of ['Ravi', 'XL', 'Full-time', '2026-01-01', 42, null]) {
      expect(isMaskShaped(value)).toBe(false);
    }
  });
});

describe('required identity fields', () => {
  it('does not reject a record for a required public name, email or phone, which is never shared', () => {
    const contact = {
      required: ['role', 'name', 'email', 'phone'],
      properties: {
        role: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' }, phone: { type: 'string' },
      },
    };
    const shared = publicState({ role: 'Driver', name: 'Asha Rao', email: 'a@x.in', phone: '9876543210' }, contact)!;
    expect(shared).toEqual({ role: 'Driver' });
    expect(checkAgainstSchema(shared, contact).invalid).toEqual([]);
  });

  it('still rejects a record without a required field that is shared', () => {
    const contact = { required: ['role', 'name'], properties: { role: { type: 'string' }, name: { type: 'string' } } };
    expect(checkAgainstSchema({}, contact).invalid).toEqual(['role: required']);
  });
});
