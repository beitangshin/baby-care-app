import { describe, expect, it } from "vitest";
import { localDateTimeToEpoch } from "./time";
import { MemoryBabyCareRepository } from "./storage";
import { BabyCareService } from "./service";
import type { BabyCareRepository, BabyCareSnapshot, CareEvent } from "./types";

const baseSnapshot = (): BabyCareSnapshot => ({
  schemaVersion: 1,
  revision: 0,
  generation: 0,
  babies: [{
    id: "baby-1",
    displayName: "小宝",
    birthDate: "2026-01-02",
    birthTime: null,
    timeZone: "Europe/Berlin",
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  }],
  events: [],
  notes: [],
  reminders: [],
  settings: { timeZone: "Europe/Berlin", weekStartsOn: 1, remindersEnabled: true, updatedAt: 1 },
});

const sourceEvent = (overrides: Partial<CareEvent> = {}): CareEvent => ({
  id: "source-event",
  babyId: "baby-1",
  category: "sleep",
  startsAt: localDateTimeToEpoch("2026-03-28", "22:30", "Europe/Berlin"),
  localDate: "2026-03-28",
  localTime: "22:30",
  timeZone: "Europe/Berlin",
  durationMinutes: 45,
  endedAt: null,
  feedingMethod: null,
  side: null,
  amountMl: null,
  diaperKind: null, waistCm: null, systolic: null, diastolic: null, pulse: null,
  note: "晚睡",
  completed: true,
  recurrence: { frequency: "daily", interval: 1, count: 4 },
  occurrenceId: "source-occurrence",
  createdAt: 10,
  updatedAt: 20,
  deletedAt: null,
  ...overrides,
});

function serviceWith(snapshot: BabyCareSnapshot, ids = ["new-event", "new-outbox"]): {
  service: BabyCareService;
  repository: MemoryBabyCareRepository;
} {
  const repository = new MemoryBabyCareRepository();
  repository.snapshot = structuredClone(snapshot);
  let index = 0;
  const service = new BabyCareService(repository, {
    idFactory: () => ids[index++] ?? `generated-${index}`,
    clock: () => 1_800_000_000_000,
  });
  return { service, repository };
}

describe("BabyCareService.copySchedule", () => {
  it("returns a no-op without saving, notifying, or changing revision when source or targets are unavailable", async () => {
    const snapshot = baseSnapshot();
    snapshot.events = [sourceEvent({ localDate: "2026-03-27" })];
    const { service, repository } = serviceWith(snapshot);
    let saveCount = 0;
    const save = repository.save.bind(repository);
    repository.save = async (...args) => { saveCount += 1; await save(...args); };
    let listenerCount = 0;
    service.subscribe(() => { listenerCount += 1; });
    await service.ready();

    await expect(service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-04-01"] })).resolves.toEqual([]);
    await expect(service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-27", targetDates: [] })).resolves.toEqual([]);
    await expect(service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-27", targetDates: ["not-a-date", "2026-02-30"] })).resolves.toEqual([]);

    expect(saveCount).toBe(0);
    expect(listenerCount).toBe(0);
    expect(service.getSnapshot().revision).toBe(0);
    expect(repository.snapshot?.revision).toBe(0);
  });

  it("copies every source event to unique valid target dates, skips the source date, and preserves event semantics", async () => {
    const snapshot = baseSnapshot();
    snapshot.events = [
      sourceEvent(),
      sourceEvent({ id: "source-note", category: "note", localTime: "08:15", startsAt: localDateTimeToEpoch("2026-03-28", "08:15", "Europe/Berlin"), note: null, durationMinutes: null, completed: false, recurrence: null, occurrenceId: null }),
      sourceEvent({ id: "deleted-source", deletedAt: 99 }),
    ];
    const { service, repository } = serviceWith(snapshot, ["clone-1", "clone-2", "outbox-1", "outbox-2"]);
    let saveCount = 0;
    let savedOutboxLength = 0;
    const save = repository.save.bind(repository);
    repository.save = async (next, outbox) => { saveCount += 1; savedOutboxLength = outbox?.length ?? 0; await save(next, outbox); };
    let listenerCount = 0;
    service.subscribe(() => { listenerCount += 1; });
    await service.ready();

    const copied = await service.copySchedule({
      babyId: "baby-1",
      sourceDate: " 2026-03-28 ",
      targetDates: ["2026-03-28", " 2026-03-29 ", "2026-03-29", "2026-04-01"],
    });

    expect(copied).toHaveLength(4);
    expect(copied.map((event) => event.localDate)).toEqual([
      "2026-03-29", "2026-03-29", "2026-04-01", "2026-04-01",
    ]);
    expect(new Set(copied.map((event) => event.id)).size).toBe(4);
    expect(copied.every((event) => event.recurrence === null && event.occurrenceId === null)).toBe(true);
    expect(copied[0]).toMatchObject({
      babyId: "baby-1", category: "sleep", localTime: "22:30", timeZone: "Europe/Berlin",
      durationMinutes: 45, note: "晚睡", completed: true, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
    });
    expect(copied[0]?.startsAt).toBe(localDateTimeToEpoch("2026-03-29", "22:30", "Europe/Berlin"));
    expect(copied[2]?.startsAt).toBe(localDateTimeToEpoch("2026-04-01", "22:30", "Europe/Berlin"));
    expect(copied[0]?.startsAt).not.toBe(sourceEvent().startsAt + 24 * 60 * 60 * 1000);

    expect(saveCount).toBe(1);
    expect(savedOutboxLength).toBe(4);
    expect(listenerCount).toBe(1);
    expect(service.getSnapshot().revision).toBe(1);
    expect(repository.snapshot?.revision).toBe(1);
    expect(service.listEvents("baby-1")).toHaveLength(6);
  });

  it("copies reminder semantics with the cloned event in the same persistence batch", async () => {
    const snapshot = baseSnapshot();
    snapshot.events = [sourceEvent()];
    snapshot.reminders = [{
      id: "source-reminder",
      eventId: "source-event",
      triggerAt: sourceEvent().startsAt - 5 * 60 * 1000,
      enabled: false,
      deliveredAt: 123,
      createdAt: 30,
      updatedAt: 40,
    }];
    const { service, repository } = serviceWith(snapshot, ["clone-event", "clone-reminder", "event-outbox", "reminder-outbox"]);
    let savedOutboxLength = 0;
    const save = repository.save.bind(repository);
    repository.save = async (next, outbox) => { savedOutboxLength = outbox?.length ?? 0; await save(next, outbox); };
    await service.ready();

    const copied = await service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-03-29"] });
    const copiedReminder = service.listReminders(copied[0]?.id)[0];

    expect(copiedReminder).toMatchObject({ enabled: false, deliveredAt: null, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000 });
    expect(copiedReminder?.triggerAt).toBe(copied[0]!.startsAt - 5 * 60 * 1000);
    expect(savedOutboxLength).toBe(2);
  });

  it("keeps existing target events and does not alias returned clones or persisted data", async () => {
    const snapshot = baseSnapshot();
    const existing = sourceEvent({ id: "existing-target", localDate: "2026-04-01", startsAt: localDateTimeToEpoch("2026-04-01", "09:00", "Europe/Berlin"), note: "已有" });
    snapshot.events = [sourceEvent(), existing];
    const { service, repository } = serviceWith(snapshot, ["clone-1", "outbox-1"]);
    await service.ready();

    const copied = await service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-04-01"] });
    copied[0]!.note = "篡改返回值";
    copied[0]!.localDate = "2099-01-01";

    expect(service.getEvent("existing-target")?.note).toBe("已有");
    expect(service.getSnapshot().events.find((event) => event.id === "clone-1")?.note).toBe("晚睡");
    expect(service.getSnapshot().events.find((event) => event.id === "clone-1")?.localDate).toBe("2026-04-01");
    expect(repository.snapshot?.events.find((event) => event.id === "clone-1")?.note).toBe("晚睡");
  });

  it("skips equivalent active target events and is idempotent across repeated copies", async () => {
    const snapshot = baseSnapshot();
    const existing = sourceEvent({ id: "existing-equivalent", localDate: "2026-04-01", startsAt: localDateTimeToEpoch("2026-04-01", "22:30", "Europe/Berlin") });
    snapshot.events = [sourceEvent(), existing];
    const { service, repository } = serviceWith(snapshot, ["clone-1", "outbox-1"]);
    let saveCount = 0;
    const save = repository.save.bind(repository);
    repository.save = async (...args) => { saveCount += 1; await save(...args); };
    await service.ready();

    await expect(service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-04-01"] })).resolves.toEqual([]);
    expect(saveCount).toBe(0);
    expect(service.listEvents("baby-1")).toHaveLength(2);
    const first = await service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-04-02"] });
    const second = await service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-04-02"] });
    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(saveCount).toBe(1);
    expect(service.listEvents("baby-1")).toHaveLength(3);
  });

  it("rejects nonexistent DST wall times atomically", async () => {
    const snapshot = baseSnapshot();
    snapshot.events = [sourceEvent({ localTime: "02:30", startsAt: localDateTimeToEpoch("2026-03-28", "02:30", "Europe/Berlin") })];
    const { service, repository } = serviceWith(snapshot, ["unused"]);
    let saveCount = 0;
    const save = repository.save.bind(repository);
    repository.save = async (...args) => { saveCount += 1; await save(...args); };
    await service.ready();

    await expect(service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-03-29", "2026-03-30"] })).rejects.toThrow("不存在");
    expect(saveCount).toBe(0);
    expect(service.listEvents("baby-1")).toHaveLength(1);
  });

  it("waits for initial load before saving and serializes with other writes", async () => {
    let releaseLoad!: (snapshot: BabyCareSnapshot) => void;
    let saveCount = 0;
    const loaded = new Promise<BabyCareSnapshot>((resolve) => { releaseLoad = resolve; });
    const repository: BabyCareRepository = {
      load: () => loaded,
      save: async () => { saveCount += 1; },
      clear: async () => undefined,
    };
    const service = new BabyCareService(repository, { idFactory: () => "unused", clock: () => 1_800_000_000_000 });
    const copy = service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-03-29"] });
    await Promise.resolve();
    expect(saveCount).toBe(0);
    const snapshot = baseSnapshot();
    snapshot.events = [sourceEvent()];
    releaseLoad(snapshot);
    await expect(copy).resolves.toHaveLength(1);
    expect(saveCount).toBe(1);
  });

  it("does not publish a failed save or leave a half-written snapshot", async () => {
    const snapshot = baseSnapshot();
    snapshot.events = [sourceEvent()];
    const { service, repository } = serviceWith(snapshot, ["clone-1", "outbox-1"]);
    repository.failSave = true;
    let listenerCount = 0;
    service.subscribe(() => { listenerCount += 1; });
    await service.ready();

    await expect(service.copySchedule({ babyId: "baby-1", sourceDate: "2026-03-28", targetDates: ["2026-03-29"] })).rejects.toThrow("存储失败");
    expect(listenerCount).toBe(0);
    expect(service.getSnapshot().revision).toBe(0);
    expect(service.listEvents("baby-1")).toHaveLength(1);
  });
});
