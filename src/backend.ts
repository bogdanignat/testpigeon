import { combinations } from './cases.ts';
import { bind, evaluate, rules, type Tables } from './core.ts';
import { portable as portableTables } from './portable.ts';
import { bundled, compareBundled, type Comparison } from './rattle.ts';
import type { Facts, Stage } from './stage.ts';

function checked(result: Comparison): Stage[] {
  if (result.observed === null) throw new Error('Rattle worker: ' + result.error);
  if (result.expected.length !== result.observed.length ||
      result.expected.some((stage, i) => stage !== result.observed[i])) {
    throw new Error('Rattle disagrees with the TypeScript stage rules');
  }
  return result.observed;
}

type Backend = {
  name: 'Rattle' | 'TypeScript';
  reason?: string;
  decide: (facts: Facts) => Stage;
  rule: ReturnType<typeof bind>;
};

function engine(name: Backend['name'], tables: Tables, reason?: string): Backend {
  const rule = bind(tables);
  const decide = (facts: Facts) => rule('next_stage', {
    large: facts.largePassed, small: facts.smallPassed, ordered: facts.smallAfterLarge,
    replay: facts.replayPassed, after: facts.replayAfterSmall, required: facts.needsReplay,
  });
  return { name, decide, rule, reason };
}

// Pick one engine per process. A failure during a run must never silently change engines.
export function selectBackend(
  mode: string = process.env.TESTPIGEON_ENGINE ?? 'auto',
  platform: string = process.platform,
  arch: string = process.arch,
  run = compareBundled,
  load: () => Tables = () => evaluate(bundled),
): Backend {
  if (!['auto', 'rattle', 'typescript'].includes(mode)) {
    throw new Error('TESTPIGEON_ENGINE must be auto, rattle or typescript');
  }
  const portable = (reason?: string) => engine('TypeScript', portableTables, reason);
  if (mode === 'typescript') return portable();
  if (platform !== 'linux' || arch !== 'x64') {
    if (mode === 'rattle') throw new Error('Rattle requires Linux x86-64');
    return portable();
  }
  const probe = run(combinations);
  if (probe.observed === null && probe.unavailable && mode === 'auto') return portable(probe.error);
  if (checked(probe).length !== combinations.length) throw new Error('Incomplete Rattle startup check');
  const tables = load();
  for (const key of rules) {
    if (tables[key] !== portableTables[key]) throw Error('Rattle core mismatch for ' + key);
  }
  console.info('TestPigeon: Rattle loaded %d rules, %d decisions', rules.length, Object.values(tables).join('').length);
  return engine('Rattle', tables);
}

let active: Backend | undefined;
export const backend = () => active ??= selectBackend();
export const decideStage = (facts: Facts) => backend().decide(facts);
export const rule: Backend['rule'] = (key, input) => backend().rule(key, input);
