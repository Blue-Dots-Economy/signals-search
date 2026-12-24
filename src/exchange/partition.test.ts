import { describe, it, expect } from 'vitest';
import type { Sql } from 'postgres';
import { dropCopyPartition } from './partition.js';

// A stand-in for postgres.js transactions: each begin() runs the callback with a
// tx that records statements, after `beforeTx` decides whether it fails.
function fakeSql(beforeTx: (attempt: number) => void) {
  const statements: string[] = [];
  let attempts = 0;
  const tx = Object.assign(
    (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      statements.push(text);
      if (text.includes('count(*)')) return Promise.resolve([{ count: 4 }]);
      if (text.includes('pg_class child')) {
        return Promise.resolve([{ parent: 'items', bound: "FOR VALUES IN ('exchange-b.local')" }]);
      }
      return Promise.resolve([]);
    },
    { unsafe: (text: string) => { statements.push(text); return Promise.resolve([]); } },
  );
  const sql = {
    begin: async (fn: (t: typeof tx) => Promise<unknown>) => {
      attempts++;
      beforeTx(attempts);
      return fn(tx);
    },
  } as unknown as Sql;
  return { sql, statements, attempts: () => attempts };
}

describe('dropCopyPartition', () => {
  it('waits for its lock only briefly', async () => {
    const { sql, statements } = fakeSql(() => {});

    expect(await dropCopyPartition(sql, 'exchange-b.local')).toBe(4);
    expect(statements[0]).toMatch(/^SET LOCAL lock_timeout = '\d+s'$/);
    expect(statements.some((s) => s.startsWith('ALTER TABLE items DETACH PARTITION'))).toBe(true);
  });

  it('tries again when the lock is not granted in time', async () => {
    const { sql, attempts } = fakeSql((n) => {
      if (n === 1) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
    });

    expect(await dropCopyPartition(sql, 'exchange-b.local')).toBe(4);
    expect(attempts()).toBe(2);
  });

  it('gives up after a few attempts, and never retries other errors', async () => {
    const locked = fakeSql(() => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }); });
    await expect(dropCopyPartition(locked.sql, 'exchange-b.local')).rejects.toMatchObject({ code: '55P03' });
    expect(locked.attempts()).toBe(5);

    const broken = fakeSql(() => { throw Object.assign(new Error('boom'), { code: 'XX000' }); });
    await expect(dropCopyPartition(broken.sql, 'exchange-b.local')).rejects.toThrow('boom');
    expect(broken.attempts()).toBe(1);
  }, 20_000);
});
