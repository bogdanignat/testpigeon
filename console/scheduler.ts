import { rule } from '../src/backend.ts';
import { LOCAL } from './local-cases.ts';
// Runs the console's queue: one loop per target claims the oldest run it may take and executes it, while another
// loop imports the runs made by hand with `pnpm test` from midscene_run. Started by main.ts under its scope.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type * as Duration from 'effect/Duration';
import * as Effect from 'effect/Effect';
import { redact, scanResults } from './result.ts';
import { screenshotMeta, videos } from './screenshots.ts';
import { execute, targets } from './runner.ts';
import { releases } from './run-tags.ts';
import type { Run, Store } from './store.ts';

type Runner = { targets: string[]; execute: typeof execute };

// An execute that threw leaves the target in an unknown state: the run ends blocked and is not retried.
function failed(run: Run, error: unknown): Run {
  const end = new Date();
  return {
    ...run,
    status: rule('exception', { aborted: false }),
    blocked: rule('block', { cleanup_failed: false, survivors: false, crashed: true }) === 'yes',
    endedAt: end.toISOString(),
    durationMs: end.getTime() - Date.parse(run.startedAt ?? run.queuedAt),
    error: redact(error instanceof Error ? error.message : String(error)),
  };
}

// The finished run, or the failed one. A run cancelled from the console is aborted and ends through its own cleanup. On
// shutdown, aborts the run and waits for that cleanup; it stays running in the store and main.ts marks it interrupted.
const attempt = (store: Store, run: Run, dir: string, runner: Runner) =>
  Effect.callback<Run>((resume) => {
    const controller = new AbortController();
    const watch = setInterval(() => { if (rule('abort_run', {
      requested: !!store.get(run.id)?.cancelled, already_stopped: controller.signal.aborted,
    }) === 'yes') controller.abort(); }, 500);
    const pending = Promise.resolve().then(() => runner.execute(run, dir, controller.signal)).finally(() => clearInterval(watch));
    pending.then((done) => resume(Effect.succeed(done)), (error) => resume(Effect.succeed(failed(run, error))));
    return Effect.promise(() => {
      controller.abort();
      return pending.then(() => undefined, () => undefined);
    });
  });

function runMedia(roots: string[], run: Run) {
  const { count, firstFile } = screenshotMeta(roots, run);
  return { screenshotCount: count, firstScreenshot: firstFile, hasVideo: videos(roots, run).length > 0 };
}

// Yield between batches while catching up. On an idle store, poll at the importer cadence.
const backfill = (store: Store, roots: string[], every: Duration.Input) =>
  Effect.gen(function* () {
    const batch = store.unindexedTerminalRuns(20);
    // Do filesystem work before acquiring the SQLite write lock, then commit the whole batch once.
    store.setMediaBatch(batch.map(run => [run.id, runMedia(roots, run)]));
    yield* Effect.sleep(rule('again', { full_batch: batch.length === 20, worked: false }) === 'yes' ? 0 : every);
  });

const nextRun = (store: Store, dir: string, roots: string[], runner: Runner, target: string, every: Duration.Input) =>
  Effect.gen(function* () {
    const events = { polled: false, found: false, executed: false, saved: false,
      save_error: false, recovered: false, indexed: false };
    let run: Run | undefined;
    let done: Run | undefined;
    let failure: unknown;
    for (;;) {
      switch (rule('cycle', events)) {
        case 'claim':
          run = store.claim(target);
          events.polled = true;
          events.found = !!run;
          break;
        case 'wait': return yield* Effect.sleep(every);
        case 'execute':
          done = yield* attempt(store, run!, dir, runner);
          events.executed = true;
          break;
        case 'persist':
          try {
            store.finish(done!);
            events.saved = true;
          } catch (error) {
            failure = error;
            events.save_error = true;
          }
          break;
        case 'fail':
          store.finish(failed(run!, failure));
          events.recovered = true;
          break;
        case 'media': {
          const saved = store.get(run!.id);
          if (saved) store.setRunMedia(saved.id, runMedia(roots, saved));
          events.indexed = true;
          break;
        }
        case 'done': return;
      }
    }
  });

// Name, mtime and size of every summary.json. Midscene writes it once, last, so the stamp only moves when a run
// ended; a summary caught half-written fails to parse and changes the stamp again when complete.
function stamp(root: string): string {
  const dir = join(root, 'test-results');
  if (!existsSync(dir)) return '';
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const stat = statSync(join(dir, entry.name, 'summary.json'), { throwIfNoEntry: false });
      return stat ? [`${entry.name} ${stat.mtimeMs} ${stat.size}`] : [];
    })
    .join('\n');
}

function importer(store: Store, root: string) {
  let seen: string | undefined;
  return Effect.sync(() => {
    const now = stamp(root);
    if (rule('changed_history', { seen: seen !== undefined, same: now === seen }) === 'no') return;
    // shortcut: parses every summary again when one changes, read only the changed dirs if midscene_run grows large.
    for (const run of scanResults(root)) store.importRun(run);
    seen = now;
  });
}

// A failed step is logged and tried again after a pause; no error ends a loop.
const loop = (step: Effect.Effect<void>, every: Duration.Input) =>
  Effect.forever(step.pipe(Effect.catchCause((cause) => Effect.logWarning('scheduler', cause).pipe(Effect.andThen(Effect.sleep(every))))));

export const scheduler = (store: Store, dir: string, runner: Runner, root: string, every: Duration.Input): Effect.Effect<never> => {
  const roots = [join(dir, 'runs'), join(root, 'report')];
  return Effect.all(
    [
      loop(importer(store, root).pipe(Effect.andThen(Effect.sleep(every))), every),
      loop(backfill(store, roots, every), every),
      ...runner.targets.map((target) => loop(nextRun(store, dir, roots, runner, target, every), every)),
    ],
    { concurrency: 'unbounded', discard: true },
  ).pipe(Effect.andThen(Effect.never));
};

const { commitOf } = releases();
const stamped: typeof execute = async (...args) => {
  const run = await execute(...args);
  return { ...run, commit: commitOf(run) };
};

export const startScheduler = (store: Store, dir: string): Effect.Effect<never, never, never> =>
  scheduler(store, dir, { targets: targets.length ? [...new Set([...targets, LOCAL])] : [], execute: stamped }, resolve('midscene_run'), '2 seconds');
