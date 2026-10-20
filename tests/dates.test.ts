import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';

import { parseWhen } from '../src/server/agent/dates.js';

const NY = 'America/New_York';
// Wednesday 11 Nov 2026, 10:00 in New York.
const NOW = DateTime.fromISO('2026-11-11T10:00', { zone: NY }).toJSDate();
const fmt = (d: Date, tz = NY) => DateTime.fromJSDate(d, { zone: tz }).toFormat('yyyy-MM-dd HH:mm');

describe('parseWhen', () => {
  it('"tomorrow after 3" → tomorrow 15:00 until midnight, local time', () => {
    const p = parseWhen('tomorrow after 3', NY, NOW)!;
    expect(fmt(p.from)).toBe('2026-11-12 15:00');
    expect(fmt(p.to)).toBe('2026-11-13 00:00');
    expect(p.label).toBe('Thu 12 Nov after 3:00 PM');
    expect(p.exact).toBeNull();
    expect(p.ambiguous).toBeNull();
  });

  it('"next Friday" → a whole day', () => {
    const p = parseWhen('can I come in next Friday?', NY, NOW)!;
    expect(fmt(p.from).slice(0, 10)).toMatch(/2026-11-(13|20)/);
    expect(p.label).toMatch(/^Fri (13|20) Nov$/);
  });

  it('"Friday at 3:30pm" → exact time', () => {
    const p = parseWhen('Friday at 3:30pm', NY, NOW)!;
    expect(fmt(p.exact!)).toBe('2026-11-13 15:30');
    expect(p.label).toBe('Fri 13 Nov at 3:30 PM');
  });

  it('a bare "at 3" means 3 PM, today if still ahead', () => {
    const p = parseWhen('at 3', NY, NOW)!;
    expect(fmt(p.exact!)).toBe('2026-11-11 15:00');
  });

  it('time-of-day windows', () => {
    const p = parseWhen('saturday morning', NY, NOW)!;
    expect(fmt(p.from)).toBe('2026-11-14 08:00');
    expect(fmt(p.to)).toBe('2026-11-14 12:00');
    expect(p.label).toBe('Sat 14 Nov (morning)');
    expect(parseWhen('tomorrow before 11am', NY, NOW)!.label).toBe('Thu 12 Nov before 11:00 AM');
  });

  it('"next week" is a range that must be confirmed', () => {
    const p = parseWhen('sometime next week', NY, NOW)!;
    expect(p.ambiguous).toBe('WEEK');
    expect(fmt(p.from)).toBe('2026-11-16 00:00');
    expect(fmt(p.to)).toBe('2026-11-23 00:00');
    expect(p.label).toBe('the week of Mon 16 Nov');
  });

  it('"3/4" is ambiguous (month/day order) and read as US', () => {
    const p = parseWhen('how about 12/4', NY, NOW)!;
    expect(p.ambiguous).toBe('DAY_MONTH_ORDER');
    expect(p.label).toBe('Fri 4 Dec');
    expect(parseWhen('12/24', NY, NOW)!.ambiguous).toBeNull();
  });

  it('this weekend', () => {
    const p = parseWhen('this weekend', NY, NOW)!;
    expect(fmt(p.from)).toBe('2026-11-14 00:00');
    expect(p.label).toBe('Sat 14 – Sun 15 Nov');
  });

  it('uses the business timezone, not the server one', () => {
    // 23:30 on Wed in New York is already Thursday in UTC; "tomorrow" is still Thursday locally.
    const late = DateTime.fromISO('2026-11-11T23:30', { zone: NY }).toJSDate();
    const p = parseWhen('tomorrow', NY, late)!;
    expect(fmt(p.from)).toBe('2026-11-12 00:00');
    const tokyo = parseWhen('tomorrow', 'Asia/Tokyo', late)!;
    expect(fmt(tokyo.from, 'Asia/Tokyo')).toBe('2026-11-13 00:00');
  });

  it('crosses a DST change correctly ("Sunday at 10am" after fall back)', () => {
    const before = DateTime.fromISO('2026-10-30T12:00', { zone: NY }).toJSDate();
    const p = parseWhen('Sunday at 10am', NY, before)!;
    expect(p.exact!.toISOString()).toBe('2026-11-01T15:00:00.000Z'); // EST, UTC-5
  });

  it('returns null for text without a date', () => {
    expect(parseWhen('do you have parking?', NY, NOW)).toBeNull();
  });
});
