import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, runWorker } from '../src/rattle.ts';
import { combinations } from '../src/cases.ts';
import { stageBackend } from '../src/backend.ts';

test('the console reuses a decision only for identical facts and under five seconds', () => {
  let time = 0;
  let calls = 0;
  const decide = stageBackend(batch => {
    calls++;
    return compare(batch);
  }, () => time);
  assert.equal(decide(combinations[0]), 'large');
  time = 4999;
  assert.equal(decide({ ...combinations[0] }), 'large');
  assert.equal(calls, 1);
  assert.equal(decide(combinations[63]), 'complete');
  assert.equal(calls, 2);
  time = 5000;
  assert.equal(decide(combinations[0]), 'large');
  assert.equal(calls, 3);
});

test('a failed or contradictory answer cannot advance a case or populate the cache', () => {
  let calls = 0;
  const decide = stageBackend(() => {
    calls++;
    if (calls === 1) return { expected: ['large'], observed: null, error: 'timeout' };
    if (calls === 2) return { expected: ['large'], observed: ['complete'] };
    return { expected: ['large'], observed: ['large'] };
  });
  assert.throws(() => decide(combinations[0]), /timeout/);
  assert.throws(() => decide(combinations[0]), /disagrees/);
  assert.equal(decide(combinations[0]), 'large');
  assert.equal(calls, 3);
});

test('Rattle agrees with TypeScript for all 64 inputs', () => {
  const { expected, observed, error } = compare(combinations);
  assert.equal(error, undefined);
  assert.deepEqual(observed, expected);
});

test('records can cross the 1024-byte input buffer', () => {
  const { expected, observed, error } = compare(Array(8).fill(combinations).flat());
  assert.equal(error, undefined);
  assert.deepEqual(observed, expected);
});

test('empty input produces no decisions', () => {
  assert.deepEqual(compare([]), { expected: [], observed: [] });
});

test('unknown flags, incomplete lines and trailing data are rejected', () => {
  for (const input of ['00000x\n', '00000\n', '000000', '0000000\n', '111111\n1']) {
    const result = runWorker(input);
    assert.equal(result.status, 2, JSON.stringify(input));
    assert.equal(result.stdout, input.startsWith('111111\n') ? 'complete\n' : '');
  }
});
