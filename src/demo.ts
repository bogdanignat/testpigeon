import { compare } from './rattle.ts';
import type { Facts } from './stage.ts';

const ready: Facts = {
  largePassed: true, smallPassed: true, smallAfterLarge: true,
  replayPassed: true, replayAfterSmall: true, needsReplay: true,
};
const examples = [
  ['Large model failed', { ...ready, largePassed: false }],
  ['Small model started early', { ...ready, smallAfterLarge: false }],
  ['Replay failed', { ...ready, replayPassed: false }],
  ['Visual case, no replay needed', { ...ready, needsReplay: false, replayPassed: false }],
  ['All stages passed', ready],
] as const;

const result = compare(examples.map(([, facts]) => facts));
if (result.error) console.error(result.error);
console.table(examples.map(([scenario], i) => ({
  scenario, TypeScript: result.expected[i], Rattle: result.observed?.[i] ?? 'unavailable',
})));
if (result.expected.some((stage, i) => stage !== result.observed?.[i])) process.exitCode = 1;
