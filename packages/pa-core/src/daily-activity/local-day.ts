export type LocalDayProblem = "zone-missing" | "zone-invalid" | "date-malformed" | "date-future" | "date-skipped";

export interface LocalDay {
  date: string;
  timezone: string;
  /** First instant of the date, inclusive, in epoch milliseconds. */
  start: number;
  /** First instant of the next date, exclusive. */
  end: number;
  /** The observation instant. */
  cutoff: number;
  /** Exclusive upper bound for evidence, and the point where ages and open
   * bars stop: the end of an elapsed day, or the cutoff for today. */
  until: number;
}

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

/** Resolve one date in an explicit zone. Pure arithmetic: callers can reject bad
 * input before they read any source, and the host's own zone is never used. */
export function resolveLocalDay(input: { date: string; timezone: string | undefined; now: Date }):
  { ok: true; day: LocalDay } | { ok: false; reason: LocalDayProblem } {
  const { date, timezone } = input;
  if (!timezone) return { ok: false, reason: "zone-missing" };
  let clock: (instant: number) => number;
  try { clock = wallClock(timezone); } catch { return { ok: false, reason: "zone-invalid" }; }
  const midnight = calendarMidnight(date);
  if (midnight === undefined) return { ok: false, reason: "date-malformed" };
  const start = firstInstant(midnight, clock);
  const cutoff = input.now.getTime();
  // A skipped date has no instants of its own. Compare it by calendar instead.
  if (start === undefined) return { ok: false, reason: midnight > clock(cutoff) ? "date-future" : "date-skipped" };
  if (start > cutoff) return { ok: false, reason: "date-future" };
  let end: number | undefined;
  // The next date can itself be skipped at the date line.
  for (let next = midnight + DAY; end === undefined; next += DAY) end = firstInstant(next, clock);
  return { ok: true, day: { date, timezone, start, end, cutoff, until: Math.min(end, cutoff) } };
}

export function inLocalDay(day: LocalDay, instant: number): boolean {
  return instant >= day.start && instant < day.until;
}

/** Local date, time and UTC offset. The offset tells repeated clock times apart. */
export function localTime(instant: number, timezone: string): { date: string; time: string; offset: string } {
  const wall = wallClock(timezone)(instant);
  const text = new Date(wall).toISOString();
  const minutes = Math.round((wall - wholeSecond(instant)) / MINUTE);
  const pad = (value: number) => String(value).padStart(2, "0");
  const size = Math.abs(minutes);
  return { date: text.slice(0, 10), time: text.slice(11, 19), offset: `${minutes < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}` };
}

/** Midnight of a real calendar date, encoded as if it were UTC. */
function calendarMidnight(date: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const midnight = Date.parse(`${date}T00:00:00Z`);
  // Date.parse can roll 30 February over into March.
  return !Number.isNaN(midnight) && new Date(midnight).toISOString().slice(0, 10) === date ? midnight : undefined;
}

const wholeSecond = (instant: number) => Math.floor(instant / 1000) * 1000;

/** The wall clock of an instant to the second, encoded as if it were UTC. */
function wallClock(timezone: string): (instant: number) => number {
  // Intl also accepts bare offsets such as +07:00. Those are not zones: they have no rules.
  if (!/^[A-Za-z]/.test(timezone)) throw new RangeError("Invalid time zone");
  const format = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return instant => {
    const part: Record<string, string> = {};
    for (const { type, value } of format.formatToParts(instant)) part[type] = value;
    return Date.parse(`${part["year"]!.padStart(4, "0")}-${part["month"]}-${part["day"]}T${part["hour"]}:${part["minute"]}:${part["second"]}Z`);
  };
}

/** The earliest instant whose local date is the date starting at `midnight`.
 * A date starts at local midnight, or at a clock change that jumps over
 * midnight. Undefined when the whole date is skipped. */
function firstInstant(midnight: number, clock: (instant: number) => number): number | undefined {
  const offset = (instant: number) => clock(instant) - wholeSecond(instant);
  // Zone offsets lie within 14 hours of UTC. Sample wider than that, in quarter hours.
  const from = midnight - 16 * HOUR, to = midnight + 16 * HOUR, step = 15 * MINUTE;
  let previous = offset(from);
  const candidates = [midnight - previous];
  for (let at = from + step; at <= to; at += step) {
    const current = offset(at);
    if (current === previous) continue;
    let before = at - step, after = at;
    while (after - before > 1) {
      const middle = Math.floor((before + after) / 2);
      if (offset(middle) === previous) before = middle; else after = middle;
    }
    candidates.push(after, midnight - current);
    previous = current;
  }
  const inside = candidates.filter(at => Math.floor(clock(at) / DAY) * DAY === midnight);
  return inside.length ? Math.min(...inside) : undefined;
}
