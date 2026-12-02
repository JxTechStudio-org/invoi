/** Asia/Riyadh is UTC+3 all year (no daylight saving time). */
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The UTC instant of the most recent midnight in Riyadh, i.e. 21:00 UTC of the previous
 * UTC day when `now` is before 21:00 UTC, otherwise 21:00 UTC of the same UTC day.
 */
export function startOfRiyadhDay(now: Date): Date {
  const riyadhMs = now.getTime() + RIYADH_OFFSET_MS;
  const riyadhMidnightMs = riyadhMs - (((riyadhMs % DAY_MS) + DAY_MS) % DAY_MS);
  return new Date(riyadhMidnightMs - RIYADH_OFFSET_MS);
}
