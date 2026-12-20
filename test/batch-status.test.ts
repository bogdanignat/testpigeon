import assert from 'node:assert/strict';
import test from 'node:test';
import { automationResponse } from '../console/automation-api.ts';
import { selectBackend } from '../src/backend.ts';
import { streams } from '../src/streams.ts';
import type { BatchRow } from '../src/streams.ts';

const auto = selectBackend('auto');
const portable = selectBackend('typescript');
type Variant = readonly [readonly string[], ReadonlyArray<readonly [string, string]>, boolean?, boolean?];
const row = (status: BatchRow['status'], [mandatory, latest, blocked = false, unavailable = false]: Variant = [[], []]): BatchRow => ({
  status, blocked, unavailable, mandatory, latest: new Map(latest.map(([m, s]) => [m, { status: s }])),
});

const statuses: BatchRow['status'][] = ['queued', 'running', 'passed', 'failed', 'error', 'interrupted'];
const variants: readonly Variant[] = [
  [[], []], [[], [], false, true], [['m1'], [], true], [['m1', 'm2'], [], false, true],
  [['m1'], [['m1', 'queued']], true], [['m1'], [['m1', 'running']], false, true],
  [['m1'], [['m1', 'confirmed']]], [['m1', 'm2'], [['m1', 'confirmed']]],
  [['m1', 'm1'], [['m1', 'confirmed']], true, true], [['m1', 'm1', 'm2'], [['m1', 'confirmed']]],
  [['m1'], [['m1', 'confirmed'], ['extra-1', 'disputed']]], [[], [['extra-1', 'unclear'], ['extra-2', 'error']]],
  [['m1'], [['m1', 'disputed']], true], [['m1'], [['m1', 'unclear']], true], [['m1'], [['m1', 'error']], true],
  [['m1', 'm2'], [['m1', 'confirmed'], ['m2', 'disputed']]],
  [['m1', 'm2', 'm2'], [['m1', 'queued'], ['m2', 'running'], ['extra', 'confirmed']]],
  [['m1', 'm2'], [['m1', 'confirmed'], ['m2', 'confirmed']]],
  [['m1'], [['m1', 'confirmed'], ['extra-a', 'error'], ['extra-b', 'disputed']]],
  [['m1'], [['m1', 'confirmed'], ['extra', 'running']], false, true],
  [['m1'], [['m1', 'disputed'], ['extra', 'unclear']], true],
];
const mixedBatch = statuses.flatMap((status) => variants.map((variant) => row(status, variant)));

function queryAutomation(runs: unknown[], isBlocked = false) {
  const state = { port: 7427, cases: () => [], store: { batch: () => runs, reviews: () => new Map(), isBlocked: () => isBlocked } } as unknown as Parameters<typeof automationResponse>[0];
  const r = automationResponse(state, new URL(`http://localhost/automation?batchId=${'a'.repeat(36)}`));
  assert.equal(r.body._tag, 'Uint8Array');
  if (r.body._tag !== 'Uint8Array') throw Error();
  return JSON.parse(new TextDecoder().decode(r.body.body));
}

test('auto and typescript backends agree on mixed batches across offsets', () => {
  const failureIndexes = mixedBatch.flatMap(({ status }, i) => ['failed', 'error', 'interrupted'].includes(status) ? [i] : []);
  for (const offset of [0, 1, 20, 21, 43, 44, 60, Number.MAX_SAFE_INTEGER]) {
    const a = auto.summarize(mixedBatch, offset);
    assert.deepEqual(a, portable.summarize(mixedBatch, offset));
    assert.deepEqual(a.page.map((e) => e.index), failureIndexes.slice(offset, offset + 20));
    assert.equal(a.more, offset + 20 < failureIndexes.length);
  }
});

test('paginates 41 failed rows without reviews or mandatory models', () => {
  const rows = Array.from({ length: 41 }, () => row('failed'));
  for (const [offset, len, more] of [[20, 20, true], [40, 1, false]] as const) {
    const a = auto.summarize(rows, offset);
    assert.deepEqual(a, portable.summarize(rows, offset));
    assert.equal(a.counts.failed, 41); assert.equal(a.more, more);
    assert.deepEqual(a.page.map((e) => e.index), Array.from({ length: len }, (_, i) => offset + i));
    for (const e of a.page) {
      assert.equal(e.required, false); assert.equal(e.answers, 0); assert.equal(typeof e.review, 'string');
    }
  }
});

test('handles empty batches, invalid offsets, and malformed native responses', () => {
  for (const offset of [0, 20, Number.MAX_SAFE_INTEGER]) {
    const a = auto.summarize([], offset);
    assert.deepEqual(a, portable.summarize([], offset));
    assert.deepEqual(a.page, []); assert.equal(a.more, false);
  }
  for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => auto.summarize(mixedBatch, offset));
    assert.throws(() => portable.summarize(mixedBatch, offset));
  }
  const sample = [row('failed', [['m1'], [['m1', 'disputed']]]), row('passed', [['m1'], [['m1', 'confirmed']]])];
  assert.throws(() => streams(portable.rule, () => 'bad').summarize(sample, 0));
});

test('automationResponse handles unverified stopped runs and unavailable queued runs', () => {
  const json = queryAutomation([
    { casePath: 'case.yaml', id: 'a', status: 'failed', requiredReviewModels: ['m'] },
    { casePath: 'case.yaml', id: 'b', status: 'interrupted', requiredReviewModels: ['m'] },
  ]);
  assert.equal(json.done, true); assert.equal(json.stoppedUnverified, true); assert.equal(json.unverified, 1);
  assert.equal(json.failures[0].answers, 0);
  assert.equal('answers' in json.failures[1], false); assert.equal('requiredReviewModels' in json.failures[1], false);
  const blocked = queryAutomation([{ casePath: 'case.yaml', id: 'q', status: 'queued' }], true);
  assert.equal(blocked.blocked, true); assert.equal(blocked.done, false);
});
