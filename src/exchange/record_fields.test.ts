import { describe, it, expect } from 'vitest';
import { invalidRecordFields } from './publish.js';

const good = {
  item_id: '22222222-2222-4222-8222-222222222222',
  item_instance_url: 'https://b.example/items/1',
  item_schema_url: 'http://b.example/schema.json',
  item_locations: [{ lat: 12.9, lng: 77.6 }],
};

describe('invalidRecordFields', () => {
  it('accepts a record Signals-DPG can serve', () => {
    expect(invalidRecordFields(good)).toEqual([]);
  });

  it('names an id that is not a UUID, URLs that are not http(s), and locations out of range', () => {
    expect(invalidRecordFields({
      item_id: '33333333-3333-3333-3333-333333333333',
      item_instance_url: 'javascript:alert(1)',
      item_schema_url: 'not a url',
      item_locations: [{ lat: 12.9, lng: 77.6 }, { lat: 200, lng: 77.6 }, { lat: 1, lng: -181 }],
    })).toEqual(['item_id', 'item_instance_url', 'item_schema_url', 'item_locations[1]', 'item_locations[2]']);
  });

});
