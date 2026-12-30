import type { RandomSource } from './random-source';
import { REPORT_FIELD_LIMITS } from './schema';

// Draw once per expanded, nominal record. Keep the unrounded input until
// after scaling, including JS toFixed's behaviour at decimal boundaries,
// while clamping to the PDF/schema length bounds [0.1, REPORT_FIELD_LIMITS.length].
export function reportLength(metres: number, random?: RandomSource): number {
  const value = random ? metres * (0.97 + random.next() * 0.06) : metres;
  return Math.min(REPORT_FIELD_LIMITS.length, Math.max(0.1, Number(value.toFixed(1))));
}
