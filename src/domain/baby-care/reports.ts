import type { BabyCareReport, CareEvent, CareEventCategory } from "./types";
import { expandRecurrence } from "./recurrence";

const emptyTotals = (): Record<CareEventCategory, number> => ({
  feeding: 0,
  pumping: 0,
  sleep: 0,
  diaper: 0,
  medicine: 0,
  vitaminD: 0,
  probiotic: 0,
  waist: 0,
  bloodPressure: 0,
  note: 0,
});

export function buildReport(
  babyId: string,
  events: CareEvent[],
  from: number,
  to: number,
): BabyCareReport {
  const selected: CareEvent[] = [];
  for (const event of events) {
    if (event.babyId !== babyId || event.deletedAt !== null) continue;
    const occurrences = expandRecurrence(event, from, to);
    selected.push(...occurrences);
  }
  selected.sort((a, b) => a.startsAt - b.startsAt);
  const totals = emptyTotals();
  for (const event of selected) if (event.category in totals) totals[event.category] += 1;
  return { babyId, from, to, totals, events: selected };
}
