import type { CareEvent, RecurrenceRule } from "./types";
import { addCalendarDays, dayOfWeek, localDateTimeToEpoch } from "./time";

const MAX_OCCURRENCES = 10_000;

function occurrenceMatches(rule: RecurrenceRule, date: string, startDate: string): boolean {
  const offsetDays = Math.round(
    (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000,
  );
  if (offsetDays < 0) return false;
  if (rule.frequency === "daily" && offsetDays % rule.interval !== 0) return false;
  if (rule.frequency === "weekly") {
    if (Math.floor(offsetDays / 7) % rule.interval !== 0) return false;
    if (rule.byWeekdays && !rule.byWeekdays.includes(dayOfWeek(date))) return false;
    if (!rule.byWeekdays && offsetDays % 7 !== 0) return false;
  }
  return true;
}

export function expandRecurrence(
  event: CareEvent,
  fromEpoch: number,
  toEpoch: number,
): CareEvent[] {
  if (toEpoch < fromEpoch || event.deletedAt !== null) return [];
  if (!event.recurrence) return event.startsAt >= fromEpoch && event.startsAt <= toEpoch ? [event] : [];

  const rule = event.recurrence;
  const startDate = event.localDate;
  const exceptions = new Set(rule.exceptions ?? []);
  const results: CareEvent[] = [];
  let date = startDate;
  let generated = 0;
  let accepted = 0;
  while (generated < MAX_OCCURRENCES && (!rule.count || accepted < rule.count)) {
    if (rule.untilLocalDate && date > rule.untilLocalDate) break;
    if (occurrenceMatches(rule, date, startDate) && !exceptions.has(date)) {
      const startsAt = localDateTimeToEpoch(date, event.localTime, event.timeZone);
      accepted += 1;
      if (startsAt >= fromEpoch && startsAt <= toEpoch) {
        results.push({
          ...event,
          id: `${event.id}::${date}`,
          startsAt,
          localDate: date,
          occurrenceId: date,
        });
      }
    }
    generated += 1;
    date = addCalendarDays(date, rule.frequency === "weekly" ? 1 : 1);
    if (rule.frequency === "daily" && rule.byWeekdays && !rule.byWeekdays.includes(dayOfWeek(date))) continue;
  }
  return results;
}
