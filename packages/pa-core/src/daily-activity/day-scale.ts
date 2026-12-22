import { localTime, type LocalDay } from "./local-day.js";

/** One instant with its local label. The offset tells repeated clock times apart. */
export interface LocalInstant { at: string; date: string; time: string; offset: string }

export interface DayTick {
  /** Share of the true interval between the two local date boundaries. */
  fraction: number;
  /** The local clock time. The closing boundary is "24:00". */
  time: string;
  offset: string;
  /** Major ticks carry the visible labels: every third hour and both edges. */
  major: boolean;
}

export interface DayScale {
  start: LocalInstant;
  /** The first instant of the next date. */
  end: LocalInstant;
  hours: number;
  /** Where the evidence stops. 1 for an elapsed day. */
  untilFraction: number;
  /** True when the UTC offset changes during the day, so labels must show it. */
  offsetChanges: boolean;
  ticks: DayTick[];
}

const HOUR = 3_600_000, QUARTER = HOUR / 4;

export function localInstant(at: number, timezone: string): LocalInstant {
  return { at: new Date(at).toISOString(), ...localTime(at, timezone) };
}

/** Position on the day, clipped to its edges. Every mark and tick uses this. */
export function dayFraction(day: LocalDay, at: number): number {
  return Math.min(1, Math.max(0, (at - day.start) / (day.end - day.start)));
}

/** Whole local hours that really occur. A skipped hour has no tick, and a
 * repeated hour has two with different offsets. */
export function dayScale(day: LocalDay): DayScale {
  const ticks: DayTick[] = [], offsets = new Set<string>();
  // Quarter hours also find the whole hours of zones with half-hour offsets.
  for (let at = day.start; at < day.end; at += QUARTER) {
    const { time, offset } = localTime(at, day.timezone);
    offsets.add(offset);
    if (time.endsWith(":00:00")) ticks.push({ fraction: dayFraction(day, at), time: time.slice(0, 5), offset, major: at === day.start || Number(time.slice(0, 2)) % 3 === 0 });
  }
  const end = localInstant(day.end, day.timezone);
  ticks.push({ fraction: 1, time: "24:00", offset: end.offset, major: true });
  return {
    start: localInstant(day.start, day.timezone), end,
    hours: (day.end - day.start) / HOUR,
    untilFraction: dayFraction(day, day.until),
    offsetChanges: offsets.size > 1,
    ticks,
  };
}
