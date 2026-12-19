import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { selectBackend } from '../src/backend.ts';

for (const mode of ['auto', 'typescript']) {
  test('clean console with ' + mode, { timeout: 60000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'pigeon-test-'));
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    assert.ok(address && typeof address !== 'string');
    socket.close();
    await once(socket, 'close');
    const port = String(address.port);
    const base = 'http://127.0.0.1:' + port;
    const engine = selectBackend(mode);
    const child = spawn(process.execPath, ['--import', 'tsx', 'console/main.ts'], {
      env: { ...process.env, MSQA_PORT: port, MSQA_DIR: dir, MSQA_LAN: '0',
        MSQA_OFFLINE: '1', MSQA_PACK: undefined, MSQA_LEGACY_REPORTS: undefined, TESTPIGEON_ENGINE: mode },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stderr.on('data', data => { logs += data; });
    child.stdout.on('data', data => { logs += data; });
    t.after(async () => {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, 'exit');
        child.kill('SIGTERM');
        await done;
      }
      rmSync(dir, { recursive: true, force: true });
    });
    let response: Response | undefined;
    for (let i = 0; i < 150 && child.exitCode === null; i++) {
      response = await fetch(base + '/cases').catch(() => undefined);
      if (response) break;
      await wait(100);
    }
    assert.equal(response?.status, 200, logs);
    const page = await response!.text();
    assert.ok(page.includes('Etape ' + engine.name), 'incorrect stage engine');
    assert.ok(page.includes('cases/local/console.ts'), 'demo missing');
    assert.ok(logs.includes('stage engine ' + engine.name));
    t.diagnostic('Active engine: ' + engine.name);
    if (!process.env.TESTPIGEON_BROWSER_TEST) return;

    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const tab = await browser.newPage();
      tab.setDefaultTimeout(10000);
      await tab.goto(base + '/cases');
      const submitted = tab.waitForResponse(r => r.url() === base + '/runs' && r.request().method() === 'POST');
      await tab.locator('tr[data-path="cases/local/console.ts"] [data-case-run]').click();
      assert.equal((await submitted).status(), 303);
      const db = new DatabaseSync(join(dir, 'history.sqlite'), { readOnly: true });
      try {
        const read = db.prepare('select data from runs');
        let run;
        for (let i = 0; i < 220; i++) {
          const row = read.get();
          run = row && JSON.parse(String(row.data));
          if (run && !['queued', 'running'].includes(run.status)) break;
          await wait(100);
        }
        assert.equal(run?.status, 'passed', run?.error ?? logs);
        assert.equal(run.steps.length, 3);
        assert.ok(run.steps.every((s: { status: string }) => s.status === 'passed'));
        assert.equal(logs.includes('Rattle served the first stage decision'), engine.name === 'Rattle');
        t.diagnostic('Demo passed: 3/3 browser checks');
        if (mode === 'auto') {
          execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
            import assert from 'node:assert/strict';
            import * as Effect from 'effect/Effect';
            import { listCases, startBatch, batchStatus } from './console/mcp-client.ts';
            const info = await Effect.runPromise(listCases({}));
            assert.equal(info.targetAvailable, true);
            const batch = await Effect.runPromise(startBatch({
              cases: ['cases/local/console.ts'], requestId: info.requestId, engine: 'playwright'
            }));
            assert.equal(new URL(batch.url).origin, 'http://127.0.0.1:' + process.env.MSQA_PORT);
            for (let i = 0; i < 80; i++) {
              const status = await Effect.runPromise(batchStatus({ batchId: batch.batchId }));
              if (status.done) {
                assert.equal(status.counts.passed, 1);
                break;
              }
              assert.ok(i < 79, 'local batch timed out');
              await new Promise(resolve => setTimeout(resolve, 250));
            }
          `], { env: { ...process.env, MSQA_PORT: port, MSQA_LAN: '0', MSQA_PACK: undefined, MSQA_OFFLINE: '1' },
            timeout: 30000, stdio: 'pipe' });
          t.diagnostic('Local MCP client launched the demo and read the passing result');
        }
      } finally { db.close(); }
    } finally { await browser.close(); }
  });
}
