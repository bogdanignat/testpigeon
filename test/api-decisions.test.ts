import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as Http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as HttpRouter from 'effect/http/HttpRouter';
import { selectBackend } from '../src/backend.ts';
import type { Rule } from '../src/core.ts';
import { bundled, runWorker } from '../src/rattle.ts';
import { spec } from '../src/spec.ts';
import type { Access } from '../console/lan.ts';
import type { Run } from '../console/store.ts';

// Offline review models and the demo pack, as test/console.test.ts gives its console.
process.env.MSQA_OFFLINE = '1';
delete process.env.MSQA_PACK;
const { ConsoleState, consoleRoutes, reportRoutes } = await import('../console/http.ts');
const { automationToken } = await import('../console/automation-api.ts');
const { localCases, LOCAL } = await import('../console/local-cases.ts');
const { openStore, pageKind, zoneMatches } = await import('../console/store.ts');
const { reportEndpoint, site } = await import('../console/site.ts');
const { TEST_URL } = await import('../console/views.ts');
const { createAccess } = await import('../console/access.ts');
const { CONSOLE_HOST, LOCAL_HOST, REPORT_HOST, lanGateway, localGateway } = await import('../console/lan.ts');

type Reply = { status: number; headers: Http.IncomingHttpHeaders; body: string };
type Send = { ip?: string; method?: string; headers?: Http.OutgoingHttpHeaders; body?: string };

// node:http, not fetch: Host, Origin and Range go out verbatim and a redirect stays unfollowed.
const send = (port: number, path: string, { ip = '127.0.0.1', method = 'GET', headers = {}, body }: Send = {}) =>
  new Promise<Reply>((resolve, reject) => {
    const length = body === undefined ? {} : { 'content-length': Buffer.byteLength(body) };
    const req = Http.request({ host: ip, port, path, method, agent: false, headers: { host: `${ip}:${port}`, ...headers, ...length } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
const status = async (reply: Promise<Reply>) => (await reply).status;

const serve = async (t: TestContext, handler: Http.RequestListener) => {
  const server = Http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (server.address() as AddressInfo).port;
};

const DEMO = 'cases/demo.yaml';
const EVAL = 'cases/eval/demo.yaml';
const LOCAL_CASE = 'cases/local/console.ts';
const HASH = 'a'.repeat(64);
const run = (id: string, target: string, extra: Partial<Run> = {}): Run => ({ id, title: id, casePath: DEMO, hash: HASH,
  status: 'queued', queuedAt: new Date().toISOString(), verifyDb: true, target, ...extra });

test('45 API decisions: Rattle equals TypeScript on every input', {
  skip: (process.platform !== 'linux' || process.arch !== 'x64') && 'Rattle needs Linux x86-64',
}, () => {
  const rattle = selectBackend('rattle');
  const ts = selectBackend('typescript');
  const keys = (Object.keys(spec) as Rule[]).filter((key) => key.startsWith('api_'));
  assert.equal(keys.length, 45);
  for (const key of keys) {
    const names: readonly string[] = spec[key].names;
    for (let i = 0; i < 2 ** names.length; i++) {
      // Most significant bit first, in the order of names, as bind() encodes the frame.
      const input = Object.fromEntries(names.map((name, bit) => [name, ((i >> (names.length - 1 - bit)) & 1) === 1])) as never;
      assert.equal(rattle.rule(key, input), ts.rule(key, input), `${key} #${i}`);
    }
  }
  // The bundled worker is the one selectBackend('rattle') checked; build/core exists only after make.
  for (const frame of [':\n', ':A\n', ':?\n', ':A01x\n', ':A0000000000000\n']) {
    assert.equal(runWorker(frame, bundled).status, 2, JSON.stringify(frame));
  }
});

test('console and report routes answer every refusal and redirect', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pigeon-api-'));
  const store = openStore(join(dir, 'history.sqlite'));
  const probe = Http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  const report = reportEndpoint(port);

  const queuedId = randomBytes(16).toString('hex');
  const videoRunId = randomBytes(16).toString('hex');
  const film = '0123456789abcdef0123456789abcdef.webm';
  store.enqueue([run(queuedId, TEST_URL)]);
  store.importRun(run(videoRunId, TEST_URL, { status: 'passed', endedAt: new Date().toISOString() }));
  const videoDir = join(dir, 'runs', videoRunId, 'video');
  mkdirSync(videoDir, { recursive: true });
  writeFileSync(join(videoDir, '.complete'), '');
  writeFileSync(join(videoDir, film), Buffer.from('0123456789abcdef'));

  const cases = [...localCases(), { path: DEMO, title: 'Demo', tags: [], hash: HASH, playwright: false },
    { path: EVAL, title: 'Eval', tags: [], hash: 'b'.repeat(64) }];
  const state = ConsoleState.of({ store, dir, port, csrf: randomBytes(32).toString('hex'), key: randomBytes(32),
    roots: [join(dir, 'runs')], cases: () => cases, models: [], targets: [LOCAL] });
  const listen = (host: string, at: number) => NodeHttpServer.layer(() => Http.createServer(), { host, port: at });
  const app = Layer.mergeAll(
    HttpRouter.serve(consoleRoutes, { disableLogger: true }).pipe(Layer.provide(listen('127.0.0.1', port))),
    HttpRouter.serve(reportRoutes, { disableLogger: true }).pipe(Layer.provide(listen(report.ip, report.port))),
  ).pipe(Layer.provide(Layer.effect(ConsoleState, Effect.succeed(state))));
  const fiber = Effect.runFork(Layer.launch(app));
  t.after(async () => {
    await Effect.runPromise(Fiber.interrupt(fiber));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const reportGet = (path: string) => send(report.port, path, { ip: report.ip, headers: { host: report.host } });
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    ready = !!(await Promise.all([send(port, '/cases'), reportGet('/report/x')]).catch(() => undefined));
    if (!ready) await wait(50);
  }
  assert.ok(ready, 'console servers did not start');

  const origin = `http://127.0.0.1:${port}`;
  const stdio = { 'x-midscene-client': 'stdio' };
  const get = (path: string, headers: Http.OutgoingHttpHeaders = {}) => send(port, path, { headers });
  const post = (path: string, fields: Record<string, string | string[]>, headers: Http.OutgoingHttpHeaders = {}) => {
    const body = new URLSearchParams();
    for (const [name, value] of Object.entries({ csrf: state.csrf, ...fields })) for (const one of [value].flat()) body.append(name, one);
    return send(port, path, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: body.toString() });
  };

  await t.test('guard', async () => {
    assert.equal(await status(get('/runs', { host: 'evil.example' })), 403);
    assert.equal(await status(send(port, '/runs', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' })), 403);
    assert.equal(await status(get('/runs')), 200);
  });

  await t.test('pages', async () => {
    const pages: [string, number][] = [['/', 200], ['/dashboard', 200], ['/guide', 200], ['/runs', 200], ['/cases', 200],
      ['/cases?case=cases/missing.yaml', 404], ['/settings', 200], ['/runs/missing', 404], ['/runs/missing/rerun', 404],
      [`/runs/${queuedId}/rerun`, 409]];
    for (const [path, expected] of pages) assert.equal(await status(get(path)), expected, path);
  });

  await t.test('videos and reports', async () => {
    const path = `/runs/${videoRunId}/videos/${film}`;
    assert.equal(await status(get(`/runs/${videoRunId}/videos/missing.webm`)), 404);
    const whole = await get(path);
    assert.equal(whole.status, 200);
    assert.equal(whole.body, '0123456789abcdef');
    const part = await get(path, { range: 'bytes=0-3' });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], 'bytes 0-3/16');
    assert.equal(part.body, '0123');
    assert.equal(await status(get(path, { range: 'bytes=999-1000' })), 416);
    assert.equal(await status(get(`/runs/${videoRunId}/report`)), 404);
    assert.equal(await status(reportGet('/report/missing?expires=1&sig=deadbeef')), 403);
  });

  await t.test('automation', async () => {
    assert.equal(await status(get('/automation')), 404);
    const catalog = await get('/automation', stdio);
    assert.equal(catalog.status, 200);
    assert.ok((JSON.parse(catalog.body) as { cases: { path: string }[] }).cases.some((entry) => entry.path === LOCAL_CASE));
    assert.equal(await status(get('/automation?batchId=bad', stdio)), 400);
    assert.equal(await status(get(`/automation?batchId=${randomUUID()}&offset=-1`, stdio)), 400);
    assert.equal(await status(get(`/automation?batchId=${randomUUID()}`, stdio)), 404);
  });

  await t.test('POST /runs', async () => {
    const local = { casePath: LOCAL_CASE, model: 'auto', target: LOCAL, verifyDb: 'true' };
    assert.equal(await status(send(port, '/runs', { method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: 'x' })), 415);
    assert.equal(await status(post('/runs', { ...local, requestId: randomUUID(), csrf: 'bad' })), 403);
    assert.equal(await status(post('/runs', { ...local, requestId: randomUUID(), extra: '1' })), 400);
    assert.equal(await status(post('/runs', { ...local, requestId: 'nope' })), 400);
    assert.equal(await status(post('/runs', { casePath: DEMO, model: 'auto', target: '', mode: 'full', requestId: randomUUID(),
      csrf: automationToken(state) }, stdio)), 403);
    const requestId = randomUUID();
    assert.equal(await status(post('/runs', { ...local, requestId })), 303);
    assert.equal(await status(post('/runs', { ...local, requestId })), 303, 'identical retry');
    assert.equal(await status(post('/runs', { ...local, requestId, verifyDb: 'false' })), 409, 'conflicting retry');
  });

  await t.test('unblock, archive, cancel, review', async () => {
    assert.equal(await status(post('/runs/unblock', { target: 'nowhere' })), 400);
    assert.equal(await status(post('/runs/unblock', { target: LOCAL })), 303);
    assert.equal(await status(post('/runs/archive', { archiveKey: 'bad' })), 400);
    assert.equal(await status(post('/runs/archive', { archiveKey: 'f'.repeat(64) })), 409);
    assert.equal(await status(post('/runs/cancel', {})), 400);
    assert.equal(await status(post('/runs/cancel', { batchId: randomUUID() })), 409);
    assert.equal(await status(post('/runs/review', { runId: videoRunId, model: 'fable', extra: '1' })), 400);
    assert.equal(await status(post('/runs/review', { model: 'fable' })), 400);
    assert.equal(await status(post('/runs/review', { runId: videoRunId, model: '' })), 400);
    assert.equal(await status(post('/runs/review', { runId: [videoRunId, queuedId], model: 'fable', detail: '1' })), 400);
  });

  await t.test('settings', async () => {
    const reviewers = { intent: 'auto-review', mode: 'on', model: 'fable' };
    assert.equal(await status(post('/settings', reviewers, stdio)), 403);
    assert.equal(await status(post('/settings', { intent: 'bad' })), 400);
    assert.equal(await status(post('/settings', { ...reviewers, mode: 'off' })), 400);
    assert.equal(await status(post('/settings', reviewers)), 303);
    const caseReview = (casePath: string, extra: Record<string, string> = {}, headers: Http.OutgoingHttpHeaders = {}) =>
      post('/settings/case-review', { intent: 'case-review', casePath, mode: 'keep', ...extra }, headers);
    assert.equal(await status(caseReview(DEMO, {}, stdio)), 403);
    assert.equal(await status(caseReview(LOCAL_CASE)), 400);
    assert.equal(await status(caseReview(EVAL)), 400);
    assert.equal(await status(caseReview(DEMO, { back: 'https://evil.example/' })), 400);
  });

  await t.test('cases', async () => {
    assert.equal(await status(post('/cases/group', { casePath: 'cases/missing.yaml', zone: 'Teste' })), 400);
    assert.equal(await status(post('/cases/group', { casePath: DEMO, reset: '2' })), 400);
    assert.equal(await status(post('/cases/group', { casePath: DEMO, reset: '1' })), 303);
    assert.equal(await status(post('/cases/group', { casePath: DEMO, zone: 'Teste', group: 'API' })), 303);
    const note = { casePath: 'cases/missing.yaml', hash: HASH, author: 'QA', body: 'Notă' };
    assert.equal(await status(post('/cases/correction', note, { 'x-midscene-client': 'other' })), 403);
    assert.equal(await status(post('/cases/correction', { casePath: DEMO })), 400);
    assert.equal(await status(post('/cases/correction', note)), 400);
    assert.equal(await status(post('/cases/triage', { casePath: DEMO, status: 'bogus' })), 400);
    assert.equal(await status(post('/cases/triage', { casePath: DEMO, status: 'useless' })), 303);
    assert.equal(await status(post('/cases/triage', { casePath: DEMO, status: 'active' })), 303);
    assert.equal(await status(get('/cases/playwright?case=cases/missing.yaml')), 404);
  });
});

test('access gate issues a code, a session cookie and revokes both', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pigeon-access-'));
  const access = createAccess(dir);
  t.after(() => { access.close(); rmSync(dir, { recursive: true, force: true }); });
  const local = await serve(t, (req, res) => access.local(req, res));
  const visitor = await serve(t, async (req, res) => {
    if (await access.authorize(req, res)) res.end('authorized');
  });
  const localOrigin = { origin: 'http://127.0.0.1:7418' };
  const publicOrigin = { origin: `https://${site.consoleHost}` };

  assert.equal(await status(send(local, '/unknown')), 404);
  assert.equal(await status(send(local, '/connect')), 200);
  assert.equal(await status(send(local, '/connect', { method: 'PUT' })), 405);
  assert.equal(await status(send(local, '/connect', { method: 'POST', headers: { origin: 'https://evil.example' } })), 403);
  const link = await send(local, '/connect', { method: 'POST', headers: localOrigin });
  assert.equal(link.status, 200);
  const [, code = ''] = link.body.split(`https://${site.consoleHost}/connect#`);
  assert.match(code, /^[0-9a-f]{64}$/);

  assert.equal(await status(send(visitor, '/connect')), 200);
  assert.equal(await status(send(visitor, '/connect', { method: 'DELETE' })), 405);
  assert.equal(await status(send(visitor, '/runs')), 401);
  assert.equal(await status(send(visitor, '/connect', { method: 'POST', headers: { origin: 'https://evil.example' }, body: code })), 403);
  assert.equal(await status(send(visitor, '/connect', { method: 'POST', headers: publicOrigin, body: 'zz' })), 403);
  const signed = await send(visitor, '/connect', { method: 'POST', headers: publicOrigin, body: code });
  assert.equal(signed.status, 204);
  const session = /__Host-msqa=([0-9a-f]{64})/.exec(String(signed.headers['set-cookie']))?.[1];
  assert.ok(session, 'missing session cookie');
  const cookie = { cookie: `__Host-msqa=${session}` };
  const runs = await send(visitor, '/runs', { headers: cookie });
  assert.equal(runs.status, 200);
  assert.equal(runs.body, 'authorized');

  assert.equal(await status(send(local, '/connect?revoke=all', { method: 'POST', headers: localOrigin })), 204);
  assert.equal(await status(send(visitor, '/runs', { headers: cookie })), 401);
});

test('local and LAN gateways refuse before access sees the request', async (t) => {
  const calls: string[] = [];
  const access: Access = {
    local(_req, res) { calls.push('local'); res.end('local'); },
    async authorize(_req, res) { calls.push('authorize'); res.end('authorized'); return false; },
  };
  const local = await serve(t, localGateway(access));
  // Port 1 is never reached: no case below forwards to the console.
  const lan = await serve(t, lanGateway(access, 1));

  assert.equal(await status(send(local, '/connect', { headers: { host: 'evil.example' } })), 403);
  assert.equal(await status(send(local, '/other', { headers: { host: LOCAL_HOST } })), 404);
  assert.equal(await status(send(local, '/connect', { method: 'PUT', headers: { host: LOCAL_HOST } })), 405);
  assert.equal((await send(local, '/connect', { headers: { host: LOCAL_HOST } })).body, 'local');
  assert.deepEqual(calls, ['local']);

  const https = { 'x-forwarded-proto': 'https' };
  const consoleHost = { ...https, host: CONSOLE_HOST };
  const reportHost = { ...https, host: REPORT_HOST };
  assert.equal(await status(send(lan, '/runs', { headers: { host: CONSOLE_HOST } })), 403);
  assert.equal(await status(send(lan, '/runs', { headers: { ...https, host: 'evil.example' } })), 403);
  assert.equal(await status(send(lan, '//evil', { headers: consoleHost })), 400);
  assert.equal(await status(send(lan, '/runs', { method: 'POST', headers: consoleHost, body: '' })), 403);
  assert.equal(await status(send(lan, '/report/x', { method: 'POST', headers: { ...reportHost, origin: `https://${REPORT_HOST}` }, body: '' })), 405);
  assert.equal(await status(send(lan, '/other', { headers: reportHost })), 404);
  assert.equal(await status(send(lan, '/runs', { method: 'PUT', headers: consoleHost })), 405);
  assert.deepEqual(calls, ['local']);
  assert.equal((await send(lan, '/runs', { headers: consoleHost })).body, 'authorized');
  assert.deepEqual(calls, ['local', 'authorize']);
});

test('history filters: page kind, zones and active media counts', (t) => {
  for (const [filters, kind] of [[{ case: 'cases/eval/x.yaml' }, 'eval'], [{ case: DEMO }, 'browser'], [{ kind: 'eval' }, 'eval'],
    [{ kind: 'browser' }, 'browser'], [{ zone: 'Chat' }, 'eval'], [{ zone: 'Evaluri' }, 'eval'], [{}, 'browser']] as const) {
    assert.equal(pageKind(filters), kind, JSON.stringify(filters));
  }
  assert.equal(zoneMatches(false, undefined, 'Teste'), true);
  assert.equal(zoneMatches(false, 'Teste', 'Teste'), true);
  assert.equal(zoneMatches(true, 'Evaluri', 'Chat'), true);
  assert.equal(zoneMatches(false, 'Evaluri', 'Chat'), false);

  const store = openStore(':memory:');
  t.after(() => store.close());
  store.enqueue([run('running', 'a'), run('queued', 'b')]);
  assert.equal(store.claim('a')?.id, 'running');
  store.importRun(run('passed', 'c', { status: 'passed', endedAt: new Date().toISOString() }));
  for (const id of ['queued', 'running', 'passed']) store.setRunMedia(id, { screenshotCount: 1, firstScreenshot: 'shot.png', hasVideo: true });
  const active = store.listRuns({ status: 'active' });
  assert.deepEqual([active.video, active.photo], [2, 2]);
  const passed = store.listRuns({ status: 'passed' });
  assert.deepEqual([passed.video, passed.photo], [1, 1]);
});
