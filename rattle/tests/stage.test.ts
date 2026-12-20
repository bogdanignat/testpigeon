import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, nextStage } from '../../src/stage.ts';
import { combinations } from '../../src/cases.ts';

test('all flag combinations have distinct records in protocol order', () => {
  for (const [i, facts] of combinations.entries()) {
    assert.equal(encode(facts), i.toString(2).padStart(6, '0') + '\n');
  }
  // @ts-expect-error A caller outside TypeScript may pass a string.
  assert.throws(() => encode({ ...combinations[0], needsReplay: 'false' }), TypeError);
});

test('each stage blocks later successes until it passes in order', () => {
  const passed = combinations[63];
  assert.equal(nextStage({ ...passed, largePassed: false }), 'large');
  assert.equal(nextStage({ ...passed, smallPassed: false }), 'small');
  assert.equal(nextStage({ ...passed, smallAfterLarge: false }), 'small');
  assert.equal(nextStage({ ...passed, replayPassed: false }), 'playwright');
  assert.equal(nextStage({ ...passed, replayAfterSmall: false }), 'playwright');
  assert.equal(nextStage(passed), 'complete');
});

test('visual cases finish with the small model', () => {
  assert.equal(nextStage({ ...combinations[63], replayPassed: false, needsReplay: false }), 'complete');
});
