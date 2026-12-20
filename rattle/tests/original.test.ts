import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Facts } from '../../src/stage.ts';
import { compare } from '../../src/rattle.ts';
import { combinations } from '../../src/cases.ts';

// Optional cross-check against the host checkout. No DB, models, scenarios or credentials.
const root = process.env.TESTPIGEON_REFERENCE;
if (!root || process.env.MSQA_OFFLINE !== '1') {
  throw new Error('Set TESTPIGEON_REFERENCE and MSQA_OFFLINE=1 for the original console');
}
const { scenarioState } = await import(pathToFileURL(resolve(root, 'console/store.ts')).href);

const at = (second: number) => new Date(second * 1000).toISOString();
const entry = { path: 'cases/demo.yaml', hash: 'a'.repeat(64) };

function history(f: Facts) {
  function run(id: string, success: boolean, start: number, end: number) {
    return { id, title: id, casePath: entry.path, hash: entry.hash,
      status: success ? 'passed' : 'failed', queuedAt: at(start), startedAt: at(start), endedAt: at(end) };
  }
  const large = 'sub/gpt-6-astra';
  const small = 'sub/gpt-5.6-luna';
  return [
    { ...run('replay', f.replayPassed, f.replayAfterSmall ? 4 : 3, 5), engine: 'playwright', verifyDb: true },
    { ...run('small', f.smallPassed, f.smallAfterLarge ? 2 : 1, 4), stage: 'small', model: small, actualModel: small },
    { ...run('large', f.largePassed, 0, 2), stage: 'large', model: large, actualModel: large },
  ];
}

test('both implementations match scenarioState on all 64 synthetic histories', () => {
  const { expected, observed, error } = compare(combinations);
  assert.equal(error, undefined);
  assert.ok(observed);
  for (const [index, facts] of combinations.entries()) {
    const original = scenarioState({ ...entry, playwright: facts.needsReplay }, history(facts));
    assert.equal(expected[index], original.next, JSON.stringify(facts));
    assert.equal(observed[index], original.next, JSON.stringify(facts));
  }
});
