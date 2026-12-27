import { addCalendarDays } from "../../domain/baby-care/time";
import type { CareEventCategory, DiaperKind } from "../../domain/baby-care/types";

export interface TrendEvent {
  category: CareEventCategory;
  startsAt: number;
  localDate: string;
  amountMl?: number | null;
  diaperKind?: DiaperKind | null;
  waistCm?: number | null;
  systolic?: number | null;
  diastolic?: number | null;
  durationMinutes?: number | null;
  endedAt?: number | null;
  deletedAt: number | null;
}

export interface DailyTrend {
  date: string;
  feedingCount: number;
  feedingMl: number;
  sleepCount: number;
  sleepMinutes: number;
  diaperCount: number;
  diaperWet: number;
  diaperStool: number;
  medicineCount: number;
  /** Last waist measurement of the day (cm); null when none. */
  waistCm: number | null;
  /** Mean of the day's readings, rounded; null when none. */
  systolic: number | null;
  diastolic: number | null;
  total: number;
}

export interface TrendSummary {
  days: DailyTrend[];
  activeDays: number;
  feedingCount: number;
  feedingMl: number;
  sleepMinutes: number;
  diaperCount: number;
  diaperWet: number;
  diaperStool: number;
  medicineCount: number;
  /** Per calendar day in the period. */
  avgFeedingCount: number;
  avgFeedingMl: number;
  avgSleepMinutes: number;
  avgDiaperCount: number;
  /** Percent change vs the previous period of the same length; null when
   * the previous period has no data to compare against. */
  change: {
    feedingCount: number | null;
    feedingMl: number | null;
    sleepMinutes: number | null;
    diaperCount: number | null;
  };
}

function emptyDay(date: string): DailyTrend {
  return {
    date,
    feedingCount: 0,
    feedingMl: 0,
    sleepCount: 0,
    sleepMinutes: 0,
    diaperCount: 0,
    diaperWet: 0,
    diaperStool: 0,
    medicineCount: 0,
    waistCm: null,
    systolic: null,
    diastolic: null,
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
  const waistAt = new Map<string, number>();
  const bpSum = new Map<string, { sys: number; dia: number; count: number }>();
  for (const event of events) {
    if (event.deletedAt !== null || event.startsAt > now) continue;
    const day = byDate.get(event.localDate);
    if (!day) continue;
    day.total += 1;
    if (event.category === "feeding") {
      day.feedingCount += 1;
      day.feedingMl += event.amountMl ?? 0;
    } else if (event.category === "sleep") {
      day.sleepCount += 1;
      day.sleepMinutes +=
        event.durationMinutes ??
        (event.endedAt != null ? Math.max(0, Math.round((event.endedAt - event.startsAt) / 60_000)) : 0);
    } else if (event.category === "diaper") {
      day.diaperCount += 1;
      if (event.diaperKind === "wet" || event.diaperKind === "both") day.diaperWet += 1;
      if (event.diaperKind === "dirty" || event.diaperKind === "both") day.diaperStool += 1;
    } else if (event.category === "medicine") {
      day.medicineCount += 1;
    } else if (event.category === "waist" && event.waistCm != null) {
      if (event.startsAt >= (waistAt.get(event.localDate) ?? -Infinity)) {
        waistAt.set(event.localDate, event.startsAt);
        day.waistCm = event.waistCm;
      }
    } else if (event.category === "bloodPressure" && event.systolic != null && event.diastolic != null) {
      const acc = bpSum.get(event.localDate) ?? { sys: 0, dia: 0, count: 0 };
      acc.sys += event.systolic; acc.dia += event.diastolic; acc.count += 1;
      bpSum.set(event.localDate, acc);
    }
  }
  for (const [date, acc] of bpSum) {
    const day = byDate.get(date);
    if (day) { day.systolic = Math.round(acc.sys / acc.count); day.diastolic = Math.round(acc.dia / acc.count); }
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
 * Pumping events carry no statistics (start time + note only).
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
  const sleepMinutes = sum(days, "sleepMinutes");
  const diaperCount = sum(days, "diaperCount");

  return {
    days,
    activeDays: days.filter((day) => day.total > 0).length,
    feedingCount,
    feedingMl,
    sleepMinutes,
    diaperCount,
    diaperWet: sum(days, "diaperWet"),
    diaperStool: sum(days, "diaperStool"),
    medicineCount: sum(days, "medicineCount"),
    avgFeedingCount: feedingCount / dayCount,
    avgFeedingMl: feedingMl / dayCount,
    avgSleepMinutes: sleepMinutes / dayCount,
    avgDiaperCount: diaperCount / dayCount,
    change: {
      feedingCount: percentChange(feedingCount, sum(previous, "feedingCount")),
      feedingMl: percentChange(feedingMl, sum(previous, "feedingMl")),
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

export type TrendChartKey = "feedingCount" | "feedingMl" | "sleep" | "diaper" | "medicine" | "waist" | "bloodPressure";

export const TREND_CHART_OPTIONS: Array<{ key: TrendChartKey; label: string }> = [
  { key: "feedingCount", label: "喂养次数" },
  { key: "feedingMl", label: "奶量" },
  { key: "sleep", label: "睡眠时长" },
  { key: "diaper", label: "换尿布次数" },
  { key: "medicine", label: "用药次数" },
  { key: "waist", label: "妈妈腰围" },
  { key: "bloodPressure", label: "妈妈血压" },
];

/** Sleep and diaper charts are hidden until the user turns them on. */
export const DEFAULT_VISIBLE_TREND_CHARTS: TrendChartKey[] = ["feedingCount", "feedingMl", "medicine", "waist", "bloodPressure"];

export const TREND_CHARTS_STORAGE_KEY = "baby-care-visible-trend-charts";

/** Parse a stored selection; anything unusable falls back to the defaults.
 * An empty array is a valid stored choice (user hid every chart). */
export function parseVisibleTrendCharts(raw: string | null): TrendChartKey[] {
  if (raw == null) return [...DEFAULT_VISIBLE_TREND_CHARTS];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_VISIBLE_TREND_CHARTS];
    const valid = new Set(TREND_CHART_OPTIONS.map((option) => option.key));
    return TREND_CHART_OPTIONS.map((option) => option.key).filter((key) => parsed.includes(key) && valid.has(key));
  } catch {
    return [...DEFAULT_VISIBLE_TREND_CHARTS];
  }
}

export function toggleTrendChart(visible: readonly TrendChartKey[], key: TrendChartKey): TrendChartKey[] {
  const next = new Set(visible);
  if (next.has(key)) next.delete(key); else next.add(key);
  return TREND_CHART_OPTIONS.map((option) => option.key).filter((item) => next.has(item));
}
