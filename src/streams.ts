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
export type BatchRow = {
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'interrupted';
  blocked: boolean; unavailable: boolean; mandatory: readonly string[];
  latest: ReadonlyMap<string, { status: string }>;
};
const statuses = ['queued', 'running', 'passed', 'failed', 'error', 'interrupted'] as const;
const bits = (...facts: boolean[]) => facts.map(v => {
  if (typeof v !== 'boolean') throw TypeError('Expected boolean');
  return Number(v);
}).join('');
const instant = (ms: number) => Number.isFinite(ms) ? (BigInt(ms) + 8640000000000001n).toString().padStart(17, '0') : '0'.repeat(17);

function position(raw: string, count: number) {
  if (!/^(0|[1-9]\d*)$/.test(raw) || +raw > count) throw Error('Invalid Rattle position');
  return +raw - 1;
}

function uint(raw: string) {
  if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(+raw)) throw Error('Invalid Rattle batch');
  return +raw;
}

function reviewRows(latest: ReadonlyMap<string, { status: string }>, mandatory: readonly string[]) {
  const required = new Set(mandatory);
  const models = [...mandatory, ...Array.from(latest.keys()).filter(id => !required.has(id))];
  return models.map(id => {
    const status = latest.get(id)?.status;
    return ':' + bits(required.has(id), status !== undefined, status === 'queued', status === 'running',
      status === 'confirmed', status === 'disputed', status === 'unclear') + '\n';
  }).join('');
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
    if (ask) {
      const reply = ask('{\n' + reviewRows(latest, mandatory) + '}\n').split(',');
      if (reply.length !== 2 || !/^[0-3]$/.test(reply[0])) throw Error('Invalid Rattle review');
      return { state: spec.review.labels[+reply[0]], answers: position(reply[1], mandatory.length) + 1 };
    }
    const required = new Set(mandatory);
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

  function summarize(rows: BatchRow[], offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw RangeError('Invalid batch offset');
    type Review = (typeof spec.review.labels)[number];
    type PageEntry = { index: number; required: boolean; review: Review; answers: number };
    if (ask) {
      // Reply fields: 0..5 status counts (queued, running, passed, failed, error, interrupted),
      // 6..9 review counts (none, pending, validated, attention), 10 unverified,
      // 11 blocked, 12 verdict, 13 more, then 4-value page tuples:
      // (1-based row index, kind 1=optional/2=required, review code, answers).
      const input = rows.map(row => {
        const code = statuses.indexOf(row.status);
        if (code < 0) throw Error('Invalid batch status');
        return ':' + code + bits(row.blocked, row.unavailable, row.mandatory.length > 0) + '\n' +
          reviewRows(row.latest, row.mandatory) + '}\n';
      });
      const parts = ask(']' + String(offset).padStart(17, '0') + '\n' + input.join('') + '%\n').split(',');
      if (parts.length < 14 || (parts.length - 14) % 4 !== 0 || parts.length > 94) {
        throw Error('Invalid Rattle batch');
      }
      const values = parts.map(uint);
      const counts: Record<BatchRow['status'], number> = {
        queued: values[0], running: values[1], passed: values[2],
        failed: values[3], error: values[4], interrupted: values[5],
      };
      const reviews: Record<Review, number> = {
        none: values[6], pending: values[7], attention: values[9], validated: values[8],
      };
      const unverified = values[10];
      const statusTotal = counts.queued + counts.running + counts.passed + counts.failed + counts.error + counts.interrupted;
      const reviewTotal = reviews.none + reviews.pending + reviews.validated + reviews.attention;
      if (statusTotal !== rows.length || reviewTotal !== counts.failed + counts.error + counts.interrupted ||
          unverified > counts.failed + counts.error || values[11] > 1 ||
          values[12] >= spec.batch.labels.length || values[13] > 1) {
        throw Error('Invalid Rattle batch');
      }
      const remaining = Math.max(0, reviewTotal - offset);
      if ((parts.length - 14) / 4 !== Math.min(20, remaining) || values[13] !== Number(remaining > 20)) {
        throw Error('Invalid Rattle batch');
      }
      const page: PageEntry[] = [];
      const seenReviews: Record<Review, number> = { none: 0, pending: 0, validated: 0, attention: 0 };
      let seenUnverified = 0;
      let prev = -1;
      for (let i = 14; i < parts.length; i += 4) {
        const index = position(parts[i], rows.length);
        const kind = values[i + 1];
        const reviewCode = values[i + 2];
        const answers = values[i + 3];
        if (index <= prev || (kind !== 1 && kind !== 2) || reviewCode >= spec.review.labels.length) {
          throw Error('Invalid Rattle batch');
        }
        const required = kind === 2;
        const mandatoryCount = rows[index].mandatory.length;
        if (required ? (mandatoryCount === 0 || answers > mandatoryCount) : answers !== 0) {
          throw Error('Invalid Rattle batch');
        }
        const review = spec.review.labels[reviewCode];
        seenReviews[review]++;
        if (required && answers < mandatoryCount) seenUnverified++;
        if (seenReviews[review] > reviews[review] || seenUnverified > unverified) {
          throw Error('Invalid Rattle batch');
        }
        prev = index;
        page.push({ index, required, review, answers });
      }
      return { counts, reviews, unverified, blocked: values[11] === 1,
        verdict: spec.batch.labels[values[12]], more: values[13] === 1, page };
    }
    const counts: Record<BatchRow['status'], number> = {
      queued: 0, running: 0, passed: 0, failed: 0, error: 0, interrupted: 0,
    };
    const reviews: Record<Review, number> = { none: 0, pending: 0, attention: 0, validated: 0 };
    const page: PageEntry[] = [];
    let failureCount = 0;
    let unverified = 0;
    for (const [index, row] of rows.entries()) {
      if (statuses.indexOf(row.status) < 0) throw Error('Invalid batch status');
      counts[row.status]++;
      const failure = decide('failure', {
        failed: row.status === 'failed', error: row.status === 'error',
        interrupted: row.status === 'interrupted', reviewers: row.mandatory.length > 0,
      });
      if (failure === 'ignore') continue;
      const required = failure === 'required';
      const { state: review, answers } = assess(row.latest, required ? row.mandatory : []);
      reviews[review]++;
      if (required && answers !== row.mandatory.length) unverified++;
      if (failureCount++ < offset || page.length === 20) continue;
      page.push({ index, required, review, answers });
    }
    const blocked = rows.some(row => decide('batch_blocked', {
      blocked: row.blocked, queued: row.status === 'queued', unavailable: row.unavailable,
    }) === 'yes');
    const verdict = decide('batch', {
      queued: counts.queued > 0, running: counts.running > 0,
      pending: reviews.pending > 0, missing: unverified > 0,
    });
    return { counts, reviews, unverified, blocked, verdict, more: failureCount - offset > 20, page };
  }
  return { pick, qualify, assess, summarize };
}
