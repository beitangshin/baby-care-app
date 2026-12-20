import { addCalendarDays } from "../../domain/baby-care/time";
import type { CareEventCategory } from "../../domain/baby-care/types";

export interface TrendEvent {
  category: CareEventCategory;
  startsAt: number;
  localDate: string;
  amountMl?: number | null;
  durationMinutes?: number | null;
  endedAt?: number | null;
  deletedAt: number | null;
}

export interface DailyTrend {
  date: string;
  feedingCount: number;
  feedingMl: number;
  pumpingCount: number;
  pumpingMinutes: number;
  pumpingMl: number;
  sleepCount: number;
  sleepMinutes: number;
  diaperCount: number;
  medicineCount: number;
  total: number;
}

export interface TrendSummary {
  days: DailyTrend[];
  activeDays: number;
  feedingCount: number;
  feedingMl: number;
  pumpingCount: number;
  pumpingMinutes: number;
  pumpingMl: number;
  sleepMinutes: number;
  diaperCount: number;
  /** Per calendar day in the period. */
  avgFeedingCount: number;
  avgFeedingMl: number;
  avgPumpingCount: number;
  avgPumpingMinutes: number;
  avgSleepMinutes: number;
  avgDiaperCount: number;
  /** Percent change vs the previous period of the same length; null when
   * the previous period has no data to compare against. */
  change: {
    feedingCount: number | null;
    feedingMl: number | null;
    pumpingCount: number | null;
    pumpingMinutes: number | null;
    sleepMinutes: number | null;
    diaperCount: number | null;
  };
}

function emptyDay(date: string): DailyTrend {
  return {
    date,
    feedingCount: 0,
    feedingMl: 0,
    pumpingCount: 0,
    pumpingMinutes: 0,
    pumpingMl: 0,
    sleepCount: 0,
    sleepMinutes: 0,
    diaperCount: 0,
    medicineCount: 0,
    total: 0,
  };
}

function aggregate<T extends TrendEvent>(
  events: readonly T[],
  endDate: string,
  dayCount: number,
  now: number,
): DailyTrend[] {
  const startDate = addCalendarDays(endDate, -(dayCount - 1));
  const byDate = new Map<string, DailyTrend>();
  for (let offset = 0; offset < dayCount; offset += 1) {
    const date = addCalendarDays(startDate, offset);
    byDate.set(date, emptyDay(date));
  }
  for (const event of events) {
    if (event.deletedAt !== null || event.startsAt > now) continue;
    const day = byDate.get(event.localDate);
    if (!day) continue;
    day.total += 1;
    if (event.category === "feeding") {
      day.feedingCount += 1;
      day.feedingMl += event.amountMl ?? 0;
    } else if (event.category === "pumping") {
      day.pumpingCount += 1;
      day.pumpingMl += event.amountMl ?? 0;
      day.pumpingMinutes +=
        event.durationMinutes ??
        (event.endedAt != null ? Math.max(0, Math.round((event.endedAt - event.startsAt) / 60_000)) : 0);
    } else if (event.category === "sleep") {
      day.sleepCount += 1;
      day.sleepMinutes +=
        event.durationMinutes ??
        (event.endedAt != null ? Math.max(0, Math.round((event.endedAt - event.startsAt) / 60_000)) : 0);
    } else if (event.category === "diaper") {
      day.diaperCount += 1;
    } else if (event.category === "medicine") {
      day.medicineCount += 1;
    }
  }
  return [...byDate.values()];
}

function percentChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

/**
 * Daily totals for the period ending on `endDate` (inclusive), plus a
 * comparison against the previous period of the same length. Future
 * (planned) entries and deleted entries never count. Milk amount and
 * sleep duration only include entries where they were recorded.
 */
export function buildTrends<T extends TrendEvent>(
  events: readonly T[],
  endDate: string,
  dayCount: number,
  now: number,
): TrendSummary {
  const days = aggregate(events, endDate, dayCount, now);
  const previous = aggregate(events, addCalendarDays(endDate, -dayCount), dayCount, now);
  const sum = (list: DailyTrend[], key: keyof DailyTrend) =>
    list.reduce((total, day) => total + (day[key] as number), 0);

  const feedingCount = sum(days, "feedingCount");
  const feedingMl = sum(days, "feedingMl");
  const pumpingCount = sum(days, "pumpingCount");
  const pumpingMinutes = sum(days, "pumpingMinutes");
  const pumpingMl = sum(days, "pumpingMl");
  const sleepMinutes = sum(days, "sleepMinutes");
  const diaperCount = sum(days, "diaperCount");

  return {
    days,
    activeDays: days.filter((day) => day.total > 0).length,
    feedingCount,
    feedingMl,
    pumpingCount,
    pumpingMinutes,
    pumpingMl,
    sleepMinutes,
    diaperCount,
    avgFeedingCount: feedingCount / dayCount,
    avgFeedingMl: feedingMl / dayCount,
    avgPumpingCount: pumpingCount / dayCount,
    avgPumpingMinutes: pumpingMinutes / dayCount,
    avgSleepMinutes: sleepMinutes / dayCount,
    avgDiaperCount: diaperCount / dayCount,
    change: {
      feedingCount: percentChange(feedingCount, sum(previous, "feedingCount")),
      feedingMl: percentChange(feedingMl, sum(previous, "feedingMl")),
      pumpingCount: percentChange(pumpingCount, sum(previous, "pumpingCount")),
      pumpingMinutes: percentChange(pumpingMinutes, sum(previous, "pumpingMinutes")),
      sleepMinutes: percentChange(sleepMinutes, sum(previous, "sleepMinutes")),
      diaperCount: percentChange(diaperCount, sum(previous, "diaperCount")),
    },
  };
}

export function formatHours(minutes: number): string {
  if (minutes <= 0) return "0 小时";
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`;
}

export function formatChange(change: number | null): string {
  if (change === null) return "上期无数据";
  if (change === 0) return "与上期持平";
  return `较上期 ${change > 0 ? "+" : ""}${change}%`;
}
