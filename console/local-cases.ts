import { rule } from '../src/backend.ts';
import { createHash } from 'node:crypto';
import { chromium, type Page } from 'playwright';
import type { CatalogEntry } from './catalog.ts';
import { loadPack } from './pack.ts';
import { redact } from './result.ts';
import type { Run } from './store.ts';

type Step = (name: string, check: () => Promise<void>) => Promise<void>;
export type LocalCase = {
  slug: string;
  title: string;
  run(page: Page, step: Step): Promise<void>;
};

export const LOCAL = 'local';
const cases = new Map<string, { entry: CatalogEntry; test: LocalCase }>();
for (const test of (await loadPack()).localTests ?? []) {
  const path = 'cases/local/' + test.slug + '.ts';
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(test.slug) || cases.has(path)) throw new Error('Invalid or duplicate local case slug');
  const hash = createHash('sha256').update(path).update(test.title).update(test.run.toString()).digest('hex');
  cases.set(path, { test, entry: { path, title: test.title, hash, tags: ['zona:Local'] } });
}

export const isLocalCase = (path: string) => cases.has(path);
export const localCases = () => Array.from(cases.values(), ({ entry }) => entry);

export async function executeLocalCase(run: Run, signal: AbortSignal): Promise<Run> {
  const item = cases.get(run.casePath);
  if (!item || rule('local', { target: run.target === LOCAL, replay: run.engine === 'playwright', db: run.verifyDb === true,
    model: run.model !== undefined, stage: run.stage !== undefined, mode: run.mode !== undefined,
    chain: run.chain !== undefined, recording: run.recording !== undefined, hash: item.entry.hash === run.hash }) === 'no') throw new Error('Invalid or stale local case');
  const steps: NonNullable<Run['steps']> = [];
  let error: string | undefined;
  const stop = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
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
    stop.throwIfAborted();
    const browser = await chromium.launch({ timeout: 15000 });
    const close = () => { void browser.close().catch(() => {}); };
    stop.addEventListener('abort', close, { once: true });
    try {
      stop.throwIfAborted();
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      await item.test.run(page, step);
      stop.throwIfAborted();
    } finally {
      stop.removeEventListener('abort', close);
      await browser.close();
    }
  } catch (reason) {
    error = redact(reason instanceof Error ? reason.message : String(reason)) || 'Local case failed';
  }
  const endedAt = new Date().toISOString();
  const status = rule('local_result', { aborted: signal.aborted, error: !!error,
    steps: steps.length > 0, bad_step: steps.some(s => s.status !== 'passed') });
  if (status === 'error' || status === 'failed') error ??= 'Missing or failed check';
  return { ...run, steps, endedAt, durationMs: Date.parse(endedAt) - Date.parse(run.startedAt ?? run.queuedAt), status,
    ...(error && { error }) };
}
