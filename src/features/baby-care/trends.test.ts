import { describe, expect, it } from "vitest";
import { buildTrends, formatChange, formatHours, type TrendEvent, parseVisibleTrendCharts, toggleTrendChart } from "./trends";

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const END = "2026-12-12";

function event(partial: Partial<TrendEvent>): TrendEvent {
  return {
    category: "feeding",
    startsAt: NOW - 3_600_000,
    localDate: END,
    amountMl: null,
    durationMinutes: null,
    deletedAt: null,
    ...partial,
  };
}

describe("buildTrends", () => {
  it("aggregates the last 7 days and excludes future and deleted entries", () => {
    const trends = buildTrends(
      [
        event({ amountMl: 120 }),
        event({ amountMl: 90, localDate: "2026-12-11" }),
        event({ category: "sleep", durationMinutes: 600 }),
        event({ category: "diaper" }),
        event({ category: "diaper", localDate: "2026-12-06" }),
        // Outside the 7-day window (starts 2026-12-06).
        event({ amountMl: 500, localDate: "2026-12-05" }),
        // Planned for later today and a deleted entry: neither counts.
        event({ amountMl: 500, startsAt: NOW + 3_600_000 }),
        event({ amountMl: 500, deletedAt: NOW }),
      ],
      END,
      7,
      NOW,
    );

    expect(trends.days).toHaveLength(7);
    expect(trends.days[0]?.date).toBe("2026-12-06");
    expect(trends.days.at(-1)?.date).toBe(END);
    expect(trends.feedingCount).toBe(2);
    expect(trends.feedingMl).toBe(210);
    expect(trends.sleepMinutes).toBe(600);
    expect(trends.diaperCount).toBe(2);
    expect(trends.activeDays).toBe(3);
    expect(trends.avgFeedingMl).toBe(30);
  });

  it("compares against the previous period of the same length", () => {
    const trends = buildTrends(
      [
        // Current period: 4 feedings, 240 ml.
        event({ amountMl: 120 }),
        event({ amountMl: 120 }),
        event({}),
        event({}),
        // Previous period (2026-11-29..2026-12-05): 2 feedings, 240 ml.
        event({ amountMl: 120, localDate: "2026-12-01" }),
        event({ amountMl: 120, localDate: "2026-12-02" }),
      ],
      END,
      7,
      NOW,
    );

    expect(trends.change.feedingCount).toBe(100);
    expect(trends.change.feedingMl).toBe(0);
    expect(trends.change.sleepMinutes).toBeNull();
    expect(trends.change.diaperCount).toBeNull();
  });

  it("supports 14 and 30 day windows", () => {
    expect(buildTrends([], END, 14, NOW).days).toHaveLength(14);
    const month = buildTrends([], END, 30, NOW);
    expect(month.days).toHaveLength(30);
    expect(month.days[0]?.date).toBe("2026-11-13");
    expect(month.activeDays).toBe(0);
  });
});

describe("trend formatting", () => {
  it("formats hours and changes", () => {
    expect(formatHours(0)).toBe("0 小时");
    expect(formatHours(600)).toBe("10 小时");
    expect(formatHours(90)).toBe("1.5 小时");
    expect(formatChange(null)).toBe("上期无数据");
    expect(formatChange(0)).toBe("与上期持平");
    expect(formatChange(25)).toBe("较上期 +25%");
    expect(formatChange(-10)).toBe("较上期 -10%");
  });
});

describe("sleep duration from wake-up time", () => {
  it("counts endedAt minus startsAt when durationMinutes is missing", () => {
    const trends = buildTrends(
      [event({ category: "sleep", startsAt: NOW - 3 * 60 * 60_000, endedAt: NOW })],
      END, 7, NOW,
    );
    expect(trends.sleepMinutes).toBe(180);
  });
});

describe("mother tracking trends", () => {
  it("aggregates diaper kinds, medicine, last waist of day and mean blood pressure", () => {
    const trends = buildTrends([
      event({ category: "diaper", diaperKind: "wet" }),
      event({ category: "diaper", diaperKind: "dirty" }),
      event({ category: "diaper", diaperKind: "both" }),
      event({ category: "diaper" }),
      event({ category: "medicine" }),
      event({ category: "waist", waistCm: 84, startsAt: NOW - 7_200_000 }),
      event({ category: "waist", waistCm: 82.5, startsAt: NOW - 3_600_000 }),
      event({ category: "bloodPressure", systolic: 140, diastolic: 81 }),
      event({ category: "bloodPressure", systolic: 130, diastolic: 85 }),
    ], END, 7, NOW);
    const today = trends.days.at(-1);
    expect(trends.diaperCount).toBe(4);
    expect(trends.diaperWet).toBe(2);
    expect(trends.diaperStool).toBe(2);
    expect(trends.medicineCount).toBe(1);
    expect(today?.waistCm).toBe(82.5);
    expect(today?.systolic).toBe(135);
    expect(today?.diastolic).toBe(83);
    expect(trends.days[0]?.waistCm).toBeNull();
    expect(trends.days[0]?.systolic).toBeNull();
  });
});

describe("trend chart visibility", () => {
  it("hides sleep and diaper charts by default", () => {
    expect(parseVisibleTrendCharts(null)).toEqual(["feedingCount", "feedingMl", "medicine", "waist", "bloodPressure"]);
  });

  it("restores a stored selection, dropping unknown keys and keeping option order", () => {
    expect(parseVisibleTrendCharts(JSON.stringify(["diaper", "sleep", "bogus", "feedingCount"]))).toEqual(["feedingCount", "sleep", "diaper"]);
    expect(parseVisibleTrendCharts("[]")).toEqual([]);
  });

  it("falls back to defaults on corrupt storage", () => {
    expect(parseVisibleTrendCharts("not json")).toEqual(parseVisibleTrendCharts(null));
    expect(parseVisibleTrendCharts(JSON.stringify({ sleep: true }))).toEqual(parseVisibleTrendCharts(null));
  });

  it("toggles charts on and off", () => {
    const defaults = parseVisibleTrendCharts(null);
    expect(toggleTrendChart(defaults, "sleep")).toContain("sleep");
    expect(toggleTrendChart(toggleTrendChart(defaults, "sleep"), "sleep")).toEqual(defaults);
    expect(toggleTrendChart(defaults, "waist")).not.toContain("waist");
  });
});
