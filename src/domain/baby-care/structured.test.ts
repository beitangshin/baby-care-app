import { describe, expect, it } from "vitest";
import { BabyCareService } from "./service";
import { MemoryBabyCareRepository, migrateBabyCareSnapshot } from "./storage";

async function makeService() {
  let nextId = 0;
  const service = new BabyCareService(new MemoryBabyCareRepository(), {
    idFactory: () => `id-${++nextId}`,
    clock: () => 1_700_000_000_000,
  });
  await service.ready();
  const baby = await service.addBaby({
    displayName: "小宝",
    birthDate: "2026-01-02",
    birthTime: null,
    timeZone: "UTC",
  });
  return { service, baby };
}

describe("structured care records", () => {
  it("stores feeding method, side, amount, duration and diaper kind", async () => {
    const { service, baby } = await makeService();
    const bottle = await service.addEvent({
      babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00",
      feedingMethod: "bottle", amountMl: 120, durationMinutes: 15,
    });
    const breast = await service.addEvent({
      babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "11:00",
      feedingMethod: "breast", side: "left", durationMinutes: 20,
    });
    const diaper = await service.addEvent({
      babyId: baby.id, category: "diaper", localDate: "2026-01-02", localTime: "11:30",
      diaperKind: "both",
    });

    expect(bottle).toMatchObject({ feedingMethod: "bottle", amountMl: 120, side: null, durationMinutes: 15 });
    expect(breast).toMatchObject({ feedingMethod: "breast", side: "left", amountMl: null });
    expect(diaper).toMatchObject({ diaperKind: "both", feedingMethod: null });
  });

  it("defaults structured fields to null for plain records", async () => {
    const { service, baby } = await makeService();
    const event = await service.addEvent({
      babyId: baby.id, category: "sleep", localDate: "2026-01-02", localTime: "22:00",
    });
    expect(event).toMatchObject({
      feedingMethod: null, side: null, amountMl: null, diaperKind: null, durationMinutes: null,
    });
  });

  it("rejects structured fields on the wrong category and invalid amounts", async () => {
    const { service, baby } = await makeService();
    const base = { babyId: baby.id, localDate: "2026-01-02", localTime: "08:00" } as const;
    await expect(service.addEvent({ ...base, category: "sleep", amountMl: 120 })).rejects.toThrow("奶量只能用于喂养或吸奶记录");
    await expect(service.addEvent({ ...base, category: "diaper", side: "left" })).rejects.toThrow("左右侧只能用于喂养或吸奶记录");
    await expect(service.addEvent({ ...base, category: "feeding", diaperKind: "wet" })).rejects.toThrow("尿布类型只能用于换尿布记录");
    await expect(service.addEvent({ ...base, category: "feeding", feedingMethod: "bottle", amountMl: 0 })).rejects.toThrow("奶量无效");
    await expect(service.addEvent({ ...base, category: "feeding", feedingMethod: "bottle", amountMl: 5000 })).rejects.toThrow("奶量无效");
  });

  it("clears structured fields when the category changes", async () => {
    const { service, baby } = await makeService();
    const created = await service.addEvent({
      babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00",
      feedingMethod: "bottle", amountMl: 120,
    });
    const updated = await service.updateEvent(created.id, { category: "note" });
    expect(updated).toMatchObject({ category: "note", feedingMethod: null, amountMl: null, side: null });
  });

  it("keeps structured fields when copying a schedule", async () => {
    const { service, baby } = await makeService();
    await service.addEvent({
      babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00",
      feedingMethod: "bottle", amountMl: 90, durationMinutes: 10,
    });
    const copied = await service.copySchedule({
      babyId: baby.id, sourceDate: "2026-01-02", targetDates: ["2026-01-03"],
    });
    expect(copied).toHaveLength(1);
    expect(copied[0]).toMatchObject({ feedingMethod: "bottle", amountMl: 90, durationMinutes: 10 });
  });

  it("migrates old snapshots without structured fields", () => {
    const migrated = migrateBabyCareSnapshot({
      schemaVersion: 1, revision: 3, generation: 0,
      babies: [{ id: "baby-1", displayName: "小宝", birthDate: "2026-01-02", birthTime: null, timeZone: "UTC", archivedAt: null, createdAt: 0, updatedAt: 0 }],
      events: [{
        id: "event-1", babyId: "baby-1", category: "feeding", startsAt: 0,
        localDate: "2026-01-02", localTime: "08:00", timeZone: "UTC",
        durationMinutes: null, note: "奶量 120 ml", completed: true,
        recurrence: null, occurrenceId: null, createdAt: 0, updatedAt: 0, deletedAt: null,
      }],
      notes: [], reminders: [],
      settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 0 },
    });
    expect(migrated?.events[0]).toMatchObject({
      feedingMethod: null, side: null, amountMl: null, diaperKind: null, note: "奶量 120 ml",
    });
  });
});

describe("sleep wake-up time", () => {
  it("derives duration from endedAt and supports waking up later", async () => {
    const { service, baby } = await makeService();
    const start = Date.UTC(2026, 0, 2, 20, 0);
    const sleep = await service.addEvent({
      babyId: baby.id, category: "sleep", startsAt: start,
      localDate: "2026-01-02", localTime: "20:00", completed: true,
    });
    expect(sleep).toMatchObject({ endedAt: null, durationMinutes: null });

    const woke = await service.updateEvent(sleep.id, { endedAt: start + 6.5 * 60 * 60_000 });
    expect(woke.durationMinutes).toBe(390);

    const nap = await service.addEvent({
      babyId: baby.id, category: "sleep", startsAt: start,
      localDate: "2026-01-02", localTime: "20:00",
      endedAt: start + 45 * 60_000,
    });
    expect(nap.durationMinutes).toBe(45);
  });

  it("rejects a wake-up time before the start or on other categories", async () => {
    const { service, baby } = await makeService();
    const start = Date.UTC(2026, 0, 2, 20, 0);
    await expect(service.addEvent({
      babyId: baby.id, category: "sleep", startsAt: start,
      localDate: "2026-01-02", localTime: "20:00", endedAt: start - 60_000,
    })).rejects.toThrow("结束时间必须晚于开始时间");
    await expect(service.addEvent({
      babyId: baby.id, category: "diaper", startsAt: start,
      localDate: "2026-01-02", localTime: "20:00", endedAt: start + 60_000,
    })).rejects.toThrow("结束时间只能用于睡眠、吸奶或喂养记录");
  });
});

describe("merge duplicate babies", () => {
  it("moves events to the target baby and archives the duplicate", async () => {
    const { service, baby } = await makeService();
    const duplicate = await service.addBaby({
      displayName: "小宝", birthDate: "2026-01-02", birthTime: null, timeZone: "UTC",
    });
    await service.addEvent({ babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00", amountMl: 100, feedingMethod: "bottle" });
    await service.addEvent({ babyId: duplicate.id, category: "sleep", localDate: "2026-01-02", localTime: "20:00" });

    const result = await service.mergeBabies(duplicate.id, baby.id);
    expect(result.movedEvents).toBe(1);
    expect(service.listBabies()).toHaveLength(1);
    expect(service.listEvents(baby.id)).toHaveLength(2);
    await expect(service.mergeBabies(baby.id, baby.id)).rejects.toThrow("不能合并到自己");
  });
});

describe("delete baby permanently", () => {
  it("removes the baby and only its records", async () => {
    const { service, baby } = await makeService();
    const other = await service.addBaby({
      displayName: "二宝", birthDate: "2026-01-02", birthTime: null, timeZone: "UTC",
    });
    await service.addEvent({ babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00" });
    await service.addEvent({ babyId: other.id, category: "sleep", localDate: "2026-01-02", localTime: "20:00" });

    const result = await service.deleteBabyPermanently(other.id);
    expect(result.removedEvents).toBe(1);
    expect(service.listBabies().map((item) => item.id)).toEqual([baby.id]);
    expect(service.listEvents()).toHaveLength(1);
  });
});

describe("mother waist and blood pressure records", () => {
  it("stores waist and blood pressure and rejects out-of-range values", async () => {
    const { service, baby } = await makeService();
    const waist = await service.addEvent({ babyId: baby.id, category: "waist", localDate: "2026-01-02", localTime: "08:00", waistCm: 82.5 });
    const bp = await service.addEvent({ babyId: baby.id, category: "bloodPressure", localDate: "2026-01-02", localTime: "08:05", systolic: 140, diastolic: 81, pulse: 73 });
    expect(waist).toMatchObject({ waistCm: 82.5, systolic: null });
    expect(bp).toMatchObject({ systolic: 140, diastolic: 81, pulse: 73, waistCm: null });
    await expect(service.addEvent({ babyId: baby.id, category: "waist", localDate: "2026-01-02", localTime: "09:00", waistCm: 30 })).rejects.toThrow("腰围需在 40–200");
    await expect(service.addEvent({ babyId: baby.id, category: "waist", localDate: "2026-01-02", localTime: "09:00" })).rejects.toThrow("请填写腰围");
    await expect(service.addEvent({ babyId: baby.id, category: "bloodPressure", localDate: "2026-01-02", localTime: "09:00", systolic: 90, diastolic: 95 })).rejects.toThrow("舒张压必须小于收缩压");
    await expect(service.addEvent({ babyId: baby.id, category: "bloodPressure", localDate: "2026-01-02", localTime: "09:00", systolic: 300, diastolic: 80 })).rejects.toThrow("收缩压需在 60–260");
    await expect(service.addEvent({ babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "09:00", waistCm: 80 })).rejects.toThrow("腰围只能用于测腰围记录");
  });

  it("migrates legacy events without the new fields to nulls", async () => {
    const { service, baby } = await makeService();
    const created = await service.addEvent({ babyId: baby.id, category: "diaper", localDate: "2026-01-02", localTime: "08:00" });
    const snapshot = structuredClone(service.getSnapshot()) as unknown as { events: Array<Record<string, unknown>> };
    for (const event of snapshot.events) { delete event.waistCm; delete event.systolic; delete event.diastolic; delete event.pulse; }
    const migrated = migrateBabyCareSnapshot(snapshot);
    expect(migrated?.events[0]).toMatchObject({ id: created.id, waistCm: null, systolic: null, diastolic: null, pulse: null });
  });
});

describe("vitamin D and probiotic records", () => {
  it("stores plain one-tap supplement events and rejects structured fields on them", async () => {
    const { service, baby } = await makeService();
    const vitaminD = await service.addEvent({ babyId: baby.id, category: "vitaminD", localDate: "2026-01-02", localTime: "08:00", completed: true });
    const probiotic = await service.addEvent({ babyId: baby.id, category: "probiotic", localDate: "2026-01-02", localTime: "08:05", note: "5 滴", completed: true });
    expect(vitaminD).toMatchObject({ category: "vitaminD", waistCm: null, amountMl: null, note: null });
    expect(probiotic).toMatchObject({ category: "probiotic", note: "5 滴" });
    await expect(service.addEvent({ babyId: baby.id, category: "vitaminD", localDate: "2026-01-02", localTime: "09:00", waistCm: 80 })).rejects.toThrow("腰围只能用于测腰围记录");
    await expect(service.addEvent({ babyId: baby.id, category: "probiotic", localDate: "2026-01-02", localTime: "09:00", amountMl: 5 })).rejects.toThrow("奶量只能用于喂养或吸奶记录");
  });

  it("keeps supplement categories through snapshot migration and report totals", async () => {
    const { service, baby } = await makeService();
    await service.addEvent({ babyId: baby.id, category: "vitaminD", localDate: "2026-01-02", localTime: "08:00" });
    await service.addEvent({ babyId: baby.id, category: "probiotic", localDate: "2026-01-02", localTime: "08:05" });
    const migrated = migrateBabyCareSnapshot(structuredClone(service.getSnapshot()));
    expect(migrated?.events.map((event) => event.category)).toEqual(["vitaminD", "probiotic"]);
    const report = service.report(baby.id, 0, Date.UTC(2027, 0, 1));
    expect(report.totals.vitaminD).toBe(1);
    expect(report.totals.probiotic).toBe(1);
  });
});
