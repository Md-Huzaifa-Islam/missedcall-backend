import { DateTime, Interval } from 'luxon';

/**
 * Pure availability engine. Everything is computed in the business timezone and returned
 * as UTC instants, so DST transitions are handled by Luxon rather than by offset arithmetic.
 */

export interface DayHours {
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  /** Local "HH:MM". */
  start: string;
  end: string;
}

export interface StaffInput {
  id: string;
  name: string;
  hours: DayHours[];
}

export interface BusyRange {
  staffId: string;
  start: Date;
  /** Exclusive end, including the buffer of the booking that occupies it. */
  end: Date;
}

export interface AvailabilityInput {
  timezone: string;
  openingHours: DayHours[];
  /** Active staff qualified for the service. */
  staff: StaffInput[];
  service: { durationMin: number; bufferMin: number };
  busy: BusyRange[];
  from: Date;
  to: Date;
  now: Date;
  staffId?: string;
  leadTimeMin?: number;
  stepMin?: number;
}

export interface Slot {
  start: Date;
  end: Date;
  staffId: string;
  staffName: string;
}

export const DEFAULT_LEAD_TIME_MIN = 60;
export const DEFAULT_STEP_MIN = 15;
const MAX_RANGE_DAYS = 31;

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/** Local wall-clock minute → instant, or null when that wall time doesn't exist (spring forward). */
function localInstant(day: DateTime, minuteOfDay: number): DateTime | null {
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const dt = day.set({ hour, minute, second: 0, millisecond: 0 });
  return dt.hour === hour && dt.minute === minute ? dt : null;
}

/** Every bookable (start, staff) pair in [from, to), in time order then staff order. */
export function allSlots(input: AvailabilityInput): Slot[] {
  const tz = input.timezone;
  const step = input.stepMin ?? DEFAULT_STEP_MIN;
  const lead = input.leadTimeMin ?? DEFAULT_LEAD_TIME_MIN;
  const earliest = Math.max(input.from.getTime(), input.now.getTime() + lead * 60_000);
  const latest = input.to.getTime();
  const durMs = input.service.durationMin * 60_000;
  const blockMs = (input.service.durationMin + input.service.bufferMin) * 60_000;
  const staffList = input.staff
    .filter((s) => !input.staffId || s.id === input.staffId)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  const busyBy = new Map<string, BusyRange[]>();
  for (const b of input.busy) {
    const list = busyBy.get(b.staffId) ?? [];
    list.push(b);
    busyBy.set(b.staffId, list);
  }

  const out: Slot[] = [];
  let day = DateTime.fromMillis(earliest, { zone: tz }).startOf('day');
  const lastDay = DateTime.fromMillis(latest, { zone: tz }).startOf('day');
  for (let i = 0; i <= MAX_RANGE_DAYS && day <= lastDay; i++, day = day.plus({ days: 1 })) {
    const open = input.openingHours.find((h) => h.weekday === day.weekday);
    if (!open) continue;
    const perStaff = staffList.flatMap((s) => {
      const h = s.hours.find((x) => x.weekday === day.weekday);
      if (!h) return [];
      const start = Math.max(minutesOf(open.start), minutesOf(h.start));
      const end = Math.min(minutesOf(open.end), minutesOf(h.end));
      return end > start ? [{ staff: s, start, end }] : [];
    });
    const starts = new Map<number, Slot[]>();
    for (const w of perStaff) {
      const first = Math.ceil(w.start / step) * step;
      for (let m = first; m + input.service.durationMin <= w.end; m += step) {
        const at = localInstant(day, m);
        if (!at) continue;
        const startMs = at.toMillis();
        // The service must also end inside the window in real (not wall-clock) time.
        const windowEnd = localInstant(day, w.end) ?? at.plus({ minutes: w.end - m });
        if (startMs + durMs > windowEnd.toMillis()) continue;
        if (startMs < earliest || startMs >= latest) continue;
        const clash = (busyBy.get(w.staff.id) ?? []).some(
          (b) => startMs < b.end.getTime() && b.start.getTime() < startMs + blockMs,
        );
        if (clash) continue;
        const list = starts.get(startMs) ?? [];
        list.push({
          start: new Date(startMs),
          end: new Date(startMs + durMs),
          staffId: w.staff.id,
          staffName: w.staff.name,
        });
        starts.set(startMs, list);
      }
    }
    for (const t of [...starts.keys()].sort((a, b) => a - b)) out.push(...starts.get(t)!);
  }
  return out;
}

/**
 * Up to `limit` options: one staff member per start time (fewest bookings that day first, then
 * name), spaced at least max(60 min, duration) apart so the caller gets real choices.
 */
export function findSlots(input: AvailabilityInput, limit = 5): Slot[] {
  const slots = allSlots(input);
  const gapMs = Math.max(60, input.service.durationMin) * 60_000;
  const load = new Map<string, number>();
  for (const b of input.busy) {
    const key = `${b.staffId}:${DateTime.fromJSDate(b.start, { zone: input.timezone }).toISODate()}`;
    load.set(key, (load.get(key) ?? 0) + 1);
  }
  const byStart = new Map<number, Slot[]>();
  for (const s of slots) {
    const list = byStart.get(s.start.getTime()) ?? [];
    list.push(s);
    byStart.set(s.start.getTime(), list);
  }
  const picked: Slot[] = [];
  let lastPicked = -Infinity;
  for (const [t, options] of [...byStart.entries()].sort((a, b) => a[0] - b[0])) {
    if (picked.length >= limit) break;
    if (t - lastPicked < gapMs) continue;
    const date = DateTime.fromMillis(t, { zone: input.timezone }).toISODate();
    const best = [...options].sort(
      (a, b) => (load.get(`${a.staffId}:${date}`) ?? 0) - (load.get(`${b.staffId}:${date}`) ?? 0),
    )[0]!;
    picked.push(best);
    lastPicked = t;
  }
  return picked;
}

export type SlotCheck =
  { ok: true; slot: Slot } | { ok: false; reason: 'OUTSIDE_HOURS' | 'TAKEN' | 'TOO_SOON' };

/** Is this exact start bookable with this staff member? (Used to re-check before writing.) */
export function checkSlot(
  input: Omit<AvailabilityInput, 'from' | 'to'>,
  start: Date,
  staffId: string,
): SlotCheck {
  const lead = input.leadTimeMin ?? DEFAULT_LEAD_TIME_MIN;
  if (start.getTime() < input.now.getTime() + lead * 60_000)
    return { ok: false, reason: 'TOO_SOON' };
  const base = {
    ...input,
    staffId,
    from: start,
    to: new Date(start.getTime() + 60_000),
    leadTimeMin: lead,
  };
  const withoutBusy = allSlots({ ...base, busy: [] }).find(
    (s) => s.start.getTime() === start.getTime(),
  );
  if (!withoutBusy) return { ok: false, reason: 'OUTSIDE_HOURS' };
  const free = allSlots(base).find((s) => s.start.getTime() === start.getTime());
  return free ? { ok: true, slot: free } : { ok: false, reason: 'TAKEN' };
}

/** "Fri 14 Nov, 3:30 PM" in the business timezone. */
export function formatSlot(start: Date, timezone: string): string {
  return DateTime.fromJSDate(start, { zone: timezone }).toFormat('ccc d LLL, h:mm a');
}

export function formatRange(from: Date, to: Date, timezone: string): string {
  const a = DateTime.fromJSDate(from, { zone: timezone });
  const b = DateTime.fromJSDate(to, { zone: timezone }).minus({ milliseconds: 1 });
  const interval = Interval.fromDateTimes(a, b);
  if (a.hasSame(b, 'day')) {
    const startOfDay = a.equals(a.startOf('day'));
    return startOfDay
      ? a.toFormat('ccc d LLL')
      : `${a.toFormat('ccc d LLL')} after ${a.toFormat('h:mm a')}`;
  }
  return interval.isValid
    ? `${a.toFormat('ccc d LLL')} – ${b.toFormat('ccc d LLL')}`
    : a.toFormat('ccc d LLL');
}
