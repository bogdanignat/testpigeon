import type { Facts } from './stage.ts';

export const combinations: Facts[] = Array.from({ length: 64 }, (_, n) => ({
  largePassed: Boolean(n & 32),
  smallPassed: Boolean(n & 16),
  smallAfterLarge: Boolean(n & 8),
  replayPassed: Boolean(n & 4),
  replayAfterSmall: Boolean(n & 2),
  needsReplay: Boolean(n & 1),
}));
