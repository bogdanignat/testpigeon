import { spec } from './spec.ts';
import { runWorker } from './rattle.ts';

export type Rule = keyof typeof spec;
type Inputs<K extends Rule> = Record<(typeof spec)[K]['names'][number], boolean>;
type Output<K extends Rule> = (typeof spec)[K]['labels'][number];
export type Tables = Record<Rule, string>;
export const rules = Object.keys(spec) as Rule[];

// Offline export and exhaustive parity tests only.
export function evaluate(binary?: string): Tables {
  const batch = rules.map(key => {
    const { names, tag } = spec[key];
    return Array.from({ length: 2 ** names.length }, (_, i) =>
      tag + i.toString(2).padStart(names.length, '0') + '\n').join('');
  }).join('');
  const result = runWorker(batch, binary);
  if (result.error || result.status !== 0) {
    throw Error('Rattle core: ' + (result.error?.message || result.stderr.trim() || result.signal || result.status));
  }
  return decode(result.stdout);
}

export function decode(stdout: string): Tables {
  const lines = stdout.split('\n');
  if (lines.pop() !== '') throw Error('Truncated Rattle output');
  const tables = {} as Tables;
  let start = 0;
  for (const key of rules) {
    const { names, labels } = spec[key];
    const end = start + 2 ** names.length;
    const values = lines.slice(start, end);
    if (values.length !== end - start || values.some(v => !/^[0-9]$/.test(v) || +v >= labels.length)) {
      throw Error('Invalid Rattle output for ' + key);
    }
    tables[key] = values.join('');
    start = end;
  }
  if (start !== lines.length) throw Error('Extra Rattle output');
  return tables;
}

export type Request = (frame: string) => string;

export function bind(source: Tables | Request) {
  // Pure classification and SQLite predicates repeat across many rows in one view.
  // Never memoize coordination events, queue scans or state changes.
  const hot = new Set<Rule>(['classify', 'model_class', 'eligible', 'stage_model', 'default_model', 'execution',
    'terminal', 'review', 'reviewable', 'archive', 'activity', 'launch', 'answer', 'busy', 'settle', 'unblock', 'cancel', 'catalog_case', 'explicit_case', 'batch_blocked', 'bulk_replay', 'launch_model',
    'api_setting', 'api_conflict', 'api_launch_gate', 'api_stale', 'api_zone_match', 'api_history_status', 'reviewers', 'same_request']);
  const cache = new Map<string, number>();
  return function decide<K extends Rule>(key: K, input: Inputs<K>): Output<K> {
    const { names, labels } = spec[key];
    let index = 0;
    for (const name of names) {
      const bit = input[name as keyof Inputs<K>];
      if (typeof bit !== 'boolean') throw TypeError('Expected boolean for ' + key + '.' + name);
      index = index * 2 + Number(bit);
    }
    let value: number;
    if (typeof source === 'function') {
      const frame = spec[key].tag + index.toString(2).padStart(names.length, '0') + '\n';
      const cached = cache.get(frame);
      if (cached === undefined) {
        const reply = source(frame);
        if (!/^[0-9]$/.test(reply) || +reply >= labels.length) throw Error('Invalid Rattle response for ' + key);
        value = +reply;
        if (hot.has(key)) cache.set(frame, value);
      } else value = cached;
    } else value = Number(source[key][index]);
    const result = labels[value];
    if (result === undefined) throw Error('Missing core answer for ' + key);
    return result;
  };
}
