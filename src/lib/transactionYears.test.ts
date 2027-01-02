import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTransactionYears, filterTransactionsByYear } from './transactionYears.ts';

test('transaction years include every available year and only expanded years are shown', () => {
  const records = [
    { id: 'a', date: new Date(2026, 11, 31) },
    { id: 'b', date: new Date(2025, 0, 1) },
    { id: 'c', date: new Date(2026, 0, 1) },
  ];
  assert.deepEqual(getTransactionYears(records), [2026, 2025]);
  assert.deepEqual(filterTransactionsByYear(records, new Set([2026])).map(record => record.id), ['a', 'c']);
  assert.deepEqual(filterTransactionsByYear(records, new Set([2025, 2026])).map(record => record.id), ['a', 'b', 'c']);
  assert.deepEqual(filterTransactionsByYear(records, new Set()).length, 0);
});
