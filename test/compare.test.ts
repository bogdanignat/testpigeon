import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, runWorker } from '../src/rattle.ts';
import { combinations } from '../src/cases.ts';
import { evaluate } from '../src/core.ts';
import { portable } from '../src/portable.ts';

test('rebuilt worker matches every exported core decision', () => {
  assert.deepEqual(evaluate(), portable);
});

test('rule frames reject missing or extra arguments and unknown tags', () => {
  for (const input of ['A11111\n', 'A1111111\n', 'A11111x\n', 'A111111', '?11\n', '\x0011\n']) {
    assert.equal(runWorker(input).status, 2, JSON.stringify(input));
  }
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
