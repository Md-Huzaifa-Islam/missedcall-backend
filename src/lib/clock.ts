import { Settings } from 'luxon';

/**
 * The application clock. Production uses the real time; the seed replays 30 days of history
 * through the real pipeline by moving this clock (Luxon's `DateTime.now()` follows it too).
 */
let override: (() => Date) | undefined;

export function now(): Date {
  return override ? override() : new Date();
}

export function setClock(fn: (() => Date) | undefined): void {
  override = fn;
  Settings.now = fn ? () => fn().getTime() : () => Date.now();
}
