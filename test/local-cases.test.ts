import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Page } from 'playwright';
import type { Run } from '../console/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'pigeon-local-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const tmp = join(dir, 'tmp');
mkdirSync(tmp);

const url = (path: string) => pathToFileURL(join(import.meta.dirname, '..', path)).href;
const writePack = (name: string, localTests: string) => {
  const pack = join(dir, name);
  mkdirSync(pack);
  writeFileSync(join(pack, 'midscene.config.ts'), `export * from '${url('packs/demo/midscene.config.ts')}';
export { default } from '${url('packs/demo/midscene.config.ts')}';
export const localTests = [${localTests}];
`);
  return pack;
};
const SIZE = '{ width: 320, height: 240 }';
const pack = writePack('pack', `
  { slug: 'plain', title: 'Fără dovezi', run: (page, step) => step('Pas', async () => {}) },
  { slug: 'evidence', title: 'Cu dovezi', tags: ['zona:Ambra', 'grup:Frontend'], async run(page, step, ctx) {
    const { currentLocalRun } = await import('${url('console/local-cases.ts')}');
    await step('Captură', async () => {
      if (currentLocalRun() !== ctx) throw new Error('context pierdut');
      await page.setContent('<h1>Acasă</h1>');
      await ctx.saveScreenshot(page, 'Acasă', { fullPage: true });
      await page.setContent('<h1>Coș</h1>');
      currentLocalRun().attachScreenshot(await page.screenshot(), 'Coș');
    });
    await step('Film', async () => {
      const title = await ctx.recordVideo(${SIZE}, async film => {
        await film.setContent('<title>Film</title><h1>Film</h1>');
        await film.waitForTimeout(200);
        return film.title();
      });
      if (title !== 'Film') throw new Error('rezultat pierdut');
    });
  } },
  { slug: 'broken', title: 'Pică cu dovezi', tags: ['zona:Ambra', 'grup:Backend'], async run(page, step, ctx) {
    await step('Pică', async () => {
      await ctx.saveScreenshot(page, 'Înainte');
      await ctx.recordVideo(${SIZE}, async film => { await film.waitForTimeout(200); throw new Error('buton lipsă'); });
    });
  } },
  { slug: 'slow', title: 'Expiră', timeoutMs: 4000, async run(page, step, ctx) {
    await step('Așteaptă', () => ctx.recordVideo(${SIZE}, async film => {
      globalThis.recorded = film;
      await film.waitForTimeout(60000);
    }));
  } },
  { slug: 'lost-video', title: 'Pierde filmul', async run(page, step, ctx) {
    ctx.attachVideo = () => { throw new Error('copiere eșuată'); };
    const errors = [];
    for (const film of [async () => { throw new Error('buton lipsă'); }, async () => {}])
      await ctx.recordVideo(${SIZE}, film).catch(error => errors.push(error.message));
    await step('Erori', async () => { throw new Error(errors.join(' | ')); });
  } },
`);
process.env.MSQA_OFFLINE = '1';
process.env.MSQA_PACK = pack;
process.env.TMPDIR = tmp;

const { currentLocalRun, localCases, LOCAL } = await import('../console/local-cases.ts');
const { placement } = await import('../console/categories.ts');
const { execute } = await import('../console/runner.ts');
const { openScreenshot, openVideo, runArtifacts, screenshotMeta, videos } = await import('../console/screenshots.ts');
const { openStore } = await import('../console/store.ts');
const { render } = await import('../console/views.ts');

const roots = [join(dir, 'runs'), join(dir, 'midscene_run', 'report')];
const entry = (slug: string) => localCases().find(item => item.path === `cases/local/${slug}.ts`)!;
const queued = (slug: string, id: string = randomUUID()): Run => ({ id, title: slug, casePath: entry(slug).path, hash: entry(slug).hash,
  status: 'queued', queuedAt: new Date().toISOString(), target: LOCAL, engine: 'playwright', verifyDb: true });
const start = (run: Run) => execute(run, dir, new AbortController().signal);
const load = (pack: string, env: Record<string, string>, then = '') => spawnSync(process.execPath,
  ['--input-type=module', '-e', `const { localCases } = await import('${url('console/local-cases.ts')}');${then}`],
  { env: { ...process.env, MSQA_PACK: pack, ...env }, encoding: 'utf8' });
const leftovers = () => readdirSync(tmp).filter(name => name.startsWith('msqa-'));

const assertVideo = (run: Run) => {
  const films = videos(roots, run);
  assert.equal(films.length, 1);
  assert.match(films[0].file, /^[0-9a-f]{32}\.webm$/);
  const video = openVideo(roots, run, films[0].file);
  assert.ok(video && video.size > 0);
  closeSync(video.fd);
};

test('tags place a local case; without tags it stays in Local', () => {
  assert.deepEqual(placement(entry('evidence')), { zone: 'Ambra', group: 'Frontend' });
  assert.deepEqual(entry('plain').tags, ['zona:Local']);
  assert.deepEqual(placement(entry('plain')), { zone: 'Local', group: '' });
});

test('tags without a zone fall back to Local, invalid ones fail the load', { timeout: 60000 }, () => {
  const tagged = writePack('tagged', `{ slug: 'tagged', title: 'Etichete', tags: JSON.parse(process.env.TAGS), run: async () => {} }`);
  const place = (tags: unknown) => load(tagged, { TAGS: JSON.stringify(tags) }, `
    const { placement } = await import('${url('console/categories.ts')}');
    console.log(JSON.stringify(placement(localCases()[0])));`);
  for (const [tags, group] of [[[], ''], [['grup:Frontend'], 'Frontend']] as const) {
    const { stdout, stderr } = place(tags);
    assert.deepEqual(JSON.parse(stdout || 'null'), { zone: 'Local', group }, stderr);
  }
  for (const tags of ['zona:Ambra', null, [1], [''], ['   '], ['zona:'], ['zona:   '], ['zona:Ambra', 'grup: ']]) {
    const { status, stderr } = place(tags);
    assert.notEqual(status, 0, JSON.stringify(tags));
    assert.match(stderr, /Invalid tags for local case tagged/, JSON.stringify(tags));
  }
});

test('a passed and a failed case keep their evidence, also in the store', { timeout: 60000 }, async t => {
  const store = openStore(join(dir, 'history.sqlite'));
  t.after(() => store.close());
  store.enqueue([queued('evidence'), queued('broken')]);
  for (const expected of [
    { slug: 'evidence', status: 'passed', labels: ['Acasă', 'Coș'] },
    { slug: 'broken', status: 'failed', labels: ['Înainte'] },
  ]) {
    const claimed = store.claim(LOCAL)!;
    assert.equal(claimed.casePath, entry(expected.slug).path);
    store.finish(await start(claimed));
    const run = store.get(claimed.id)!;
    assert.equal(run.status, expected.status, run.error);
    assert.notEqual(run.midsceneId, run.id);

    const { screenshots, steps } = runArtifacts(roots, run);
    assert.equal(screenshotMeta(roots, run).count, expected.labels.length);
    assert.equal(screenshots.length, expected.labels.length);
    assert.ok(screenshots.every(shot => shot.capturedAt));
    assert.deepEqual(steps[0].tasks?.map(task => [task.name, task.status, task.files?.length]), expected.labels.map(label => [label, 'passed', 1]));
    const shot = openScreenshot(roots, run, screenshots[0].file);
    assert.equal(shot?.contentType, 'image/png');
    assert.equal(readFileSync(shot!.fd).subarray(1, 4).toString(), 'PNG');
    closeSync(shot!.fd);
    assertVideo(run);
  }
  assert.match(store.listRuns({ status: 'failed' }).runs[0].error ?? '', /buton lipsă/);
  assert.deepEqual(leftovers(), []);
});

test('a timeout closes the recording browser and keeps its video', { timeout: 60000 }, async () => {
  const run = await start(queued('slow'));
  assert.equal(run.status, 'failed');
  assert.ok(run.durationMs! < 30000);
  const film = (globalThis as { recorded?: Page }).recorded;
  assert.equal(film?.context().browser()?.isConnected(), false);
  assertVideo(run);
  assert.deepEqual(leftovers(), []);
});

test('a lost video does not hide the error of the case, and is reported when there is none', { timeout: 30000 }, async () => {
  const run = await start(queued('lost-video'));
  assert.equal(run.error, 'buton lipsă | copiere eșuată');
  assert.deepEqual(leftovers(), []);
});

test('a case without evidence names no Midscene run', { timeout: 30000 }, async () => {
  const run = await start(queued('plain'));
  assert.equal(run.status, 'passed', run.error);
  assert.equal(run.midsceneId, undefined);
  assert.deepEqual(videos(roots, run), []);
  assert.equal(currentLocalRun(), undefined);
});

test('a bad run id or a used run directory is refused', async () => {
  for (const id of ['../evil', 'a/b', '', '.']) {
    const run = await start(queued('plain', id));
    assert.equal(run.status, 'error');
    assert.match(run.error ?? '', /bad run id/);
  }
  assert.ok(!existsSync(join(dir, 'evil')));
  mkdirSync(join(dir, 'runs', 'used'), { recursive: true });
  const run = await start(queued('plain', 'used'));
  assert.equal(run.status, 'error');
  assert.match(run.error ?? '', /EEXIST/);
});

test('timeoutMs outside 1000..300000 fails the load', { timeout: 60000 }, () => {
  const limits = writePack('limits', `{ slug: 'limit', title: 'Limită', timeoutMs: Number(process.env.LIMIT), run: async () => {} }`);
  for (const limit of ['0', '-1', 'NaN', '999', '1000.5', '300001', 'Infinity']) {
    const { status, stderr } = load(limits, { LIMIT: limit });
    assert.notEqual(status, 0, limit);
    assert.match(stderr, /Invalid timeoutMs for local case limit/, limit);
  }
  for (const limit of ['1000', '300000']) assert.equal(load(limits, { LIMIT: limit }).status, 0, limit);
});

test('the run button and the runs link follow the category filter', () => {
  const page = (query: string) => render({ url: new URL('http://localhost/cases' + query), cases: localCases(), runs: [],
    models: [], targets: [LOCAL], csrf: 'csrf' });
  const launch = (text: string) => {
    const form = /<form[^>]*id="local-all">.*?<\/form>/s.exec(text)?.[0] ?? '';
    return { paths: [...form.matchAll(/name="casePath" value="([^"]+)"/g)].map(match => match[1]), form };
  };
  const all = page('');
  assert.equal(launch(all).paths.length, 5);
  assert.match(launch(all).form, /Rulează toate · 5</);
  assert.match(all, /href="\/runs">Vezi capturile/);
  const zone = page('?zone=Ambra');
  assert.deepEqual(launch(zone).paths, [entry('evidence').path, entry('broken').path]);
  assert.match(launch(zone).form, /Rulează Ambra · 2</);
  const group = page('?zone=Ambra&group=Frontend');
  assert.deepEqual(launch(group).paths, [entry('evidence').path]);
  assert.match(launch(group).form, /Rulează Ambra \/ Frontend · 1</);
  assert.match(group, /href="\/runs\?zone=Ambra&#38;group=Frontend">Vezi capturile/);
  assert.doesNotMatch(all + zone + group, /Portal și Admin|portal-local/);
});
