import { rule } from '../src/backend.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page, type PageScreenshotOptions, type ViewportSize } from 'playwright';
import type { CatalogEntry } from './catalog.ts';
import { loadPack } from './pack.ts';
import { redact } from './result.ts';
import type { Run } from './store.ts';

type Step = (name: string, check: () => Promise<void>) => Promise<void>;
export type LocalCase = {
  slug: string;
  title: string;
  /** Without a zona: tag the case also gets zona:Local. */
  tags?: string[];
  /** Default 60_000, between 1_000 and 300_000. */
  timeoutMs?: number;
  run(page: Page, step: Step, ctx?: LocalCaseContext): Promise<void>;
};
/** Saves evidence where screenshots.ts and steps.ts read it, at once, so a failed case keeps it too. */
export type LocalCaseContext = {
  runDir: string;
  saveScreenshot(page: Page, label?: string, opts?: Omit<PageScreenshotOptions, 'path' | 'type'>): Promise<void>;
  attachScreenshot(png: Buffer, label?: string): void;
  attachVideo(sourceWebmPath: string): void;
  recordVideo<T>(viewport: ViewportSize, fn: (page: Page) => Promise<T>): Promise<T>;
};

const localRun = new AsyncLocalStorage<LocalCaseContext>();
/** For pack helpers. Import it with `await import()` inside the case: this module waits for the pack, so a static import deadlocks. */
export const currentLocalRun = (): LocalCaseContext | undefined => localRun.getStore();

export const LOCAL = 'local';
const TIMEOUT_MS = 60_000;
const cases = new Map<string, { entry: CatalogEntry; test: LocalCase }>();
for (const test of (await loadPack()).localTests ?? []) {
  const path = 'cases/local/' + test.slug + '.ts';
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(test.slug) || cases.has(path)) throw new Error('Invalid or duplicate local case slug');
  const { timeoutMs = TIMEOUT_MS } = test;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000) throw new Error(`Invalid timeoutMs for local case ${test.slug}`);
  const { tags = [] } = test;
  // Blank, or a placement prefix without its value.
  if (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string' || /^(zona:|grup:)?\s*$/.test(tag))) throw new Error(`Invalid tags for local case ${test.slug}`);
  const hash = createHash('sha256').update(path).update(test.title).update(test.run.toString()).digest('hex');
  cases.set(path, { test, entry: { path, title: test.title, hash, tags: tags.some(tag => tag.startsWith('zona:')) ? tags : ['zona:Local', ...tags] } });
}

export const isLocalCase = (path: string) => cases.has(path);
export const localCases = () => Array.from(cases.values(), ({ entry }) => entry);

async function withBrowser<T>(stop: AbortSignal, use: (browser: Browser) => Promise<T>): Promise<T> {
  stop.throwIfAborted();
  const browser = await chromium.launch({ timeout: 15000 });
  let closing: Promise<void> | undefined;
  // Contexts first: browser.close() alone leaves their recordings empty.
  const close = () => closing ??= Promise.allSettled(browser.contexts().map(context => context.close())).then(() => browser.close());
  const abort = () => { void close().catch(() => {}); };
  stop.addEventListener('abort', abort, { once: true });
  try {
    stop.throwIfAborted();
    return await use(browser);
  } finally {
    stop.removeEventListener('abort', abort);
    await close();
  }
}

function createContext(runDir: string, midsceneId: string, stop: AbortSignal) {
  const tasks: object[] = [];
  const ctx: LocalCaseContext = {
    runDir,
    async saveScreenshot(page, label, opts) {
      ctx.attachScreenshot(await page.screenshot({ ...opts, path: undefined, type: 'png' }), label);
    },
    attachScreenshot(png, label) {
      const now = Date.now();
      const file = createHash('sha256').update(png).digest('hex') + '.png';
      const records = join(runDir, 'test-results', midsceneId, 'records');
      mkdirSync(join(records, 'screenshots'), { recursive: true });
      writeFileSync(join(records, 'screenshots', file), png);
      tasks.push({ type: 'screenshot', subType: label, status: 'finished', timing: { start: now, end: now, cost: 0 },
        uiContext: { screenshot: { storage: 'file', path: './screenshots/' + file, capturedAt: now } } });
      writeFileSync(join(records, 'local.json'), JSON.stringify({ executions: [{ tasks }] }));
    },
    attachVideo(source) {
      const dir = join(runDir, 'video');
      mkdirSync(dir, { recursive: true });
      copyFileSync(source, join(dir, randomBytes(16).toString('hex') + '.webm'));
      writeFileSync(join(dir, '.complete'), '');
    },
    async recordVideo(viewport, fn) {
      const tmp = mkdtempSync(join(tmpdir(), 'msqa-'));
      let failed = true;
      try {
        const result = await withBrowser(stop, async browser => {
          const context = await browser.newContext({ viewport, recordVideo: { dir: tmp, size: viewport } });
          const page = await context.newPage();
          page.setDefaultTimeout(10000);
          return fn(page);
        });
        failed = false;
        return result;
      } finally {
        try {
          for (const file of readdirSync(tmp)) ctx.attachVideo(join(tmp, file));
        } catch (error) {
          // The case's own error matters more than a lost video.
          if (!failed) throw error;
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      }
    },
  };
  return { ctx, tasks };
}

export async function executeLocalCase(run: Run, dir: string, signal: AbortSignal): Promise<Run> {
  const item = cases.get(run.casePath);
  if (!item || rule('local', { target: run.target === LOCAL, replay: run.engine === 'playwright', db: run.verifyDb === true,
    model: run.model !== undefined, stage: run.stage !== undefined, mode: run.mode !== undefined,
    chain: run.chain !== undefined, recording: run.recording !== undefined, hash: item.entry.hash === run.hash }) === 'no') throw new Error('Invalid or stale local case');
  if (!/^[\w-]+$/.test(run.id)) throw new Error('bad run id');
  const runDir = join(dir, 'runs', run.id);
  mkdirSync(join(dir, 'runs'), { recursive: true });
  mkdirSync(runDir); // fails if it exists: two runs never share results
  const steps: NonNullable<Run['steps']> = [];
  let error: string | undefined;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(item.test.timeoutMs ?? TIMEOUT_MS)]);
  // Unique in the store, and not run.id: screenshots.ts takes id === midsceneId for a manual run.
  const midsceneId = 'local-' + run.id;
  const { ctx, tasks } = createContext(runDir, midsceneId, stop);
  const step: Step = async (name, check) => {
    stop.throwIfAborted();
    const startedAt = Date.now();
    const result = { name, startedAt, status: 'failed', durationMs: 0 };
    steps.push(result);
    try {
      await check();
      result.status = 'passed';
    } finally {
      result.durationMs = Date.now() - startedAt;
    }
  };
  try {
    await withBrowser(stop, async browser => {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      await localRun.run(ctx, () => item.test.run(page, step, ctx));
      stop.throwIfAborted();
    });
  } catch (reason) {
    error = redact(reason instanceof Error ? reason.message : String(reason)) || 'Local case failed';
  }
  const endedAt = new Date().toISOString();
  const status = rule('local_result', { aborted: signal.aborted, error: !!error,
    steps: steps.length > 0, bad_step: steps.some(s => s.status !== 'passed') });
  if (status === 'error' || status === 'failed') error ??= 'Missing or failed check';
  return { ...run, steps, endedAt, durationMs: Date.parse(endedAt) - Date.parse(run.startedAt ?? run.queuedAt), status,
    ...(tasks.length > 0 && { midsceneId }), ...(error && { error }) };
}
