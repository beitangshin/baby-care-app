import { describe, expect, it } from "vitest";
import { expandRecurrence } from "./recurrence";
import { localDateTimeToEpoch } from "./time";
import { MemoryBabyCareRepository, migrateBabyCareSnapshot } from "./storage";
import { BabyCareService } from "./service";
import { assertCareEvent, assertRecurrence } from "./validation";
import type { BabyCareRepository, CareEvent } from "./types";

const event = (overrides: Partial<CareEvent> = {}): CareEvent => ({
  id: "event-1",
  babyId: "baby-1",
  category: "feeding",
  startsAt: localDateTimeToEpoch("2026-03-28", "08:00", "Europe/Berlin"),
  localDate: "2026-03-28",
  localTime: "08:00",
  timeZone: "Europe/Berlin",
  durationMinutes: null,
  endedAt: null,
  feedingMethod: null,
  side: null,
  amountMl: null,
  diaperKind: null, waistCm: null, systolic: null, diastolic: null, pulse: null,
  note: null,
  completed: false,
  recurrence: { frequency: "daily", interval: 1, count: 3 },
  occurrenceId: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
  ...overrides,
});

describe("baby-care recurrence and time", () => {
  it("expands count-bounded local dates across the Berlin DST transition", () => {
    const occurrences = expandRecurrence(
      event(),
      localDateTimeToEpoch("2026-03-28", "00:00", "Europe/Berlin"),
      localDateTimeToEpoch("2026-04-01", "00:00", "Europe/Berlin"),
    );
    expect(occurrences.map((item) => item.localDate)).toEqual([
      "2026-03-28",
      "2026-03-29",
      "2026-03-30",
    ]);
    expect(occurrences[0]?.startsAt).not.toBe(occurrences[1]?.startsAt);
  });

  it("omits exception dates and preserves occurrence identity", () => {
    const occurrences = expandRecurrence(
      event({ recurrence: { frequency: "daily", interval: 1, count: 4, exceptions: ["2026-03-29"] } }),
      localDateTimeToEpoch("2026-03-28", "00:00", "Europe/Berlin"),
      localDateTimeToEpoch("2026-04-02", "00:00", "Europe/Berlin"),
    );
    expect(occurrences.map((item) => item.localDate)).toEqual([
      "2026-03-28",
      "2026-03-30",
      "2026-03-31",
      "2026-04-01",
    ]);
    expect(occurrences.map((item) => item.id)).toEqual([
      "event-1::2026-03-28",
      "event-1::2026-03-30",
      "event-1::2026-03-31",
      "event-1::2026-04-01",
    ]);
  });

  it("rejects daily rules that also specify weekdays", () => {
    expect(() => assertRecurrence({ frequency: "daily", interval: 1, byWeekdays: [1] }))
      .toThrow("每日重复不支持按星期筛选");
  });

  it("rejects semantically invalid local dates and times with a supplied start instant", () => {
    const startsAt = localDateTimeToEpoch("2026-01-02", "08:00", "UTC");
    expect(() => assertCareEvent({
      babyId: "baby-1", category: "feeding", startsAt, localDate: "2026-02-30", localTime: "08:00", timeZone: "UTC",
    })).toThrow("事件日期格式无效");
    expect(() => assertCareEvent({
      babyId: "baby-1", category: "feeding", startsAt, localDate: "2026-01-02", localTime: "24:00", timeZone: "UTC",
    })).toThrow("事件时间格式无效");
  });
});

describe("baby-care snapshot migration", () => {
  const validSnapshot = {
    schemaVersion: 1, revision: 0, generation: 0,
    babies: [{ id: "baby-1", displayName: "小宝", birthDate: "2026-01-02", birthTime: null, timeZone: "UTC", archivedAt: null, createdAt: 0, updatedAt: 0 }],
    events: [], notes: [], reminders: [],
    settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 0 },
  };

  it.each([
    ["missing revision", { ...validSnapshot, revision: undefined }],
    ["invalid baby date", { ...validSnapshot, babies: [{ ...validSnapshot.babies[0], birthDate: "2026-02-30" }] }],
    ["invalid settings", { ...validSnapshot, settings: { ...validSnapshot.settings, timeZone: "Not/AZone" } }],
  ])("rejects %s at the load boundary", (_name, value) => {
    expect(migrateBabyCareSnapshot(value)).toBeNull();
  });

  it("returns a cloned, validated snapshot for a valid persisted value", () => {
    const migrated = migrateBabyCareSnapshot(validSnapshot);
    expect(migrated).not.toBeNull();
    expect(migrated?.babies[0]?.displayName).toBe("小宝");
  });
});

describe("baby-care service", () => {
  it("persists profiles, events, and outbox entries", async () => {
    let nextId = 0;
    const repository = new MemoryBabyCareRepository();
    const service = new BabyCareService(repository, {
      idFactory: () => `id-${++nextId}`,
      clock: () => 1_700_000_000_000,
    });
    await service.ready();

    const baby = await service.addBaby({
      displayName: "小宝",
      birthDate: "2026-01-02",
      birthTime: null,
      timeZone: "Europe/Berlin",
    });
    const created = await service.addEvent({
      babyId: baby.id,
      category: "sleep",
      localDate: "2026-03-28",
      localTime: "22:30",
      timeZone: "Europe/Berlin",
      note: "晚睡",
    });

    expect(service.listEvents(baby.id)).toHaveLength(1);
    expect(created.timeZone).toBe("Europe/Berlin");
    expect(await service.listOutbox()).toHaveLength(2);

    await service.deleteEvent(created.id);
    expect(service.listEvents(baby.id)).toHaveLength(0);
    expect((await service.listOutbox()).at(-1)?.operation).toBe("delete");
  });

  it("updates care entries and moves event-start reminders with the event", async () => {
    let nextId = 0;
    const scheduled: Array<{ reminderId: string; triggerAt: number }> = [];
    const service = new BabyCareService(new MemoryBabyCareRepository(), {
      idFactory: () => `id-${++nextId}`,
      clock: () => 1_700_000_000_000,
      alarmHooks: {
        schedule: (request) => { scheduled.push({ reminderId: request.reminderId, triggerAt: request.triggerAt }); },
        cancel: () => undefined,
      },
    });
    await service.ready();
    const baby = await service.addBaby({ displayName: "小宝", birthDate: "2026-01-02", birthTime: null, timeZone: "UTC" });
    const created = await service.addEvent({
      babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00", note: "初始记录",
    });
    await service.addReminder({ eventId: created.id, triggerAt: created.startsAt });

    const updated = await service.updateEvent(created.id, {
      localDate: "2026-01-03", localTime: "09:30", note: "奶量 120 ml",
    });

    expect(updated.localDate).toBe("2026-01-03");
    expect(updated.localTime).toBe("09:30");
    expect(updated.note).toBe("奶量 120 ml");
    const reminder = service.listReminders(created.id)[0];
    expect(reminder?.triggerAt).toBe(updated.startsAt);
    expect(scheduled.at(-1)).toMatchObject({ reminderId: reminder?.id, triggerAt: updated.startsAt });
  });

  it("rejects blank profiles before writing", async () => {
    const repository = new MemoryBabyCareRepository();
    const service = new BabyCareService(repository, { idFactory: () => "unused" });
    await service.ready();
    await expect(service.addBaby({
      displayName: "  ",
      birthDate: "2026-01-02",
      birthTime: null,
      timeZone: "UTC",
    })).rejects.toThrow("宝宝姓名不能为空");
    expect(service.listBabies()).toHaveLength(0);
    expect(await service.listOutbox()).toHaveLength(0);
  });

  it("waits for initial load before allowing mutations", async () => {
    let releaseLoad!: (snapshot: null) => void;
    let saveCount = 0;
    const loaded = new Promise<null>((resolve) => { releaseLoad = resolve; });
    const repository: BabyCareRepository = {
      load: () => loaded,
      save: async () => { saveCount += 1; },
      clear: async () => undefined,
    };
    const service = new BabyCareService(repository, { idFactory: () => "baby-1", clock: () => 1_700_000_000_000 });
    const mutation = service.addBaby({ displayName: "小宝", birthDate: "2026-01-02", birthTime: null, timeZone: "UTC" });
    await Promise.resolve();
    expect(saveCount).toBe(0);
    releaseLoad(null);
    await expect(mutation).resolves.toMatchObject({ id: "baby-1" });
    expect(saveCount).toBe(1);
  });
});
