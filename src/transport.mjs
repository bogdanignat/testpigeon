// I/O only. The caller is synchronous because SQLite callbacks cannot await.
import { spawn } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads';

const { args, memory } = workerData;
const state = new Int32Array(memory, 0, 1);
const bytes = Buffer.from(memory, 4);
const child = spawn('bwrap', args, { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH } });
let pending = false;
let partial = '';
function fail() {
  Atomics.store(state, 0, -1);
  Atomics.notify(state, 0);
  child.kill('SIGKILL');
  parentPort.close();
}
child.on('error', fail);
child.on('exit', fail);
child.stdin.on('error', fail);
child.stdout.on('error', fail);
child.stdout.setEncoding('ascii');
child.stdout.on('data', chunk => {
  partial += chunk;
  if (!pending || partial.length > bytes.length) return fail();
  const end = partial.indexOf('\n');
  if (end < 0) return;
  if (end === 0 || end !== partial.length - 1) return fail();
  bytes.write(partial, 0, end, 'ascii');
  pending = false;
  partial = '';
  Atomics.store(state, 0, end);
  Atomics.notify(state, 0);
});
parentPort.on('message', data => {
  if (pending) return fail();
  pending = true;
  child.stdin.write(data);
});
parentPort.on('close', () => child.stdin.end());
