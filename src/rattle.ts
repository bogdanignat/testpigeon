import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encode, nextStage, type Facts, type Stage } from './stage.ts';

const executable = fileURLToPath(new URL('../build/stage', import.meta.url));
const bundled = fileURLToPath(new URL('../native/linux-x64/stage', import.meta.url));
const digest = '2a8d933d166e60d8a502094b9a1bd93b1372e625186157fa52ad8c50a73e53d9';

// The stage0 executable needs no shared libraries. Expose only its file and standard streams.
export function runWorker(input: string, binary = executable) {
  return spawnSync('bwrap', [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', binary, '/stage', '--chdir', '/', '--', '/stage',
  ], { input, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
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
