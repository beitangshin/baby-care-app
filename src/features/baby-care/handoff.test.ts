import { describe, expect, it } from "vitest";
import { buildHandoff, feedingIntervalForAgeDays, formatCareDetail, formatDurationMinutes, formatElapsed, formulaReferenceForAgeDays, nextFeedingWindow, parseVisibleHandoffCards, toggleHandoffCard, type HandoffEvent } from "./handoff";

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const TODAY = "2026-12-12";

function event(partial: Partial<HandoffEvent>): HandoffEvent {
  return {
    category: "feeding",
    startsAt: NOW,
    localDate: TODAY,
    localTime: "12:00",
    note: null,
    completed: true,
    deletedAt: null,
    ...partial,
  };
}

describe("buildHandoff", () => {
  it("picks the latest past entry per category and ignores future and deleted entries", () => {
    const handoff = buildHandoff(
      [
        event({ startsAt: NOW - 3 * 3_600_000, localTime: "09:00" }),
        event({ startsAt: NOW - 1 * 3_600_000, localTime: "11:00", note: "120 ml" }),
        event({ startsAt: NOW + 1 * 3_600_000, localTime: "13:00", completed: false }),
        event({ category: "diaper", startsAt: NOW - 30 * 60_000, localTime: "11:30" }),
        event({ category: "sleep", startsAt: NOW - 2 * 3_600_000, deletedAt: NOW }),
      ],
      NOW,
      TODAY,
    );

    expect(handoff.latest.feeding?.localTime).toBe("11:00");
    expect(handoff.latest.diaper?.localTime).toBe("11:30");
    expect(handoff.latest.sleep).toBeNull();
    expect(handoff.latest.medicine).toBeNull();
    expect(handoff.next?.localTime).toBe("13:00");
  });

  it("counts today's total and completed entries only", () => {
    const handoff = buildHandoff(
      [
        event({}),
        event({ category: "diaper", completed: false }),
        event({ category: "sleep", localDate: "2026-12-11" }),
        event({ category: "medicine", deletedAt: NOW }),
      ],
      NOW,
      TODAY,
    );

    expect(handoff.todayTotal).toBe(2);
    expect(handoff.todayCompleted).toBe(1);
  });

  it("skips completed future entries when finding the next item", () => {
    const handoff = buildHandoff(
      [
        event({ startsAt: NOW + 3_600_000, localTime: "13:00", completed: true }),
        event({ startsAt: NOW + 2 * 3_600_000, localTime: "14:00", completed: false }),
      ],
      NOW,
      TODAY,
    );

    expect(handoff.next?.localTime).toBe("14:00");
  });
});

describe("formatElapsed", () => {
  it("formats minutes, hours and days", () => {
    expect(formatElapsed(NOW - 30_000, NOW)).toBe("刚刚");
    expect(formatElapsed(NOW - 45 * 60_000, NOW)).toBe("45 分钟前");
    expect(formatElapsed(NOW - 90 * 60_000, NOW)).toBe("1 小时 30 分钟前");
    expect(formatElapsed(NOW - 2 * 3_600_000, NOW)).toBe("2 小时前");
    expect(formatElapsed(NOW - 50 * 3_600_000, NOW)).toBe("2 天前");
  });
});

describe("structured detail", () => {
  it("formats method, side, amount, diaper kind and duration", () => {
    expect(formatCareDetail(event({ feedingMethod: "bottle", amountMl: 120 }))).toBe("奶瓶 · 120 ml");
    expect(formatCareDetail(event({ feedingMethod: "breast", side: "left", durationMinutes: 20 }))).toBe("亲喂 · 左侧 · 20 分钟");
    expect(formatCareDetail(event({ category: "diaper", diaperKind: "both" }))).toBe("都有");
    expect(formatCareDetail(event({ category: "sleep", durationMinutes: 90 }))).toBe("1 小时 30 分钟");
    expect(formatCareDetail(event({ category: "waist", waistCm: 82.5 }))).toBe("82.5 cm");
    expect(formatCareDetail(event({ category: "bloodPressure", systolic: 140, diastolic: 81, pulse: 73 }))).toBe("140/81 · 脉搏 73");
    expect(formatCareDetail(event({}))).toBe("");
  });

  it("totals today's feeding count and recorded milk amount", () => {
    const handoff = buildHandoff(
      [
        event({ feedingMethod: "bottle", amountMl: 120 }),
        event({ feedingMethod: "breast", side: "right" }),
        event({ feedingMethod: "bottle", amountMl: 90, localDate: "2026-12-11" }),
        event({ category: "diaper", diaperKind: "wet" }),
      ],
      NOW,
      TODAY,
    );
    expect(handoff.todayFeedingCount).toBe(2);
    expect(handoff.todayFeedingMl).toBe(120);
  });
});

describe("ongoing sleep", () => {
  it("detects a sleep with no wake-up recorded and clears once ended", () => {
    const sleeping = event({ category: "sleep", startsAt: NOW - 2 * 60 * 60_000, localTime: "10:00" });
    expect(buildHandoff([sleeping], NOW, TODAY).ongoingSleep).toBe(sleeping);

    const woke = { ...sleeping, endedAt: NOW, durationMinutes: 120 };
    expect(buildHandoff([woke], NOW, TODAY).ongoingSleep).toBeNull();

    const stale = event({ category: "sleep", startsAt: NOW - 20 * 60 * 60_000, localDate: "2026-12-11", localTime: "16:00" });
    expect(buildHandoff([stale], NOW, TODAY).ongoingSleep).toBeNull();
  });

  it("formats long durations in hours", () => {
    expect(formatCareDetail(event({ category: "sleep", durationMinutes: 390 }))).toBe("6 小时 30 分钟");
    expect(formatCareDetail(event({ category: "sleep", startsAt: NOW - 90 * 60_000, endedAt: NOW }))).toBe("1 小时 30 分钟");
  });
});

describe("optional handoff cards", () => {
  it("defaults to none optional (feeding and pumping only) and keeps empty selection", () => {
    expect(parseVisibleHandoffCards(null)).toEqual([]);
    expect(parseVisibleHandoffCards("[]")).toEqual([]);
    expect(parseVisibleHandoffCards("not json")).toEqual([]);
    expect(parseVisibleHandoffCards('{"sleep":true}')).toEqual([]);
  });

  it("parses stored selection in option order and drops unknown keys", () => {
    expect(parseVisibleHandoffCards('["waist","sleep","feeding","bogus"]')).toEqual(["sleep", "waist"]);
  });

  it("toggles cards on and off, back to empty", () => {
    expect(toggleHandoffCard([], "sleep")).toEqual(["sleep"]);
    expect(toggleHandoffCard(["sleep"], "waist")).toEqual(["sleep", "waist"]);
    expect(toggleHandoffCard(["sleep", "waist"], "sleep")).toEqual(["waist"]);
    expect(toggleHandoffCard(["waist"], "waist")).toEqual([]);
  });
});

describe("next feeding window", () => {
  it("uses age-band intervals at the boundaries", () => {
    expect(feedingIntervalForAgeDays(0)).toEqual({ minHours: 2, maxHours: 3 });
    expect(feedingIntervalForAgeDays(7)).toEqual({ minHours: 2, maxHours: 3 });
    expect(feedingIntervalForAgeDays(8)).toEqual({ minHours: 2, maxHours: 3.5 });
    expect(feedingIntervalForAgeDays(28)).toEqual({ minHours: 2, maxHours: 3.5 });
    expect(feedingIntervalForAgeDays(29)).toEqual({ minHours: 3, maxHours: 4 });
    expect(feedingIntervalForAgeDays(60)).toEqual({ minHours: 3, maxHours: 4 });
    expect(feedingIntervalForAgeDays(61)).toEqual({ minHours: 3, maxHours: 4.5 });
    expect(feedingIntervalForAgeDays(121)).toEqual({ minHours: 3, maxHours: 4.5 });
    expect(feedingIntervalForAgeDays(122)).toEqual({ minHours: 3.5, maxHours: 5 });
    expect(feedingIntervalForAgeDays(182)).toEqual({ minHours: 3.5, maxHours: 5 });
    expect(feedingIntervalForAgeDays(183)).toEqual({ minHours: 4, maxHours: 5 });
    expect(feedingIntervalForAgeDays(364)).toEqual({ minHours: 4, maxHours: 5 });
    expect(feedingIntervalForAgeDays(365)).toBeNull();
  });

  it("computes window from last feeding start and reports status", () => {
    const last = Date.UTC(2026, 11, 29, 21, 42);
    const before = nextFeedingWindow(last, 15, last + 60 * 60_000)!;
    expect(before.startsAt).toBe(last + 2 * 3_600_000);
    expect(before.endsAt).toBe(last + 3.5 * 3_600_000);
    expect(before.status).toBe("before");
    expect(before.deltaMinutes).toBe(60);

    expect(nextFeedingWindow(last, 15, last + 2.5 * 3_600_000)?.status).toBe("in");
    expect(nextFeedingWindow(last, 15, last + 3.5 * 3_600_000)?.status).toBe("in");

    const after = nextFeedingWindow(last, 15, last + 4 * 3_600_000)!;
    expect(after.status).toBe("after");
    expect(after.deltaMinutes).toBe(30);
  });

  it("crosses midnight with correct epochs", () => {
    const last = Date.UTC(2026, 11, 29, 22, 30);
    const window_ = nextFeedingWindow(last, 15, last)!;
    expect(new Date(window_.startsAt).toISOString()).toBe("2026-12-30T00:30:00.000Z");
    expect(new Date(window_.endsAt).toISOString()).toBe("2026-12-30T02:00:00.000Z");
  });

  it("returns null from 12 months on", () => {
    expect(nextFeedingWindow(NOW, 400, NOW)).toBeNull();
  });

  it("formats status durations", () => {
    expect(formatDurationMinutes(1)).toBe("1 分钟");
    expect(formatDurationMinutes(45)).toBe("45 分钟");
    expect(formatDurationMinutes(60)).toBe("1 小时");
    expect(formatDurationMinutes(80)).toBe("1 小时 20 分钟");
  });
});

describe("vitamin D and probiotic handoff cards", () => {
  it("tracks the latest supplement entry per category", () => {
    const handoff = buildHandoff(
      [
        event({ category: "vitaminD", startsAt: NOW - 26 * 3_600_000, localDate: "2026-12-11", localTime: "10:00" }),
        event({ category: "vitaminD", startsAt: NOW - 2 * 3_600_000, localTime: "10:00" }),
        event({ category: "probiotic", startsAt: NOW - 30 * 60_000, localTime: "11:30" }),
      ],
      NOW,
      TODAY,
    );
    expect(handoff.latest.vitaminD?.startsAt).toBe(NOW - 2 * 3_600_000);
    expect(handoff.latest.probiotic?.localTime).toBe("11:30");
  });

  it("hides supplement cards by default and keeps old stored selections valid", () => {
    expect(parseVisibleHandoffCards(null)).toEqual([]);
    expect(parseVisibleHandoffCards('["sleep","waist"]')).toEqual(["sleep", "waist"]);
    expect(parseVisibleHandoffCards('["probiotic","vitaminD"]')).toEqual(["vitaminD", "probiotic"]);
    expect(toggleHandoffCard([], "vitaminD")).toEqual(["vitaminD"]);
    expect(toggleHandoffCard(["vitaminD"], "probiotic")).toEqual(["vitaminD", "probiotic"]);
    expect(toggleHandoffCard(["vitaminD", "probiotic"], "vitaminD")).toEqual(["probiotic"]);
  });
});

describe("formulaReferenceForAgeDays", () => {
  it("returns Semper/AAP reference amounts per age band", () => {
    expect(formulaReferenceForAgeDays(0)).toEqual({ perFeedMl: [30, 60], perDayMl: [200, 450] });
    expect(formulaReferenceForAgeDays(6)).toEqual({ perFeedMl: [30, 60], perDayMl: [200, 450] });
    expect(formulaReferenceForAgeDays(7)).toEqual({ perFeedMl: [65, 100], perDayMl: [400, 650] });
    expect(formulaReferenceForAgeDays(13)).toEqual({ perFeedMl: [65, 100], perDayMl: [400, 650] });
    expect(formulaReferenceForAgeDays(14)).toEqual({ perFeedMl: [80, 150], perDayMl: [450, 750] });
    expect(formulaReferenceForAgeDays(15)).toEqual({ perFeedMl: [80, 150], perDayMl: [450, 750] });
    expect(formulaReferenceForAgeDays(27)).toEqual({ perFeedMl: [80, 150], perDayMl: [450, 750] });
    expect(formulaReferenceForAgeDays(28)).toEqual({ perFeedMl: [100, 160], perDayMl: [600, 800] });
    expect(formulaReferenceForAgeDays(60)).toEqual({ perFeedMl: [100, 160], perDayMl: [600, 800] });
    expect(formulaReferenceForAgeDays(61)).toEqual({ perFeedMl: [140, 200], perDayMl: [700, 1000] });
    expect(formulaReferenceForAgeDays(121)).toEqual({ perFeedMl: [140, 200], perDayMl: [700, 1000] });
    expect(formulaReferenceForAgeDays(122)).toEqual({ perFeedMl: [140, 250], perDayMl: [700, 1000] });
    expect(formulaReferenceForAgeDays(182)).toEqual({ perFeedMl: [140, 250], perDayMl: [700, 1000] });
    expect(formulaReferenceForAgeDays(183)).toEqual({ perFeedMl: [180, 235], perDayMl: [500, 800] });
    expect(formulaReferenceForAgeDays(364)).toEqual({ perFeedMl: [180, 235], perDayMl: [500, 800] });
    expect(formulaReferenceForAgeDays(365)).toBeNull();
    expect(formulaReferenceForAgeDays(-1)).toBeNull();
  });
});
