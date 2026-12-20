import { Worker } from 'node:worker_threads';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encode, nextStage, type Facts, type Stage } from './stage.ts';

const executable = fileURLToPath(new URL('../build/core', import.meta.url));
export const bundled = fileURLToPath(new URL('../native/linux-x64/core', import.meta.url));
const digest = '973a8335ebbf978690865989e5e45aed602e52245d050097764fab5387fc9573';

// The stage0 executable needs no shared libraries. Expose only its file and standard streams.
const sandbox = (binary: string) => [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', binary, '/stage', '--chdir', '/', '--', '/stage',
  ];

export function connect() {
  // 4 bytes for state, then up to 94 decimal fields of 20 digits plus one delimiter each for a full batch page.
  const memory = new SharedArrayBuffer(2048);
  const state = new Int32Array(memory, 0, 1);
  const bytes = Buffer.from(memory, 4);
  const io = new Worker(new URL('./transport.mjs', import.meta.url), {
    workerData: { args: sandbox(bundled), memory }, execArgv: [],
  });
  io.unref();
  const failed = () => { Atomics.store(state, 0, -1); Atomics.notify(state, 0); };
  io.on('error', failed);
  io.on('exit', failed);
  return (request: string): string => {
    if (Atomics.exchange(state, 0, 0) < 0) {
      failed();
      throw Error('Rattle worker stopped');
    }
    io.postMessage(request);
    if (Atomics.wait(state, 0, 0, 5000) === 'timed-out') {
      failed();
      void io.terminate();
      throw Error('Rattle worker timed out');
    }
    const length = Atomics.load(state, 0);
    if (length <= 0) throw Error('Rattle worker stopped');
    return bytes.toString('ascii', 0, length);
  };
}

export function runWorker(input: string, binary = executable) {
  return spawnSync('bwrap', sandbox(binary), { input, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
}

export type Comparison =
  | { expected: Stage[]; observed: Stage[]; error?: never }
  | { expected: Stage[]; observed: null; error: string; unavailable?: boolean };

export function compareBundled(batch: Facts[]): Comparison {
  let bytes: Buffer;
  try {
    bytes = readFileSync(bundled);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { expected: batch.map(nextStage), observed: null, unavailable: true, error: 'Missing Linux x64 worker' };
  }
  if (createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('Bundled Rattle executable failed its SHA-256 check');
  }
  return compare(batch, bundled);
}

export function compare(batch: Facts[], binary = executable): Comparison {
  const expected = batch.map(nextStage);
  const result = runWorker(batch.map(encode).join(''), binary);
  if (result.error || result.status !== 0) {
    const unavailable = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ||
      (result.status === 1 && result.stderr.startsWith('bwrap:'));
    return { expected, observed: null, unavailable, error: result.error?.message ||
      result.stderr.trim() || `Worker stopped: ${result.signal ?? result.status}` };
  }
  const lines = result.stdout.split('\n');
  if (lines.pop() !== '' || lines.length !== batch.length ||
      !lines.every((line): line is Stage => ['large', 'small', 'playwright', 'complete'].includes(line))) {
    return { expected, observed: null, error: 'Invalid worker response' };
  }
  return { expected, observed: lines };
}
