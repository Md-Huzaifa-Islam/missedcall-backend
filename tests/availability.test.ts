import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';

import {
  allSlots,
  checkSlot,
  findSlots,
  formatSlot,
  type AvailabilityInput,
  type DayHours,
} from '../src/server/availability/engine.js';

const NY = 'America/New_York';
const week = (start: string, end: string, days = [1, 2, 3, 4, 5, 6, 7]): DayHours[] =>
  days.map((weekday) => ({ weekday, start, end }));
const at = (iso: string, zone = NY) => DateTime.fromISO(iso, { zone }).toJSDate();
const local = (d: Date, zone = NY) =>
  DateTime.fromJSDate(d, { zone }).toFormat('ccc yyyy-MM-dd HH:mm ZZ');

function input(over: Partial<AvailabilityInput> = {}): AvailabilityInput {
  return {
    timezone: NY,
    openingHours: week('09:00', '17:00'),
    staff: [
      { id: 'mia', name: 'Mia', hours: week('09:00', '17:00') },
      { id: 'ana', name: 'Ana', hours: week('12:00', '17:00') },
    ],
    service: { durationMin: 60, bufferMin: 0 },
    busy: [],
    from: at('2026-11-10T00:00'),
    to: at('2026-11-11T00:00'),
    now: at('2026-11-01T08:00'),
    ...over,
  };
}

describe('availability engine', () => {
  it('intersects opening hours with staff hours', () => {
    const slots = allSlots(input());
    const mia = slots.filter((s) => s.staffId === 'mia');
    const ana = slots.filter((s) => s.staffId === 'ana');
    expect(local(mia[0]!.start)).toBe('Tue 2026-11-10 09:00 -05:00');
    expect(local(mia.at(-1)!.start)).toBe('Tue 2026-11-10 16:00 -05:00');
    expect(local(ana[0]!.start)).toBe('Tue 2026-11-10 12:00 -05:00');
    // 15-minute grid, service must finish by close.
    expect(mia).toHaveLength(29);
  });

  it('respects a shop closed on a weekday and staff days off', () => {
    const closedTue = allSlots(input({ openingHours: week('09:00', '17:00', [1, 3, 4, 5]) }));
    expect(closedTue).toHaveLength(0);
    const miaOff = allSlots(
      input({ staff: [{ id: 'mia', name: 'Mia', hours: week('09:00', '17:00', [1]) }] }),
    );
    expect(miaOff).toHaveLength(0);
  });

  it('blocks existing bookings including the buffer of both bookings', () => {
    const busy = [{ staffId: 'mia', start: at('2026-11-10T10:00'), end: at('2026-11-10T11:15') }];
    const slots = allSlots(
      input({ service: { durationMin: 60, bufferMin: 15 }, busy, staff: [input().staff[0]!] }),
    ).map((s) => DateTime.fromJSDate(s.start, { zone: NY }).toFormat('HH:mm'));
    // 9:00 would run (with its buffer) until 10:15 → clashes; 8:45 isn't open; first after is 11:15.
    expect(slots).not.toContain('09:00');
    expect(slots).not.toContain('10:30');
    expect(slots).not.toContain('11:00');
    expect(slots).toContain('11:15');
  });

  it('honours the lead time from now', () => {
    const slots = allSlots(input({ now: at('2026-11-10T11:10'), staff: [input().staff[0]!] }));
    expect(local(slots[0]!.start)).toBe('Tue 2026-11-10 12:15 -05:00');
  });

  it('returns up to 5 spread options, preferring the less busy staff member', () => {
    const busy = [{ staffId: 'mia', start: at('2026-11-10T09:00'), end: at('2026-11-10T10:00') }];
    const options = findSlots(input({ busy, from: at('2026-11-10T12:00') }));
    expect(options).toHaveLength(5);
    expect(
      options.map((o) => DateTime.fromJSDate(o.start, { zone: NY }).toFormat('HH:mm')),
    ).toEqual(['12:00', '13:00', '14:00', '15:00', '16:00']);
    expect(options[0]!.staffName).toBe('Ana');
  });

  it('filters by a requested staff member', () => {
    expect(new Set(findSlots(input({ staffId: 'ana' })).map((s) => s.staffId))).toEqual(
      new Set(['ana']),
    );
  });

  it('checks a single slot: ok, taken, outside hours, too soon', () => {
    const busy = [{ staffId: 'mia', start: at('2026-11-10T10:00'), end: at('2026-11-10T11:00') }];
    const base = { ...input({ busy }) };
    expect(checkSlot(base, at('2026-11-10T09:00'), 'mia').ok).toBe(true);
    expect(checkSlot(base, at('2026-11-10T10:30'), 'mia')).toEqual({ ok: false, reason: 'TAKEN' });
    expect(checkSlot(base, at('2026-11-10T10:30'), 'ana')).toEqual({
      ok: false,
      reason: 'OUTSIDE_HOURS',
    });
    expect(checkSlot(base, at('2026-11-10T16:30'), 'mia')).toEqual({
      ok: false,
      reason: 'OUTSIDE_HOURS',
    });
    expect(
      checkSlot({ ...base, now: at('2026-11-10T08:30') }, at('2026-11-10T09:00'), 'mia'),
    ).toEqual({
      ok: false,
      reason: 'TOO_SOON',
    });
  });

  it('formats labels in the business timezone', () => {
    expect(formatSlot(at('2026-11-14T15:30'), NY)).toBe('Sat 14 Nov, 3:30 PM');
    expect(formatSlot(at('2026-11-14T15:30'), 'Europe/London')).toBe('Sat 14 Nov, 8:30 PM');
  });
});

describe('availability across DST', () => {
  it('keeps local opening times on the spring-forward day (UTC offset changes)', () => {
    const day = (iso: string) =>
      allSlots(
        input({
          from: at(`${iso}T00:00`),
          to: at(`${iso}T23:59`),
          now: at('2026-03-01T00:00'),
          staff: [input().staff[0]!],
        }),
      );
    const before = day('2026-03-07');
    const after = day('2026-03-08');
    expect(local(before[0]!.start)).toBe('Sat 2026-03-07 09:00 -05:00');
    expect(local(after[0]!.start)).toBe('Sun 2026-03-08 09:00 -04:00');
    expect(before[0]!.start.toISOString()).toBe('2026-03-07T14:00:00.000Z');
    expect(after[0]!.start.toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(after).toHaveLength(before.length);
  });

  it('skips wall-clock times that do not exist when clocks spring forward', () => {
    const night = allSlots(
      input({
        openingHours: week('00:00', '05:00'),
        staff: [{ id: 'mia', name: 'Mia', hours: week('00:00', '05:00') }],
        service: { durationMin: 30, bufferMin: 0 },
        from: at('2026-03-08T00:00'),
        to: at('2026-03-08T06:00'),
        now: at('2026-03-01T00:00'),
      }),
    );
    const labels = night.map((s) => DateTime.fromJSDate(s.start, { zone: NY }).toFormat('HH:mm'));
    expect(labels.some((l) => l.startsWith('02:'))).toBe(false);
    // Wall-clock starts 00:00–04:30 (19) minus the four 02:xx times that don't exist = 15.
    expect(night).toHaveLength(15);
    const instants = night.map((s) => s.start.getTime());
    expect(new Set(instants).size).toBe(instants.length);
  });

  it('produces unique, increasing instants when clocks fall back', () => {
    const night = allSlots(
      input({
        openingHours: week('00:00', '04:00'),
        staff: [{ id: 'mia', name: 'Mia', hours: week('00:00', '04:00') }],
        service: { durationMin: 30, bufferMin: 0 },
        from: at('2026-11-01T00:00'),
        to: at('2026-11-01T06:00'),
        now: at('2026-10-01T00:00'),
      }),
    );
    const instants = night.map((s) => s.start.getTime());
    expect(instants).toEqual([...instants].sort((a, b) => a - b));
    expect(new Set(instants).size).toBe(instants.length);
    expect(local(night.at(-1)!.start)).toBe('Sun 2026-11-01 03:30 -05:00');
  });

  it('a booking held across the fall-back hour blocks the right real time', () => {
    // 1:30 EDT (05:30Z) → busy for 60 real minutes, until 1:30 EST (06:30Z).
    const busy = [
      {
        staffId: 'mia',
        start: new Date('2026-11-01T05:30:00Z'),
        end: new Date('2026-11-01T06:30:00Z'),
      },
    ];
    const night = allSlots(
      input({
        openingHours: week('00:00', '04:00'),
        staff: [{ id: 'mia', name: 'Mia', hours: week('00:00', '04:00') }],
        service: { durationMin: 30, bufferMin: 0 },
        busy,
        from: at('2026-11-01T00:00'),
        to: at('2026-11-01T06:00'),
        now: at('2026-10-01T00:00'),
      }),
    );
    for (const s of night) {
      const t = s.start.getTime();
      expect(t + 30 * 60_000 <= busy[0]!.start.getTime() || t >= busy[0]!.end.getTime()).toBe(true);
    }
  });
});
