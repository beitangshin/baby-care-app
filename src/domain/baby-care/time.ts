import { assertTimeZone } from "./validation";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function assertLocalDate(date: string): void {
  if (!DATE_RE.test(date)) throw new Error("日期格式无效");
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error("日期无效");
}

export function assertLocalTime(time: string): void {
  if (!TIME_RE.test(time)) throw new Error("时间格式无效");
}

export function offsetAt(epochMs: number, timeZone: string): number {
  assertTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const value = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  if (value === "GMT" || value === "UTC") return 0;
  const match = /^GMT([+-])(\d{2}):?(\d{2})?$/.exec(value);
  if (!match) return 0;
  const hours = Number(match[2]);
  const minutes = Number(match[3] ?? 0);
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

export function localDateTimeToEpoch(date: string, time: string, timeZone: string): number {
  assertLocalDate(date);
  assertLocalTime(time);
  assertTimeZone(timeZone);
  const dateParts = date.split("-").map(Number);
  const timeParts = time.split(":").map(Number);
  const year = dateParts[0] ?? 0;
  const month = dateParts[1] ?? 0;
  const day = dateParts[2] ?? 0;
  const hour = timeParts[0] ?? 0;
  const minute = timeParts[1] ?? 0;
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let epoch = wall - offsetAt(wall, timeZone);
  // A transition can change the offset during the lookup. A second pass gives
  // the correct instant for repeated hours and the closest instant for a gap.
  epoch = wall - offsetAt(epoch, timeZone);
  return epoch;
}

export function epochToLocal(epochMs: number, timeZone: string): { date: string; time: string } {
  assertTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { date: `${values.year}-${values.month}-${values.day}`, time: `${values.hour}:${values.minute}` };
}

export function addCalendarDays(date: string, days: number): string {
  assertLocalDate(date);
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function dayOfWeek(date: string): number {
  assertLocalDate(date);
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}
