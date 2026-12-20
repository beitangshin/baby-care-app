import { describe, expect, it } from "vitest";
import { BabyCareService } from "../../domain/baby-care/service";
import { MemoryBabyCareRepository, migrateBabyCareSnapshot } from "../../domain/baby-care/storage";
import { buildHandoff, formatCareDetail, type HandoffEvent } from "./handoff";
import { buildTrends, type TrendEvent } from "./trends";

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const TODAY = "2026-12-20";

function handoffEvent(partial: Partial<HandoffEvent>): HandoffEvent {
  return {
    category: "pumping",
    startsAt: NOW,
    localDate: TODAY,
    localTime: "12:00",
    note: null,
    completed: true,
    deletedAt: null,
    ...partial,
  };
}

describe("pumping handoff", () => {
  it("reports an ongoing pumping session and today's totals", () => {
    const handoff = buildHandoff(
      [
        handoffEvent({
          startsAt: NOW - 3 * 3_600_000, localTime: "09:00",
          endedAt: NOW - 3 * 3_600_000 + 20 * 60_000, durationMinutes: 20,
          side: "both", amountMl: 80,
        }),
        handoffEvent({ startsAt: NOW - 15 * 60_000, localTime: "11:45" }),
      ],
      NOW,
      TODAY,
    );
    expect(handoff.ongoingPumping?.localTime).toBe("11:45");
    expect(handoff.todayPumpingCount).toBe(2);
    expect(handoff.todayPumpingMinutes).toBe(20);
    expect(handoff.todayPumpingMl).toBe(80);
    expect(formatCareDetail(handoff.latest.pumping!)).toBe("");
  });

  it("treats a pumping session forgotten for over 6 hours as finished", () => {
    const handoff = buildHandoff(
      [handoffEvent({ startsAt: NOW - 7 * 3_600_000, localTime: "05:00" })],
      NOW,
      TODAY,
    );
    expect(handoff.ongoingPumping).toBeNull();
    expect(handoff.latest.pumping?.localTime).toBe("05:00");
  });

  it("formats side, amount and duration for a finished session", () => {
    expect(formatCareDetail(handoffEvent({
      side: "left", amountMl: 60, durationMinutes: 25,
    }))).toBe("左侧 · 60 ml · 25 分钟");
  });
});

describe("pumping trends", () => {
  it("aggregates pumping count, minutes and ml without touching other totals", () => {
    const base: TrendEvent = {
      category: "pumping", startsAt: NOW - 3_600_000, localDate: TODAY,
      amountMl: null, durationMinutes: null, deletedAt: null,
    };
    const trends = buildTrends(
      [
        { ...base, durationMinutes: 20, amountMl: 80 },
        { ...base, localDate: "2026-12-19", endedAt: NOW - 3_600_000 + 30 * 60_000, amountMl: 100 },
        { ...base, category: "feeding", amountMl: 50 },
        { ...base, category: "sleep", durationMinutes: 600 },
        { ...base, deletedAt: NOW, durationMinutes: 99 },
      ],
      TODAY,
      7,
      NOW,
    );
    expect(trends.pumpingCount).toBe(2);
    expect(trends.pumpingMinutes).toBe(50);
    expect(trends.pumpingMl).toBe(180);
    expect(trends.feedingCount).toBe(1);
    expect(trends.feedingMl).toBe(50);
    expect(trends.sleepMinutes).toBe(600);
    expect(trends.days.at(-1)?.pumpingCount).toBe(1);
  });
});

describe("pumping records in the service", () => {
  async function makeService() {
    let nextId = 0;
    const service = new BabyCareService(new MemoryBabyCareRepository(), {
      idFactory: () => `id-${++nextId}`,
      clock: () => NOW,
    });
    await service.ready();
    const baby = await service.addBaby({
      displayName: "小宝", birthDate: "2026-12-14", birthTime: null, timeZone: "UTC",
    });
    return { service, baby };
  }

  it("starts with one tap and ends across midnight with derived duration", async () => {
    const { service, baby } = await makeService();
    const started = await service.addEvent({
      babyId: baby.id, category: "pumping",
      startsAt: Date.UTC(2026, 11, 20, 23, 50), localDate: TODAY, localTime: "23:50",
      completed: true,
    });
    const ended = await service.updateEvent(started.id, {
      endedAt: Date.UTC(2026, 11, 21, 0, 20), completed: true,
    });
    expect(ended.durationMinutes).toBe(30);
    const edited = await service.updateEvent(started.id, { side: "both", amountMl: 90 });
    expect(edited).toMatchObject({ side: "both", amountMl: 90, durationMinutes: 30 });
  });

  it("rejects feeding-only fields on pumping and pumping fields elsewhere", async () => {
    const { service, baby } = await makeService();
    const base = { babyId: baby.id, localDate: TODAY, localTime: "08:00" } as const;
    await expect(service.addEvent({ ...base, category: "pumping", feedingMethod: "bottle" }))
      .rejects.toThrow("喂养方式只能用于喂养记录");
    await expect(service.addEvent({ ...base, category: "diaper", amountMl: 80 }))
      .rejects.toThrow("奶量只能用于喂养或吸奶记录");
    await expect(service.addEvent({
      ...base, category: "pumping",
      startsAt: NOW, endedAt: NOW - 60_000,
    })).rejects.toThrow("结束时间必须晚于开始时间");
  });
});

describe("snapshot compatibility", () => {
  const baby = {
    id: "b1", displayName: "小宝", birthDate: "2026-12-14", birthTime: null,
    timeZone: "UTC", archivedAt: null, createdAt: 1, updatedAt: 1,
  };
  const event = {
    id: "e1", babyId: "b1", category: "pumping", startsAt: NOW,
    localDate: TODAY, localTime: "12:00", timeZone: "UTC",
    durationMinutes: 20, endedAt: NOW + 20 * 60_000,
    feedingMethod: null, side: "both", amountMl: 80, diaperKind: null,
    note: null, completed: true, recurrence: null, occurrenceId: null,
    createdAt: 1, updatedAt: 1, deletedAt: null,
  };
  const snapshot = {
    schemaVersion: 1, revision: 1, generation: 1,
    babies: [baby], events: [event], notes: [], reminders: [],
    settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 1 },
  };

  it("loads a snapshot containing pumping events", () => {
    const loaded = migrateBabyCareSnapshot(structuredClone(snapshot));
    expect(loaded?.events[0]?.category).toBe("pumping");
  });

  it("preserves unknown future categories instead of dropping the snapshot", () => {
    const future = structuredClone(snapshot);
    (future.events[0] as { category: string }).category = "tummy-time";
    const loaded = migrateBabyCareSnapshot(future);
    expect(loaded).not.toBeNull();
    expect(loaded?.events).toHaveLength(1);
  });

  it("loads an old snapshot without pumping events", () => {
    const old = structuredClone(snapshot);
    old.events = [];
    expect(migrateBabyCareSnapshot(old)?.events).toEqual([]);
  });
});
