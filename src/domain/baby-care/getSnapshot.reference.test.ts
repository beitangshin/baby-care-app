import { describe, expect, it } from "vitest";
import { BabyCareService } from "./service";
import { MemoryBabyCareRepository } from "./storage";
import type { BabyCareSnapshot, BabyCareSnapshotView, CareEvent } from "./types";

const fixedClock = () => 1_700_000_000_000;

function createService(repository: MemoryBabyCareRepository = new MemoryBabyCareRepository()): BabyCareService {
  let nextId = 0;
  return new BabyCareService(repository, {
    idFactory: () => `id-${++nextId}`,
    clock: fixedClock,
  });
}

const newBaby = () => ({
  displayName: "小宝",
  birthDate: "2026-01-02",
  birthTime: null,
  timeZone: "UTC",
});

const persistedSnapshot: BabyCareSnapshot = {
  schemaVersion: 1,
  revision: 3,
  generation: 0,
  babies: [
    {
      id: "persisted-baby",
      displayName: "大宝",
      birthDate: "2025-12-01",
      birthTime: null,
      timeZone: "UTC",
      archivedAt: null,
      createdAt: 0,
      updatedAt: 0,
    },
  ],
  events: [],
  notes: [],
  reminders: [],
  settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 0 },
};

describe("BabyCareService.getSnapshot reference stability", () => {
  it("G1: returns the exact same object across consecutive reads after ready()", async () => {
    const service = createService();
    await service.ready();

    const first = service.getSnapshot();
    const second = service.getSnapshot();

    expect(second).toBe(first);
    expect(first.revision).toBe(0);
    expect(first.babies).toHaveLength(0);
  });

  it("G2: returns a fresh reference after addBaby() and keeps it stable afterwards", async () => {
    const service = createService();
    await service.ready();
    const before = service.getSnapshot();

    const baby = await service.addBaby(newBaby());
    const after = service.getSnapshot();

    expect(after).not.toBe(before);
    expect(after.revision).toBe(1);
    expect(after.babies).toHaveLength(1);
    expect(after.babies[0]?.id).toBe(baby.id);
    expect(Object.isFrozen(after)).toBe(true);
    expect(Object.isFrozen(after.babies)).toBe(true);
    expect(service.getSnapshot()).toBe(after);
    expect(service.getSnapshot()).toBe(after);
  });

  it("G3: the exposed snapshot is deeply frozen, so callers cannot mutate it or service state", async () => {
    const service = createService();
    await service.ready();
    await service.addBaby(newBaby());

    const exposed = service.getSnapshot();
    const originalZone = exposed.settings.timeZone;
    expect(Object.isFrozen(exposed)).toBe(true);
    expect(Object.isFrozen(exposed.babies)).toBe(true);
    expect(Object.isFrozen(exposed.settings)).toBe(true);

    expect(() => { (exposed as { revision: number }).revision = 99; }).toThrow(TypeError);
    expect(() => { (exposed.babies as unknown as Array<{ id: string }>).push({ id: "injected" }); }).toThrow(TypeError);
    expect(() => { if (exposed.babies[0]) (exposed.babies[0] as { displayName: string }).displayName = "篡改"; }).toThrow(TypeError);
    expect(() => { (exposed.settings as { timeZone: string }).timeZone = "Asia/Tokyo"; }).toThrow(TypeError);

    // The failed writes left the cached view and the read methods untouched.
    expect(service.getSnapshot()).toBe(exposed);
    expect(service.getSnapshot().revision).toBe(1);
    expect(service.getSnapshot().babies[0]?.displayName).toBe("小宝");
    expect(service.getSnapshot().settings.timeZone).toBe(originalZone);
    expect(service.listBabies()).toHaveLength(1);
    expect(service.listBabies()[0]?.id).toBe("id-1");

    // A later write rebuilds a fresh frozen view from the untouched internal snapshot.
    const next = await service.addBaby({ ...newBaby(), displayName: "二宝" });
    expect(next.displayName).toBe("二宝");
    const fresh = service.getSnapshot();
    expect(fresh).not.toBe(exposed);
    expect(Object.isFrozen(fresh)).toBe(true);
    expect(fresh.babies.map((item) => item.id)).toEqual(["id-1", "id-3"]);
    expect(fresh.revision).toBe(2);
  });

  it("G10: report() events do not alias the internal snapshot", async () => {
    const service = createService();
    await service.ready();
    const baby = await service.addBaby(newBaby());
    const created = await service.addEvent({
      babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00", note: "120 ml",
    });

    const report = service.report(baby.id, 0, Number.MAX_SAFE_INTEGER);
    expect(report.events).toHaveLength(1);
    (report.events[0] as CareEvent).note = "tampered";

    expect(service.getEvent(created.id)?.note).toBe("120 ml");
    expect(service.getSnapshot().events[0]?.note).toBe("120 ml");
  });

  it("G4a: invalidates the cached reference when load() completes after an early read", async () => {
    const repository = new MemoryBabyCareRepository();
    repository.snapshot = structuredClone(persistedSnapshot);
    const service = createService(repository);

    const beforeReady = service.getSnapshot();
    expect(beforeReady.babies).toHaveLength(0);

    await service.ready();
    const afterReady = service.getSnapshot();

    expect(afterReady).not.toBe(beforeReady);
    expect(afterReady.revision).toBe(3);
    expect(afterReady.babies.map((item) => item.id)).toEqual(["persisted-baby"]);
    expect(service.getSnapshot()).toBe(afterReady);
  });

  it("G4b: invalidates the cached reference on clear() and empties the view", async () => {
    const service = createService();
    await service.ready();
    await service.addBaby(newBaby());
    const beforeClear = service.getSnapshot();

    await service.clear();
    const afterClear = service.getSnapshot();

    expect(afterClear).not.toBe(beforeClear);
    expect(afterClear.babies).toHaveLength(0);
    expect(afterClear.revision).toBe(0);
    expect(service.getSnapshot()).toBe(afterClear);
  });

  it("G9: listeners receive the same reference that getSnapshot() returns", async () => {
    const service = createService();
    await service.ready();
    const pairs: Array<[BabyCareSnapshotView, BabyCareSnapshotView]> = [];
    service.subscribe((snapshot) => pairs.push([snapshot, service.getSnapshot()]));

    await service.addBaby(newBaby());
    await service.addBaby({ ...newBaby(), displayName: "二宝" });

    expect(pairs).toHaveLength(2);
    expect(pairs[0]?.[0]).toBe(pairs[0]?.[1]);
    expect(pairs[1]?.[0]).toBe(pairs[1]?.[1]);
    expect(pairs[0]?.[0]).not.toBe(pairs[1]?.[0]);
  });
});
