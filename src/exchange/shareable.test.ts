import { describe, it, expect } from 'vitest';
import { publicLocations, publicState } from './shareable.js';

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

  it('drops a private phone, whose mask reveals digits', () => {
    expect(publicState({ skills: 'welding', phone_masked: '987***' }, schema)).toEqual({ skills: 'welding' });
  });

  it('drops identity keys even when the schema declares them public', () => {
    expect(publicState({ skills: 'welding', email: 'a@b.c', full_name: 'A B' }, schema)).toEqual({ skills: 'welding' });
  });

  it('drops keys the schema does not declare', () => {
    expect(publicState({ skills: 'welding', undeclared: 'x' }, schema)).toEqual({ skills: 'welding' });
  });

  // R1.6: masks that reveal nothing beyond an initial are shared; phone, email,
  // government id and other text (e.g. location) are held back.
  const masked = {
    properties: {
      skills: { type: 'string' },
      name: { type: 'string', private: true },
      full_name: { type: 'string', private: true },
      phone: { type: 'string', private: true },
      email: { type: 'string', format: 'email', private: true },
      location: { type: 'string', location: 'primary', private: true },
      jobProviderLocation: { type: 'string', location: 'primary', private: true },
      note: { type: 'string', private: true },
      dob: { type: 'string', private: true },
      joined: { type: 'string', format: 'date', private: true },
      home_address: { type: 'string', private: true },
      gender: { type: 'string', private: true },
      website: { type: 'string', format: 'uri', private: true },
      aadhaar: { type: 'string', private: true },
      hiringManagerName: { type: 'string', private: true },
      hiringManagerPhoneNumber: { type: 'string', private: true },
    },
  };

  it('treats camelCase keys ending in Name as names; other camelCase keys stay held back', () => {
    expect(publicState({
      skills: 'welding', hiringManagerName: 'N***', hiringManagerPhoneNumber: '9***',
    }, masked)).toEqual({ skills: 'welding', hiringManagerName: 'N***' });
  });

  it('shares the masks that reveal nothing: name initial, date, address, gender, uri', () => {
    expect(publicState({
      skills: 'welding', name: 'R***', full_name: 'R***', dob: 'XXXX-XX-XX', joined: 'XXXX-XX-XX',
      home_address: '***', gender: '***', website: 'https://***',
    }, masked)).toEqual({
      skills: 'welding', name: 'R***', full_name: 'R***', dob: 'XXXX-XX-XX', joined: 'XXXX-XX-XX',
      home_address: '***', gender: '***', website: 'https://***',
    });
  });

  it('holds back phone, email, government id and other private text', () => {
    expect(publicState({
      skills: 'welding', phone: '987***', email: 'r***@gmail.com', aadhaar: 'XXXXXXXX1234', note: 'S***',
    }, masked)).toEqual({ skills: 'welding' });
  });

  it('shares the mask of a location field (first letter + ***), never the raw place', () => {
    expect(publicState({ skills: 'welding', location: 'K***', jobProviderLocation: 'B***' }, masked))
      .toEqual({ skills: 'welding', location: 'K***', jobProviderLocation: 'B***' });
    expect(publicState({ skills: 'welding', location: 'Koramangala', jobProviderLocation: '12 MG Road' }, masked))
      .toEqual({ skills: 'welding' });
  });

  it('drops a private value that is not shaped like its mask (a raw value)', () => {
    expect(publicState({
      skills: 'welding', name: 'Real Name', dob: '1990-01-01', home_address: '12 Main St', gender: 'female', website: 'https://x.y/z',
    }, masked)).toEqual({ skills: 'welding' });
  });

  it('keeps a public identity key only as a name mask, never raw', () => {
    expect(publicState({ skills: 'welding', full_name: 'R***' }, schema)).toEqual({ skills: 'welding', full_name: 'R***' });
    expect(publicState({ skills: 'welding', full_name: 'Real Name', email: 'r***@x.y' }, schema)).toEqual({ skills: 'welding' });
  });

  it('returns null without a schema', () => {
    expect(publicState({ skills: 'welding' }, undefined)).toBeNull();
    expect(publicState({ skills: 'welding' }, {})).toBeNull();
  });
});

describe('publicLocations', () => {
  const at = (label?: string) => (label === undefined ? { lat: 12.9, lng: 77.6 } : { lat: 12.9, lng: 77.6, label });
  const privateLocation = { properties: { location: { type: 'string', location: 'primary', private: true } } };
  const publicLocation = { properties: { city: { type: 'string', location: 'primary' } } };

  it('drops the label of a private location field, keeping its (jittered) coordinates', () => {
    expect(publicLocations([at('4th Cross, Koramangala')], privateLocation)).toEqual([at()]);
  });
  it('keeps the label of a public location field', () => {
    expect(publicLocations([at('Pune')], publicLocation)).toEqual([at('Pune')]);
  });
  it('drops labels when there is no schema: an unknown shape is never trusted', () => {
    expect(publicLocations([at('Somewhere')], undefined)).toEqual([at()]);
  });
  it('returns an empty list for no locations', () => {
    expect(publicLocations([], privateLocation)).toEqual([]);
  });
});
