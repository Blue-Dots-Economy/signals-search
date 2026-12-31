import { describe, it, expect } from 'vitest';
import type { Sql } from 'postgres';
import { deleteExpiredCopies } from './expiry.js';

// A stand-in for postgres.js: records each query's text and values, and answers
// from `answer`.
function fakeSql(answer: (text: string, values: unknown[]) => unknown[]) {
  const queries: { text: string; values: unknown[] }[] = [];
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    queries.push({ text, values });
    return Promise.resolve(answer(text, values));
  }) as unknown as Sql;
  return { sql, queries };
}

describe('deleteExpiredCopies', () => {
  const bounds = [
    { bound: "FOR VALUES IN ('blue_dot')" },
    { bound: "FOR VALUES IN ('exchange-b.local')" },
    { bound: "FOR VALUES IN ('exchange-c.local')" },
    { bound: 'DEFAULT' },
  ];

  it('deletes from each copy partition by its own network, never scanning local ones', async () => {
    const { sql, queries } = fakeSql((text, values) =>
      text.includes('pg_inherits') ? bounds : [{ count: values[0] === 'exchange-b.local' ? 2 : 1 }]);

    const deleted = await deleteExpiredCopies(sql, ['blue_dot']);

    expect(deleted).toBe(3);
    const deletes = queries.filter((q) => q.text.includes('DELETE FROM items'));
    expect(deletes.map((q) => q.values[0])).toEqual(['exchange-b.local', 'exchange-c.local']);
    for (const q of queries) expect(q.text).not.toContain('<> ALL');
  });

  it('reads nothing but the catalog when no copy partition exists', async () => {
    const { sql, queries } = fakeSql(() => [{ bound: "FOR VALUES IN ('blue_dot')" }]);

    expect(await deleteExpiredCopies(sql, ['blue_dot'])).toBe(0);
    expect(queries).toHaveLength(1);
  });

  it('keeps deleting a partition while full batches come back', async () => {
    let calls = 0;
    const { sql } = fakeSql((text) => {
      if (text.includes('pg_inherits')) return [{ bound: "FOR VALUES IN ('exchange-b.local')" }];
      calls++;
      return [{ count: calls === 1 ? 1000 : 5 }];
    });

    expect(await deleteExpiredCopies(sql, ['blue_dot'])).toBe(1005);
  });
});
