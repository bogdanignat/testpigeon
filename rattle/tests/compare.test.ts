import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, runWorker } from '../../src/rattle.ts';
import { combinations } from '../../src/cases.ts';
import { evaluate } from '../../src/core.ts';
import { portable } from '../../src/portable.ts';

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

test('rejects broken, nested and incomplete coordinator requests', () => {
  for (const input of ['[\n', '[\n[\n', '[\n:110000\n]\n', '#\n%2\n', '#\n;00\n%0\n', '{\n:110010x\n}\n', '}\n']) {
    assert.equal(runWorker(input).status, 2, JSON.stringify(input));
  }
});

test('native scans match portable scans across requests and buffer boundaries', async () => {
  const { selectBackend } = await import('../../src/backend.ts');
  const native = selectBackend('rattle');
  const fallback = selectBackend('typescript');
  const base = { queued: true, auto: true, matches: false, local: false, running: false, blocked: false,
    queuedAt: '2026-01-02T00:00:00.000Z', row: 5 };
  const earlier = { ...base, queuedAt: '2026-01-01T00:00:00.000Z' };
  const rows = [...Array(400).fill(base), { ...earlier, blocked: true }, { ...earlier, local: true },
    { ...earlier, running: true }, earlier, { ...earlier, row: 2 }];
  assert.equal(native.pick(rows), 404);
  assert.equal(native.pick(rows), fallback.pick(rows));
  assert.equal(native.pick([]), -1);
  assert.equal(native.pick([{ ...earlier, auto: false, matches: true, local: true }]), 0);

  const large = { same_case: true, same_hash: true, recording: false, replay: false, plain: true,
    large: true, small: false, passed: true, model: true, actual: true, largeModel: true, smallModel: false,
    triage: false, accepted: false, stage: true, verified: true, start: -10, end: 0 };
  const small = { ...large, large: false, small: true, largeModel: false, smallModel: true, start: 0, end: 2 };
  const replay = { ...small, replay: true, plain: false, model: false, stage: false, small: false, start: 2, end: 5 };
  for (const history of [[replay, small, large], [{ ...small, start: -1 }, small, large],
    [{ ...large, passed: false }, small, large], [{ ...large, end: NaN }, small],
    [...Array(200).fill({ ...large, recording: true }), small, large], []]) {
    for (const required of [true, false]) {
      assert.deepEqual(native.qualify(history, required), fallback.qualify(history, required));
    }
  }
  for (const status of ['confirmed', 'queued', 'running', 'disputed', 'unclear', 'error']) {
    const latest = new Map([['a', { status }], ['b', { status: 'confirmed' }]]);
    for (const ids of [[], ['a'], ['b', 'missing'], ['a', 'b']]) {
      assert.deepEqual(native.assess(latest, ids), fallback.assess(latest, ids));
    }
  }
  assert.deepEqual(native.assess(new Map(), []), { state: 'none', answers: 0 });
});
