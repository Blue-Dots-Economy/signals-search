import { describe, expect, it } from 'vitest';
import { keptCopy } from './publish.js';

const held = {
  state: { name: 'Ravi Kumar', provider_category: 'NGO', service_details: 'speech therapy' },
  locations: [{ lat: 12.97, lng: 77.59, label: 'Indiranagar' }],
};

describe('keptCopy', () => {
  it('keeps the copy as it is when every field is still sent and only the invalid one changed', () => {
    expect(keptCopy(held, {
      state: { ...held.state, provider_category: 'Hospital' },
      invalid: ['provider_category: not an allowed value'],
      locations: held.locations,
    })).toBeNull();
  });

  it('sees no change when only the key order differs, as jsonb returns it', () => {
    expect(keptCopy(held, {
      state: { service_details: 'speech therapy', name: 'Ravi Kumar', provider_category: 'Hospital' },
      invalid: ['provider_category: not an allowed value'],
      locations: [{ label: 'Indiranagar', lng: 77.59, lat: 12.97 }],
    })).toBeNull();
  });

  it('drops the fields and locations the record no longer carries', () => {
    expect(keptCopy(held, {
      state: { name: 'Ravi Kumar', provider_category: 'NGO' },
      invalid: ['service_details: required'],
      locations: [],
    })).toEqual({ state: { name: 'Ravi Kumar', provider_category: 'NGO' }, locations: [] });
  });

  it('takes the mask of a field the source made private', () => {
    expect(keptCopy(held, {
      state: { name: 'R***', provider_category: 'NGO' },
      invalid: ['service_details: required'],
      locations: held.locations,
    })?.state).toEqual({ name: 'R***', provider_category: 'NGO' });
  });

  it('drops the location labels the source no longer sends', () => {
    expect(keptCopy(held, {
      state: held.state,
      invalid: ['provider_category: not an allowed value'],
      locations: [{ lat: 12.97, lng: 77.59 }],
    })?.locations).toEqual([{ lat: 12.97, lng: 77.59 }]);
  });

  it('takes the new value of a valid field, and keeps the held value of an invalid one', () => {
    expect(keptCopy(held, {
      state: { ...held.state, service_details: 'occupational therapy', provider_category: 'Hospital' },
      invalid: ['provider_category: not an allowed value'],
      locations: held.locations,
    })?.state).toEqual({ ...held.state, service_details: 'occupational therapy' });
  });
});
