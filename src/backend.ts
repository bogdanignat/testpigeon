import { combinations } from './cases.ts';
import { streams } from './streams.ts';
import { bind, rules, type Request, type Tables } from './core.ts';
import { portable as portableTables } from './portable.ts';
import { connect, compareBundled, type Comparison } from './rattle.ts';
import { spec } from './spec.ts';
import type { Facts, Stage } from './stage.ts';

function checked(result: Comparison): Stage[] {
  if (result.observed === null) throw new Error('Rattle worker: ' + result.error);
  if (result.expected.length !== result.observed.length ||
      result.expected.some((stage, i) => stage !== result.observed[i])) {
    throw new Error('Rattle disagrees with the TypeScript stage rules');
  }
  return result.observed;
}

type Backend = ReturnType<typeof streams> & {
  name: 'Rattle' | 'TypeScript';
  reason?: string;
  decide: (facts: Facts) => Stage;
  rule: ReturnType<typeof bind>;
};

function engine(name: Backend['name'], source: Tables | Request, reason?: string): Backend {
  const rule = bind(source);
  const decide = (facts: Facts) => rule('next_stage', {
    large: facts.largePassed, small: facts.smallPassed, ordered: facts.smallAfterLarge,
    replay: facts.replayPassed, after: facts.replayAfterSmall, required: facts.needsReplay,
  });
  return { name, decide, rule, reason, ...streams(rule, typeof source === 'function' ? source : undefined) };
}

// Pick one engine per process. A failure during a run must never silently change engines.
export function selectBackend(
  mode: string = process.env.TESTPIGEON_ENGINE ?? 'auto',
  platform: string = process.platform,
  arch: string = process.arch,
  run = compareBundled,
  open: () => Request = connect,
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
  const request = open();
  if (request('[\n:110000b\n:110000a\n]\n') !== '2' || request('#\n%1\n') !== '0,0,0,0' ||
      request('{\n:1100100\n}\n') !== '2,1') {
    throw Error('Rattle coordinator failed startup check');
  }
  const coreRules = rules.filter((key) => !spec[key].tag.startsWith(':')).length;
  const apiRules = rules.length - coreRules;
  console.info('TestPigeon: Rattle coordinator ready, %d rules, %d API decisions', coreRules, apiRules);
  return engine('Rattle', request);
}

let active: Backend | undefined;
export const backend = () => active ??= selectBackend();
export const decideStage = (facts: Facts) => backend().decide(facts);
export const rule: Backend['rule'] = (key, input) => backend().rule(key, input);
