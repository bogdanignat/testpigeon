import type { Request, bind } from './core.ts';
import { spec } from './spec.ts';

type Decide = ReturnType<typeof bind>;
export type Candidate = {
  queued: boolean; auto: boolean; local: boolean; matches: boolean; running: boolean; blocked: boolean;
  queuedAt: string; row: number;
};
export type Attempt = {
  same_case: boolean; same_hash: boolean; recording: boolean; replay: boolean; plain: boolean;
  large: boolean; small: boolean; passed: boolean; model: boolean; actual: boolean;
  largeModel: boolean; smallModel: boolean; triage: boolean; accepted: boolean; stage: boolean;
  verified: boolean; start: number; end: number;
};
const bits = (...facts: boolean[]) => facts.map(v => {
  if (typeof v !== 'boolean') throw TypeError('Expected boolean');
  return Number(v);
}).join('');
const instant = (ms: number) => Number.isFinite(ms) ? (BigInt(ms) + 8640000000000001n).toString().padStart(17, '0') : '0'.repeat(17);

function position(raw: string, count: number) {
  if (!/^(0|[1-9]\d*)$/.test(raw) || +raw > count) throw Error('Invalid Rattle position');
  return +raw - 1;
}

// Mirror SQLite BINARY text collation. The separator sorts before every hex digit.
// A signed 64-bit row number breaks ties. The worker only receives relative positions.
function rank(row: Candidate) {
  const key = Buffer.from(row.queuedAt).toString('hex') + '/' + (BigInt(row.row) + 2n ** 63n).toString(16).padStart(16, '0');
  if (key.length > 505) throw Error('Invalid queue timestamp');
  return key;
}

export function streams(decide: Decide, ask?: Request) {
  function pick(rows: Candidate[]) {
    if (ask) {
      const input = rows.map(r => ':' + bits(r.queued, r.auto, r.local, r.matches, r.running, r.blocked) + rank(r) + '\n');
      return position(ask('[\n' + input.join('') + ']\n'), rows.length);
    }
    let winner = -1;
    for (const [i, row] of rows.entries()) {
      if (decide('claim', row) === 'yes' && (winner < 0 || rank(row) < rank(rows[winner]))) winner = i;
    }
    return winner;
  }

  function qualify(rows: Attempt[], required: boolean) {
    if (ask) {
      const input = rows.map(r => ';' + bits(r.same_case, r.same_hash, r.recording, r.replay, r.plain,
        r.large, r.small, r.passed, r.model, r.actual, r.largeModel, r.smallModel, r.triage, r.accepted,
        r.stage, r.verified) + instant(r.start) + instant(r.end) + '\n');
      const reply = ask('#\n' + input.join('') + '%' + bits(required) + '\n').split(',');
      if (reply.length !== 4 || !/^[0-3]$/.test(reply[3])) throw Error('Invalid Rattle history');
      return { large: position(reply[0], rows.length), small: position(reply[1], rows.length),
        replay: position(reply[2], rows.length), next: spec.next_stage.labels[+reply[3]] };
    }
    const indices = { large: -1, small: -1, replay: -1 };
    for (const [i, row] of rows.entries()) {
      const slot = decide('attempt', row);
      if (slot !== 'ignore' && indices[slot] < 0) indices[slot] = i;
    }
    const { large, small, replay } = indices;
    function proved(slot: keyof typeof indices) {
      const row = rows[indices[slot]];
      return !!row && decide('confirmed', { ...row, staged: slot !== 'replay',
        class_ok: slot === 'large' ? row.largeModel : row.smallModel }) === 'yes';
    }
    return { ...indices, next: decide('next_stage', { large: proved('large'), small: proved('small'),
      replay: proved('replay'), ordered: rows[small]?.start >= rows[large]?.end,
      after: rows[replay]?.start >= rows[small]?.end, required }) };
  }
  function assess(latest: ReadonlyMap<string, { status: string }>, mandatory: readonly string[]) {
    const required = new Set(mandatory);
    const models = [...mandatory, ...Array.from(latest.keys()).filter(id => !required.has(id))];
    if (ask) {
      const rows = models.map(id => {
        const status = latest.get(id)?.status;
        return ':' + bits(required.has(id), status !== undefined, status === 'queued', status === 'running',
          status === 'confirmed', status === 'disputed', status === 'unclear') + '\n';
      });
      const reply = ask('{\n' + rows.join('') + '}\n').split(',');
      if (reply.length !== 2 || !/^[0-3]$/.test(reply[0])) throw Error('Invalid Rattle review');
      return { state: spec.review.labels[+reply[0]], answers: position(reply[1], mandatory.length) + 1 };
    }
    const statuses = [...latest.values()].map(item => item.status);
    const state = decide('review', {
      any: statuses.length > 0, pending: statuses.some(s => s === 'queued' || s === 'running'),
      confirmed: statuses.every(s => s === 'confirmed'), required: required.size > 0,
      complete: mandatory.every(id => latest.has(id)),
    });
    const answers = mandatory.filter(id => {
      const status = latest.get(id)?.status;
      return decide('answer', { confirmed: status === 'confirmed', disputed: status === 'disputed',
        unclear: status === 'unclear' }) === 'yes';
    }).length;
    return { state, answers };
  }
  return { pick, qualify, assess };
}
