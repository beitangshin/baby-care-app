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
  it("shows only the latest pumping start time, with no ongoing state or totals", () => {
    const handoff = buildHandoff(
      [
        handoffEvent({
          startsAt: NOW - 3 * 3_600_000, localTime: "09:00",
          endedAt: NOW - 3 * 3_600_000 + 20 * 60_000, durationMinutes: 20,
          side: "both", amountMl: 80, note: "双侧 80ml",
        }),
        handoffEvent({ startsAt: NOW - 15 * 60_000, localTime: "11:45" }),
      ],
      NOW,
      TODAY,
    );
    expect(handoff.latest.pumping?.localTime).toBe("11:45");
    expect(handoff).not.toHaveProperty("ongoingPumping");
    expect(handoff).not.toHaveProperty("todayPumpingCount");
    expect(handoff).not.toHaveProperty("todayPumpingMinutes");
    expect(handoff).not.toHaveProperty("todayPumpingMl");
  });

  it("never shows side, amount or duration for pumping, even on legacy records", () => {
    expect(formatCareDetail(handoffEvent({
      side: "left", amountMl: 60, durationMinutes: 25,
      endedAt: NOW + 25 * 60_000, note: "左侧 60ml",
    }))).toBe("");
    // Other categories keep their structured detail.
    expect(formatCareDetail(handoffEvent({
      category: "sleep", durationMinutes: 90,
    }))).toBe("1 小时 30 分钟");
  });
});

describe("pumping trends", () => {
  it("excludes pumping from statistics without touching other totals", () => {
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
    expect(trends).not.toHaveProperty("pumpingCount");
    expect(trends).not.toHaveProperty("pumpingMinutes");
    expect(trends).not.toHaveProperty("pumpingMl");
    expect(trends).not.toHaveProperty("avgPumpingCount");
    expect(trends).not.toHaveProperty("avgPumpingMinutes");
    expect(trends.days.at(-1)).not.toHaveProperty("pumpingMinutes");
    expect(trends.feedingCount).toBe(1);
    expect(trends.feedingMl).toBe(50);
    expect(trends.sleepMinutes).toBe(600);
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

  it("records one pumping event at its start time with no duration or structured fields", async () => {
    const { service, baby } = await makeService();
    // Exactly what the single-tap quick-log sends.
    const event = await service.addEvent({
      babyId: baby.id, category: "pumping",
      startsAt: NOW, localDate: TODAY, localTime: "12:00",
      completed: true,
    });
    expect(event).toMatchObject({
      category: "pumping", startsAt: NOW, localTime: "12:00",
      durationMinutes: null, endedAt: null, side: null, amountMl: null,
    });
    // Details the parents care about go in the note.
    const noted = await service.updateEvent(event.id, { note: "双侧，约 80ml" });
    expect(noted.note).toBe("双侧，约 80ml");
    expect(noted.durationMinutes).toBeNull();
    expect(noted.endedAt).toBeNull();
  });

  it("still accepts legacy/old-client pumping payloads instead of breaking them", async () => {
    const { service, baby } = await makeService();
    const started = await service.addEvent({
      babyId: baby.id, category: "pumping",
      startsAt: Date.UTC(2026, 11, 20, 23, 50), localDate: TODAY, localTime: "23:50",
      completed: true,
    });
    // An old cached client tapping “吸完了” sends endedAt; it must not error.
    const ended = await service.updateEvent(started.id, {
      endedAt: Date.UTC(2026, 11, 21, 0, 20), completed: true,
    });
    expect(ended.category).toBe("pumping");
    // …but the new display/stats ignore that duration entirely.
    expect(formatCareDetail(ended)).toBe("");
  });

  it("rejects feeding-only fields on pumping and pumping fields elsewhere", async () => {
    const { service, baby } = await makeService();
    const base = { babyId: baby.id, localDate: TODAY, localTime: "08:00" } as const;
    await expect(service.addEvent({ ...base, category: "pumping", feedingMethod: "bottle" }))
      .rejects.toThrow("喂养方式只能用于喂养记录");
    await expect(service.addEvent({ ...base, category: "diaper", amountMl: 80 }))
      .rejects.toThrow("奶量只能用于喂养或吸奶记录");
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
    note: "双侧 80ml", completed: true, recurrence: null, occurrenceId: null,
    createdAt: 1, updatedAt: 1, deletedAt: null,
  };
  const snapshot = {
    schemaVersion: 1, revision: 1, generation: 1,
    babies: [baby], events: [event], notes: [], reminders: [],
    settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 1 },
  };

  it("loads a legacy pumping record with duration and shows start time + note only", () => {
    const loaded = migrateBabyCareSnapshot(structuredClone(snapshot));
    const loadedEvent = loaded?.events[0];
    expect(loadedEvent?.category).toBe("pumping");
    expect(loadedEvent?.localTime).toBe("12:00");
    expect(loadedEvent?.note).toBe("双侧 80ml");
    expect(formatCareDetail(loadedEvent!)).toBe("");
    const handoff = buildHandoff(loaded!.events, NOW + 3_600_000, TODAY);
    expect(handoff.latest.pumping?.localTime).toBe("12:00");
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
