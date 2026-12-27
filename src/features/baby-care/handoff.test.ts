import { describe, expect, it } from "vitest";
import { buildHandoff, formatCareDetail, formatElapsed, type HandoffEvent } from "./handoff";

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
