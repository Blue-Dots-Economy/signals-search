import { describe, it, expect } from 'vitest';
import { ownFirst } from './order.js';

describe('ownFirst', () => {
  it('puts own records before copies, keeping the rerank order within each', () => {
    const reranked = [
      { id: 'copy-1', item_network: 'exchange-b.local' },
      { id: 'own-1', item_network: 'blue_dot' },
      { id: 'copy-2', item_network: 'exchange-b.local' },
      { id: 'own-2', item_network: 'blue_dot' },
    ];

    expect(ownFirst(reranked, ['blue_dot']).map((r) => r.id)).toEqual(['own-1', 'own-2', 'copy-1', 'copy-2']);
  });
});
