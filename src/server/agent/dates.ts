import * as chrono from 'chrono-node';
import { DateTime } from 'luxon';

/**
 * Natural-language dates ("tomorrow after 3", "next Friday", "3/4") parsed in the business
 * timezone. chrono-node works on the business's wall clock (a UTC Date carrying local fields)
 * and only its components are used, which are then placed in the zone with Luxon.
 */

export type Ambiguity = 'WEEK' | 'DAY_MONTH_ORDER';

export interface ParsedWhen {
  text: string;
  from: Date;
  to: Date;
  /** Set when the caller named a precise time ("Friday at 3pm"). */
  exact: Date | null;
  label: string;
  /** Reason to confirm the interpretation before offering slots. */
  ambiguous: Ambiguity | null;
}

const WINDOWS: Record<string, [number, number]> = {
  morning: [8 * 60, 12 * 60],
  afternoon: [12 * 60, 17 * 60],
  evening: [17 * 60, 21 * 60],
  tonight: [17 * 60, 21 * 60],
};

const DAY_FMT = 'ccc d LLL';
const TIME_FMT = 'h:mm a';

/** Hours without am/pm: 1–7 mean afternoon (nobody books a haircut at 3 AM). */
function inferHour(h: number, meridiem?: string): number {
  const m = meridiem?.toLowerCase();
  if (m?.startsWith('p') && h < 12) return h + 12;
  if (m?.startsWith('a') && h === 12) return 0;
  if (!m && h >= 1 && h <= 7) return h + 12;
  return h;
}

export function parseWhen(text: string, timezone: string, now: Date): ParsedWhen | null {
  const local = DateTime.fromJSDate(now, { zone: timezone });
  const lower = text.toLowerCase();

  // "next week" / "this week": a range, but which days the caller means is a guess → confirm.
  const week = /\b(this|next)\s+week\b/.exec(lower);
  if (week) {
    const monday = local.startOf('week').plus({ weeks: week[1] === 'next' ? 1 : 0 });
    const from = week[1] === 'this' ? local.startOf('day') : monday;
    const to = monday.plus({ weeks: 1 });
    return {
      text,
      from: from.toJSDate(),
      to: to.toJSDate(),
      exact: null,
      label: `the week of ${monday.toFormat(DAY_FMT)}`,
      ambiguous: 'WEEK',
    };
  }
  const weekend = /\b(this|next)?\s*weekend\b/.exec(lower);
  if (weekend) {
    let sat = local.set({ weekday: 6 }).startOf('day');
    if (sat.plus({ days: 2 }) <= local) sat = sat.plus({ weeks: 1 });
    if (
      weekend[1] === 'next' &&
      sat.diff(local.startOf('day'), 'days').days < 7 &&
      local.weekday < 6
    )
      sat = sat.plus({ weeks: 1 });
    return {
      text,
      from: sat.toJSDate(),
      to: sat.plus({ days: 2 }).toJSDate(),
      exact: null,
      label: `${sat.toFormat('ccc d')} – ${sat.plus({ days: 1 }).toFormat(DAY_FMT)}`,
      ambiguous: null,
    };
  }

  // "after 3", "before 11:30am" bound the day; strip them so chrono only sees the day.
  let afterMin: number | null = null;
  let beforeMin: number | null = null;
  let rest = lower.replace(
    /\b(after|before|from)\s+(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/g,
    (_m, kind: string, h: string, mm: string | undefined, mer: string | undefined) => {
      const minutes = inferHour(Number(h), mer?.replace(/\./g, '')) * 60 + Number(mm ?? 0);
      if (kind === 'before') beforeMin = minutes;
      else afterMin = minutes;
      return ' ';
    },
  );
  const windowKey = Object.keys(WINDOWS).find((k) => new RegExp(`\\b${k}\\b`).test(rest));
  if (windowKey) rest = rest.replace(new RegExp(`\\b${windowKey}\\b`), ' ');

  // "3/4": month/day or day/month? Interpret as US but ask.
  let ambiguous: Ambiguity | null = null;
  const slash = /\b(\d{1,2})\/(\d{1,2})\b/.exec(rest);
  if (slash && Number(slash[1]) <= 12 && Number(slash[2]) <= 12 && slash[1] !== slash[2]) {
    ambiguous = 'DAY_MONTH_ORDER';
  }

  const ref = new Date(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute));
  const result = chrono.parse(rest, { instant: ref, timezone: 0 }, { forwardDate: true })[0];
  const hasBounds = afterMin !== null || beforeMin !== null || windowKey !== undefined;
  if (!result && !hasBounds) return null;

  let day = local.startOf('day');
  let exactMin: number | null = null;
  if (result) {
    const s = result.start;
    const dayKnown = s.isCertain('day') || s.isCertain('weekday') || s.isCertain('month');
    if (dayKnown || !s.isCertain('hour')) {
      day = DateTime.fromObject(
        {
          year: s.get('year') ?? local.year,
          month: s.get('month') ?? local.month,
          day: s.get('day') ?? local.day,
        },
        { zone: timezone },
      );
    }
    if (s.isCertain('hour')) {
      const meridiem = s.isCertain('meridiem')
        ? s.get('meridiem') === 1
          ? 'pm'
          : 'am'
        : undefined;
      const hour = meridiem ? (s.get('hour') ?? 0) : inferHour(s.get('hour') ?? 0);
      exactMin = hour * 60 + (s.get('minute') ?? 0);
      // A bare time that already passed today means tomorrow.
      const today = day.set({ hour: Math.floor(exactMin / 60), minute: exactMin % 60 });
      if (!dayKnown && today <= local) day = day.plus({ days: 1 });
    }
  }
  if (!day.isValid) return null;

  // Wall-clock arithmetic (set, not plus), so 10:00 stays 10:00 on a DST-change day.
  const at = (min: number) =>
    day
      .plus({ days: Math.floor(min / 1440) })
      .set({ hour: Math.floor((min % 1440) / 60), minute: min % 60 });
  let from = day;
  let to = day.plus({ days: 1 });
  let label = day.toFormat(DAY_FMT);
  let exact: Date | null = null;
  if (exactMin !== null && !hasBounds) {
    exact = at(exactMin).toJSDate();
    from = at(exactMin);
    to = at(exactMin).plus({ minutes: 1 });
    label = `${day.toFormat(DAY_FMT)} at ${at(exactMin).toFormat(TIME_FMT)}`;
  } else if (windowKey) {
    const [a, b] = WINDOWS[windowKey]!;
    from = at(a);
    to = at(b);
    label = `${day.toFormat(DAY_FMT)} (${windowKey === 'tonight' ? 'evening' : windowKey})`;
  } else if (afterMin !== null || beforeMin !== null) {
    if (afterMin !== null) from = at(afterMin);
    if (beforeMin !== null) to = at(beforeMin);
    label =
      afterMin !== null && beforeMin !== null
        ? `${day.toFormat(DAY_FMT)} between ${from.toFormat(TIME_FMT)} and ${to.toFormat(TIME_FMT)}`
        : afterMin !== null
          ? `${day.toFormat(DAY_FMT)} after ${from.toFormat(TIME_FMT)}`
          : `${day.toFormat(DAY_FMT)} before ${to.toFormat(TIME_FMT)}`;
  }
  if (to <= from) return null;
  return { text, from: from.toJSDate(), to: to.toJSDate(), exact, label, ambiguous };
}
