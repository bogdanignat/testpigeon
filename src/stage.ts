export type Stage = 'large' | 'small' | 'playwright' | 'complete';

// The host selects the latest attempt for each stage of the same case revision.
// It checks model evidence, timestamps and DB verification before sending these facts.
export interface Facts {
  largePassed: boolean;
  smallPassed: boolean;
  smallAfterLarge: boolean;
  replayPassed: boolean;
  replayAfterSmall: boolean;
  needsReplay: boolean;
}

export function nextStage(facts: Facts): Stage {
  if (!facts.largePassed) return 'large';
  if (!(facts.smallPassed && facts.smallAfterLarge)) return 'small';
  if (!facts.needsReplay || (facts.replayPassed && facts.replayAfterSmall)) return 'complete';
  return 'playwright';
}

export function encode(facts: Facts): string {
  const values = [
    facts.largePassed, facts.smallPassed, facts.smallAfterLarge,
    facts.replayPassed, facts.replayAfterSmall, facts.needsReplay,
  ];
  if (values.some(v => typeof v !== 'boolean')) throw new TypeError('Expected six booleans');
  return values.map(Number).join('') + '\n';
}
