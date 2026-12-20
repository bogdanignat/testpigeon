import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK_PR = fileURLToPath(new URL('../scripts/check-pr.mjs', import.meta.url));

// Izolează Git de configurările globale/de sistem și de prompturi interactive.
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: '0',
};

let rootDir;
let repoDir;
let baseSha;

function git(args) {
  return execFileSync('git', args, {
    cwd: repoDir,
    env: gitEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeFiles(files) {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(repoDir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
}

function resetTo(sha) {
  git(['checkout', '--detach', sha]);
}

function commitFrom(parentSha, files, message) {
  resetTo(parentSha);
  writeFiles(files);
  git(['add', '-A']);
  git(['commit', '-m', message]);
  return git(['rev-parse', 'HEAD']).trim();
}

function runCheck(args) {
  return spawnSync(process.execPath, [CHECK_PR, ...args], {
    cwd: repoDir,
    env: gitEnv,
    encoding: 'utf8',
  });
}

before(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'check-pr-test-'));
  repoDir = join(rootDir, 'repo');
  const hooksDir = join(rootDir, 'hooks');
  mkdirSync(repoDir);
  mkdirSync(hooksDir);

  // Inițializează un repo temporar cu identitate fictivă și fără hook-uri.
  git(['init']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'core.hooksPath', hooksDir]);

  writeFiles({
    'rattle/rules/base.rule': 'regula initiala\n',
    'rattle/tests/base.test': 'test initial\n',
    'src/app.js': 'export const ok = true;\n',
  });
  git(['add', '-A']);
  git(['commit', '-m', 'Commit initial']);
  baseSha = git(['rev-parse', 'HEAD']).trim();
});

after(() => {
  if (rootDir) {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('acceptă PR de implementare', () => {
  const headSha = commitFrom(baseSha, { 'src/app.js': 'export const ok = false;\n' }, 'Implementare');
  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'implementation\n');
  assert.equal(res.stderr, '');
});

test('acceptă reguli și teste împreună', () => {
  const headSha = commitFrom(
    baseSha,
    {
      'rattle/rules/new.rule': 'regula noua\n',
      'rattle/tests/new.test': 'test nou\n',
    },
    'Reguli si teste',
  );
  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'rules\n');
  assert.equal(res.stderr, '');
});

test('respinge modificarea doar în reguli', () => {
  const headSha = commitFrom(baseSha, { 'rattle/rules/only.rule': 'doar regula\n' }, 'Doar reguli');
  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /rattle\/rules și rattle\/tests/);
});

test('respinge modificarea doar în teste', () => {
  const headSha = commitFrom(baseSha, { 'rattle/tests/only.test': 'doar test\n' }, 'Doar teste');
  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /rattle\/rules și rattle\/tests/);
});

test('respinge amestecul de reguli și teste cu cod', () => {
  const headSha = commitFrom(
    baseSha,
    {
      'rattle/rules/mix.rule': 'regula\n',
      'rattle/tests/mix.test': 'test\n',
      'src/app.js': 'export const mixed = true;\n',
    },
    'Amestec cu cod',
  );
  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /poate modifica doar/);
});

test('respinge redenumirea din director protejat', () => {
  resetTo(baseSha);
  git(['mv', 'rattle/rules/base.rule', 'src/moved.rule']);
  git(['commit', '-m', 'Redenumire din director protejat']);
  const headSha = git(['rev-parse', 'HEAD']).trim();

  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /rattle\/rules și rattle\/tests/);
});

test('permite directoare cu prefix asemănător', () => {
  const headSha = commitFrom(
    baseSha,
    {
      'rattle/rules-extra/info.txt': 'prefix similar\n',
      'rattle/tests-extra/info.txt': 'prefix similar\n',
    },
    'Prefix asemanator',
  );
  const res = runCheck([baseSha, headSha]);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'implementation\n');
  assert.equal(res.stderr, '');
});

test('respinge SHA lipsă sau invalid', () => {
  for (const args of [[], [baseSha], ['abc123', baseSha], ['g'.repeat(40), baseSha]]) {
    const res = runCheck(args);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, args.length === 2 ? /SHA-uri hex complete/ : /Utilizare:/);
  }
});

test('respinge commit inexistent', () => {
  const missingSha = '0'.repeat(baseSha.length);
  const res = runCheck([baseSha, missingSha]);
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /Eroare Git:/);
});

test('ignoră modificările apărute separat pe ramura de bază', () => {
  const advancedBaseSha = commitFrom(
    baseSha,
    { 'rattle/rules/base-only.rule': 'doar pe baza\n' },
    'Avans separat al bazei',
  );
  const headSha = commitFrom(
    baseSha,
    { 'src/feature.js': 'export const feature = 1;\n' },
    'Modificare de implementare',
  );

  const res = runCheck([advancedBaseSha, headSha]);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'implementation\n');
  assert.equal(res.stderr, '');
});
