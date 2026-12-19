import { combinations } from './cases.ts';
import { compare, compareBundled, type Comparison } from './rattle.ts';
import { encode, nextStage, type Facts, type Stage } from './stage.ts';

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
};

// Pick one engine per process. A failure during a run must never silently change engines.
export function selectBackend(
  mode: string = process.env.TESTPIGEON_ENGINE ?? 'auto',
  platform: string = process.platform,
  arch: string = process.arch,
  run = compareBundled,
): Backend {
  if (!['auto', 'rattle', 'typescript'].includes(mode)) {
    throw new Error('TESTPIGEON_ENGINE must be auto, rattle or typescript');
  }
  const portable = (reason?: string): Backend => ({ name: 'TypeScript', reason, decide: nextStage });
  if (mode === 'typescript') return portable();
  if (platform !== 'linux' || arch !== 'x64') {
    if (mode === 'rattle') throw new Error('Rattle requires Linux x86-64');
    return portable();
  }
  const probe = run(combinations);
  if (probe.observed === null && probe.unavailable && mode === 'auto') return portable(probe.error);
  if (checked(probe).length !== combinations.length) throw new Error('Incomplete Rattle startup check');
  return { name: 'Rattle', decide: stageBackend(run) };
}

// Many rows in one view share the same six booleans. Never cache case IDs or evidence.
export function stageBackend(run = compare, now = () => performance.now()) {
  const cache = new Map<string, { stage: Stage; until: number }>();
  return (facts: Facts): Stage => {
    const key = encode(facts);
    const cached = cache.get(key);
    if (cached && cached.until > now()) return cached.stage;
    const [stage] = checked(run([facts]));
    if (!cache.size) console.error('TestPigeon: Rattle served the first stage decision');
    cache.set(key, { stage, until: now() + 5000 });
    return stage;
  };
}

let active: Backend | undefined;
export const backend = () => active ??= selectBackend();
export const decideStage = (facts: Facts) => backend().decide(facts);
