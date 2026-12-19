import { spec } from './spec.ts';
import { runWorker } from './rattle.ts';

export type Rule = keyof typeof spec;
type Inputs<K extends Rule> = Record<(typeof spec)[K]['names'][number], boolean>;
type Output<K extends Rule> = (typeof spec)[K]['labels'][number];
export type Tables = Record<Rule, string>;
export const rules = Object.keys(spec) as Rule[];

// Each rule has a small finite domain. Ask the worker for every answer once,
// outside SQLite locks. No SQL, case names or credentials cross this boundary.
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

export function bind(tables: Tables) {
  return function decide<K extends Rule>(key: K, input: Inputs<K>): Output<K> {
    const { names, labels } = spec[key];
    let index = 0;
    for (const name of names) {
      const bit = input[name as keyof Inputs<K>];
      if (typeof bit !== 'boolean') throw TypeError('Expected boolean for ' + key + '.' + name);
      index = index * 2 + Number(bit);
    }
    const result = labels[Number(tables[key][index])];
    if (result === undefined) throw Error('Missing core answer for ' + key);
    return result;
  };
}
