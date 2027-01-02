import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryTransientRequest } from './retryTransientRequest.ts';

test('network failures are retried once, without retrying permission errors', async () => {
  let calls = 0;
  const recovered = await retryTransientRequest(async () => {
    if (++calls === 1) throw new Error('TypeError: Failed to fetch');
    return ['notification'];
  }, async () => {});
  assert.deepEqual(recovered, ['notification']);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(retryTransientRequest(async () => { calls++; throw new Error('permission denied'); }, async () => {}));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(retryTransientRequest(async () => { calls++; throw new Error('network error'); }, async () => {}));
  assert.equal(calls, 2);
});
