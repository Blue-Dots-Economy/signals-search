import { describe, it, expect } from 'vitest';
import { publicState } from './shareable.js';

const schema = {
  properties: {
    skills: { type: 'string' },
    city: { type: 'string' },
    phone_masked: { type: 'string', private: true },
    email: { type: 'string' },
    full_name: { type: 'string' },
  },
};

describe('publicState', () => {
  it('keeps declared public keys only', () => {
    expect(publicState({ skills: 'welding', city: 'Pune' }, schema)).toEqual({ skills: 'welding', city: 'Pune' });
  });

  it('drops private keys, whose item_state value is only a mask', () => {
    expect(publicState({ skills: 'welding', phone_masked: '987***' }, schema)).toEqual({ skills: 'welding' });
  });

  it('drops identity keys even when the schema declares them public', () => {
    expect(publicState({ skills: 'welding', email: 'a@b.c', full_name: 'A B' }, schema)).toEqual({ skills: 'welding' });
  });

  it('drops keys the schema does not declare', () => {
    expect(publicState({ skills: 'welding', undeclared: 'x' }, schema)).toEqual({ skills: 'welding' });
  });

  it('returns null without a schema', () => {
    expect(publicState({ skills: 'welding' }, undefined)).toBeNull();
    expect(publicState({ skills: 'welding' }, {})).toBeNull();
  });
});
