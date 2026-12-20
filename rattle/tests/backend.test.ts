import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectBackend } from '../../src/backend.ts';
import { combinations } from '../../src/cases.ts';
import { nextStage, type Facts } from '../../src/stage.ts';

const never = (): never => { throw new Error('native process attempted'); };
for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'arm64'], ['linux', 'ia32']]) {
  test(platform + '/' + arch + ' only uses TypeScript', () => {
    const engine = selectBackend('auto', platform, arch, never);
    assert.equal(engine.name, 'TypeScript');
    assert.deepEqual(combinations.map(engine.decide), combinations.map(nextStage));
    assert.throws(() => selectBackend('rattle', platform, arch, never), /Linux x86-64/);
  });
}

test('Linux x64 probes all inputs before selecting Rattle, then uses it for real decisions', () => {
  const frames: string[] = [];
  const calls: number[] = [];
  const engine = selectBackend('auto', 'linux', 'x64', (batch: Facts[]) => {
    calls.push(batch.length);
    return { expected: batch.map(nextStage), observed: batch.map(nextStage) };
  }, () => frame => {
    frames.push(frame);
    if (frame.startsWith('[')) return '2';
    if (frame.startsWith('{')) return '2,1';
    if (frame.startsWith('#')) return '0,0,0,0';
    if (frame === 'A111111\n') return '3';
    if (frame === 'R111000\n') return '0';
    throw Error('worker stopped');
  });
  assert.equal(engine.name, 'Rattle');
  assert.equal(engine.decide(combinations[63]), 'complete');
  assert.deepEqual(calls, [64]);
  assert.equal(engine.rule('claim', { queued: true, auto: true, local: true, matches: false,
    running: false, blocked: false }), 'no');
  assert.deepEqual(frames.slice(3), ['A111111\n', 'R111000\n']);
  assert.throws(() => engine.decide(combinations[0]), /worker stopped/);
  assert.equal(selectBackend('typescript', 'linux', 'x64', never).name, 'TypeScript');
  assert.throws(() => selectBackend('typo', 'linux', 'x64', never), /TESTPIGEON_ENGINE/);
});

test('missing sandbox only permits fallback at startup in auto mode', () => {
  const missing = () => ({ expected: [], observed: null, error: 'no bwrap', unavailable: true });
  const result = selectBackend('auto', 'linux', 'x64', missing);
  assert.equal(result.name, 'TypeScript');
  assert.equal(result.reason, 'no bwrap');
  assert.throws(() => selectBackend('rattle', 'linux', 'x64', missing), /no bwrap/);
  assert.throws(() => selectBackend('auto', 'linux', 'x64', () => ({
    expected: ['large'], observed: ['complete'],
  })), /disagrees/);
  assert.throws(() => selectBackend('auto', 'linux', 'x64', () => ({
    expected: [], observed: null, error: 'invalid output',
  })), /invalid output/);
  const good = (batch: Facts[]) => ({ expected: batch.map(nextStage), observed: batch.map(nextStage) });
  assert.throws(() => selectBackend('auto', 'linux', 'x64', good, () => {
    throw Error('worker stopped');
  }), /worker stopped/);
  assert.throws(() => selectBackend('auto', 'linux', 'x64', good, () => () => 'invalid'), /coordinator failed/);
});
