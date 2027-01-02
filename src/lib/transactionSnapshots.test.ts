import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retainEqualSnapshot } from './transactionSnapshots.ts';

test('unchanged polling data preserves list identity; changed data triggers refresh', () => {
  const previous = [{ id: 'a', amount: 200, date: new Date('2026-01-01') }];
  const same = [{ id: 'a', amount: 200, date: new Date('2026-01-01') }];
  const changed = [{ id: 'a', amount: 250, date: new Date('2026-01-01') }];
  assert.equal(retainEqualSnapshot(previous, same), previous);
  assert.equal(retainEqualSnapshot(previous, changed), changed);
  assert.equal(retainEqualSnapshot(previous, [] ).length, 0);
});
