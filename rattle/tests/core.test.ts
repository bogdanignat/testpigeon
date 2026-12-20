import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backend, rule } from '../../src/backend.ts';
import { decode, rules } from '../../src/core.ts';
import { portable } from '../../src/portable.ts';
import type { Run } from '../../console/store.ts';

process.env.MSQA_OFFLINE = '1';
const { openStore, scenarioState, reviewState } = await import('../../console/store.ts');
const { LOCAL } = await import('../../console/local-cases.ts');
const entry = { path: 'cases/demo.yaml', hash: 'a'.repeat(64), playwright: true };
const run = (id: string): Run => ({ id, title: id, casePath: entry.path, hash: entry.hash,
  status: 'queued', queuedAt: new Date().toISOString(), verifyDb: true });
const full = (id: string): Run => ({ ...run(id), stage: 'large', mode: 'full', model: 'claude-opus-5-5',
  chain: { smallModel: 'sub/gpt-5.6-luna', playwright: true } });
const pass = (row: Run): Run => ({ ...row, status: 'passed', actualModel: row.model, endedAt: new Date().toISOString() });

test('strict framing and typed facts', t => {
  const wire = rules.map(key => portable[key]).join('').split('').join('\n') + '\n';
  t.diagnostic(backend().name + ' ' + rules.length + ' rules, ' + wire.length / 2 + ' answers');
  assert.deepEqual(decode(wire), portable);
  for (const bad of [wire.slice(0, -1), wire.slice(2), '9' + wire.slice(1), wire + '0\n']) assert.throws(() => decode(bad));
  // @ts-expect-error Missing required evidence must never default to false.
  assert.throws(() => rule('exception', {}), /boolean/);
});

test('full chain advances once per proved stage, including DB replay', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  assert.throws(() => store.enqueue([{ ...run('early'), engine: 'playwright' }]), /before Playwright/);
  assert.throws(() => store.enqueue([{ ...full('bad'), verifyDb: false }]), /checks the database/);
  store.enqueue([full('first')]);
  assert.throws(() => store.enqueue([run('overlap')]), /active run/);
  const a = store.claim('target')!;
  assert.equal(a.stage, 'large');
  store.finish(pass(a));
  store.finish(pass(a));
  assert.equal(store.list().length, 2);
  const b = store.claim('target')!;
  assert.equal(b.stage, 'small');
  store.finish(pass(b));
  const c = store.claim('target')!;
  assert.equal(c.engine, 'playwright');
  assert.equal(c.verifyDb, true);
  store.finish(pass(c));
  assert.equal(store.claim('target'), undefined);
  const rows = store.list();
  assert.equal(scenarioState(entry, rows).complete, true);
  assert.equal(scenarioState(entry, [{ ...pass(c), verifyDb: false }, ...rows]).next, 'playwright');
  assert.equal(scenarioState(entry, [{ ...pass(a), actualModel: 'wrong' }, ...rows]).next, 'large');
  assert.equal(scenarioState(entry, [{ ...pass(a), status: 'failed', recording: true }, ...rows]).complete, true);
  assert.equal(scenarioState({ ...entry, hash: 'b'.repeat(64) }, rows).next, 'large');
});

test('cancellation stops a late success and leaves no child', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([full('late')]);
  const active = store.claim('target')!;
  assert.equal(store.cancel('late'), 1);
  assert.equal(store.cancel('late'), 0);
  store.finish(pass(active));
  assert.equal(store.list().length, 1);
  assert.equal(store.claim('target'), undefined);
});

test('auto never occupies the local target, blocked targets wait, archive is atomic', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([run('a'), run('b'), run('c')]);
  assert.equal(store.claim(LOCAL), undefined);
  const a = store.claim('target')!;
  assert.equal(a.id, 'a');
  assert.equal(store.claim('target'), undefined);
  store.finish({ ...a, status: 'error', blocked: true });
  assert.equal(store.archiveIds(['a']), 0);
  assert.equal(store.claim('target'), undefined);
  store.unblock('target', 'wrong');
  assert.equal(store.claim('target'), undefined);
  store.unblock('target', 'a');
  assert.equal(store.claim('target')!.id, 'b');
  assert.equal(store.archiveIds(['a', 'b']), 0);
  assert.equal(store.cancel('c'), 1);
  assert.equal(store.get('c')?.status, 'interrupted');
  assert.equal(store.archiveIds(['a', 'c']), 2);
  assert.deepEqual(store.listCurrent().map(r => r.id), ['b']);
});

test('mandatory review retries only once, preserving the original error', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.setAutoReviewModels(['fable']);
  store.enqueue([run('review')]);
  store.finish({ ...store.claim('target')!, status: 'failed' });
  const state = () => reviewState(store.reviews(['review']).get('review')!, ['fable']);
  assert.equal(state(), 'pending');
  for (let n = 0; n < 2; n++) store.finishReview(store.claimReview()!.id, 'error', 'offline');
  assert.equal(store.claimReview(), undefined);
  assert.equal(store.reviews(['review']).get('review')!.length, 2);
  assert.equal(state(), 'attention');
});

test('a later insert with an earlier timestamp wins, ties use insertion order', t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue(['later', 'first', 'second'].map(id => ({
    ...run(id), queuedAt: id === 'later' ? '2026-01-02T00:00:00Z' : '2026-01-01T00:00:00Z',
  })));
  for (const id of ['first', 'second', 'later']) {
    const claimed = store.claim('target')!;
    assert.equal(claimed.id, id);
    store.finish(pass(claimed));
  }
  assert.equal(store.claim('target'), undefined);
});
