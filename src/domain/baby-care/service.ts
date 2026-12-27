import { assertBabyProfile, assertCareEvent, assertRecurrence } from "./validation";
import { assertLocalDate, epochToLocal, localDateTimeToEpoch } from "./time";
import { buildReport } from "./reports";
import { migrateBabyCareSnapshot } from "./storage";
import { isRevisionConflict } from "./remoteStorage";
import type {
  AlarmHooks, BabyCareReport, BabyCareRepository, BabyCareSettings, BabyCareSnapshot,
  BabyProfile, BabyProfileUpdate, BabyCareSnapshotView, CareEvent, CareEventUpdate, CareNote,
  CareNoteUpdate, CopyCareScheduleInput, NewBabyProfile, NewCareEvent, NewCareNote, NewReminder, Reminder, OutboxEntry,
  BabyCareServiceOptions,
} from "./types";
import { BABY_CARE_SCHEMA_VERSION } from "./types";

export type BabyCareListener = (snapshot: BabyCareSnapshotView) => void;

const defaultZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const clone = <T>(value: T): T => structuredClone(value);
const deepFreeze = <T>(value: T): T => {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  return value;
};

function normalizeLocalDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  try {
    assertLocalDate(normalized);
    return normalized;
  } catch {
    return null;
  }
}

export class BabyCareService {
  private snapshot: BabyCareSnapshot;
  // Stable public view handed out by getSnapshot(). React's useSyncExternalStore
  // requires the same object identity until an actual write invalidates it.
  // It is deep-frozen so callers cannot mutate it and poison later reads.
  private cachedSnapshot: BabyCareSnapshotView;
  private readonly repository: BabyCareRepository;
  private readonly idFactory: () => string;
  private readonly clock: () => number;
  private readonly alarmHooks?: AlarmHooks;
  private readonly listeners = new Set<BabyCareListener>();
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly readyPromise: Promise<void>;

  constructor(repository: BabyCareRepository, options: BabyCareServiceOptions = {}) {
    this.repository = repository;
    this.idFactory = options.idFactory ?? (() => crypto.randomUUID());
    this.clock = options.clock ?? (() => Date.now());
    this.alarmHooks = options.alarmHooks;
    this.snapshot = this.emptySnapshot();
    this.cachedSnapshot = deepFreeze(clone(this.snapshot));
    this.readyPromise = this.load();
  }

  // Every internal snapshot assignment goes through here so the cached public
  // view is rebuilt in lockstep and never aliases `this.snapshot`. The public
  // copy is frozen; the mutable internal snapshot is what writes operate on.
  private setSnapshot(next: BabyCareSnapshot): void {
    this.snapshot = clone(next);
    this.cachedSnapshot = deepFreeze(clone(next));
  }

  private emptySnapshot(): BabyCareSnapshot {
    const now = this.clock();
    return {
      schemaVersion: BABY_CARE_SCHEMA_VERSION, revision: 0, generation: 0,
      babies: [], events: [], notes: [], reminders: [],
      settings: { timeZone: defaultZone(), weekStartsOn: 1, remindersEnabled: true, updatedAt: now },
    };
  }

  private async load(): Promise<void> {
    const loaded = migrateBabyCareSnapshot(await this.repository.load());
    if (loaded) this.setSnapshot(loaded);
  }

  async ready(): Promise<void> { await this.readyPromise; }
  getSnapshot(): BabyCareSnapshotView { return this.cachedSnapshot; }
  subscribe(listener: BabyCareListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Reload the snapshot from the repository (e.g. another device wrote).
   * Serialized with writes through the same queue, so it can never
   * overwrite a change that is still being saved. Returns true when the
   * visible snapshot changed.
   */
  async refresh(): Promise<boolean> {
    return this.enqueue(async () => {
      await this.readyPromise;
      return this.refreshLocked();
    });
  }

  private async refreshLocked(): Promise<boolean> {
    const loaded = migrateBabyCareSnapshot(await this.repository.load());
    if (loaded === null) {
      if (this.snapshot.babies.length === 0 && this.snapshot.events.length === 0) return false;
      const empty = this.emptySnapshot();
      empty.generation = this.snapshot.generation + 1;
      this.setSnapshot(empty);
    } else {
      if (loaded.generation === this.snapshot.generation && loaded.revision <= this.snapshot.revision) return false;
      this.setSnapshot(loaded);
    }
    for (const listener of this.listeners) listener(this.getSnapshot());
    return true;
  }

  /**
   * Run a write; if another device saved first (revision conflict),
   * reload their snapshot and reapply this change on top of it once,
   * instead of silently overwriting their work.
   */
  private async withConflictRetry<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!isRevisionConflict(error)) throw error;
      await this.refreshLocked();
      return operation();
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(operation, operation);
    this.writeQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async commit(next: BabyCareSnapshot, entity: OutboxEntry["entity"], entityId: string, operation: OutboxEntry["operation"], payload: unknown): Promise<void> {
    next.revision = this.snapshot.revision + 1;
    const entry: OutboxEntry = {
      id: this.idFactory(), entity, entityId, operation, payload: clone(payload),
      revision: next.revision, createdAt: this.clock(), attempts: 0, acknowledgedAt: null,
    };
    await this.repository.save(next, [entry]);
    this.setSnapshot(next);
    for (const listener of this.listeners) listener(this.getSnapshot());
  }

  private async mutate<T>(builder: (next: BabyCareSnapshot, now: number) => { value: T; entity: OutboxEntry["entity"]; entityId: string; operation?: OutboxEntry["operation"]; payload: unknown }): Promise<T> {
    return this.enqueue(async () => {
      await this.readyPromise;
      return this.withConflictRetry(async () => {
        const next = clone(this.snapshot);
        const built = builder(next, this.clock());
        await this.commit(next, built.entity, built.entityId, built.operation ?? "upsert", built.payload);
        return built.value;
      });
    });
  }

  listBabies(includeArchived = false): BabyProfile[] {
    return this.snapshot.babies.filter((baby) => includeArchived || baby.archivedAt === null).map(clone);
  }
  getBaby(id: string): BabyProfile | undefined { const baby = this.snapshot.babies.find((item) => item.id === id); return baby && clone(baby); }
  async addBaby(input: NewBabyProfile): Promise<BabyProfile> {
    assertBabyProfile(input);
    return this.mutate((next, now) => {
      const baby: BabyProfile = { id: this.idFactory(), ...input, displayName: input.displayName.trim(), archivedAt: null, createdAt: now, updatedAt: now };
      next.babies.push(baby); return { value: clone(baby), entity: "baby", entityId: baby.id, payload: baby };
    });
  }
  createBaby(input: NewBabyProfile): Promise<BabyProfile> { return this.addBaby(input); }
  async updateBaby(id: string, update: BabyProfileUpdate): Promise<BabyProfile> {
    return this.mutate((next, now) => {
      const baby = next.babies.find((item) => item.id === id); if (!baby) throw new Error("宝宝不存在");
      const candidate = { displayName: baby.displayName, birthDate: baby.birthDate, birthTime: baby.birthTime, timeZone: baby.timeZone, ...update };
      assertBabyProfile(candidate);
      Object.assign(baby, candidate, { displayName: candidate.displayName.trim(), updatedAt: now });
      return { value: clone(baby), entity: "baby", entityId: id, payload: baby };
    });
  }
  async archiveBaby(id: string): Promise<void> {
    await this.mutate((next, now) => {
      const baby = next.babies.find((item) => item.id === id); if (!baby) throw new Error("宝宝不存在");
      baby.archivedAt = now; baby.updatedAt = now;
      return { value: undefined, entity: "baby", entityId: id, operation: "delete", payload: baby };
    });
  }
  deleteBaby(id: string): Promise<void> { return this.archiveBaby(id); }

  /** Permanently remove a baby profile together with all its records. */
  async deleteBabyPermanently(id: string): Promise<{ removedEvents: number }> {
    return this.mutate((next) => {
      const baby = next.babies.find((item) => item.id === id);
      if (!baby) throw new Error("宝宝不存在");
      const removedEventIds = new Set(next.events.filter((event) => event.babyId === id).map((event) => event.id));
      next.events = next.events.filter((event) => event.babyId !== id);
      next.notes = next.notes.filter((note) => note.babyId !== id);
      next.reminders = next.reminders.filter((reminder) => !removedEventIds.has(reminder.eventId));
      next.babies = next.babies.filter((item) => item.id !== id);
      return { value: { removedEvents: removedEventIds.size }, entity: "baby", entityId: id, operation: "delete", payload: baby };
    });
  }

  /**
   * Merge a duplicate baby profile into another: every event and note moves
   * to the target baby, then the source profile is archived. Used to clean
   * up duplicates created by the old edit-profile bug.
   */
  async mergeBabies(sourceId: string, targetId: string): Promise<{ movedEvents: number; movedNotes: number }> {
    if (sourceId === targetId) throw new Error("不能合并到自己");
    return this.mutate((next, now) => {
      const source = next.babies.find((item) => item.id === sourceId && item.archivedAt === null);
      const target = next.babies.find((item) => item.id === targetId && item.archivedAt === null);
      if (!source || !target) throw new Error("宝宝不存在");
      let movedEvents = 0;
      let movedNotes = 0;
      for (const event of next.events) {
        if (event.babyId === sourceId) { event.babyId = targetId; event.updatedAt = now; movedEvents += 1; }
      }
      for (const note of next.notes) {
        if (note.babyId === sourceId) { note.babyId = targetId; note.updatedAt = now; movedNotes += 1; }
      }
      source.archivedAt = now;
      source.updatedAt = now;
      return { value: { movedEvents, movedNotes }, entity: "baby", entityId: sourceId, operation: "delete", payload: source };
    });
  }

  listEvents(babyId?: string, includeDeleted = false): CareEvent[] {
    return this.snapshot.events.filter((event) => (!babyId || event.babyId === babyId) && (includeDeleted || event.deletedAt === null)).map(clone);
  }

  async copySchedule(input: CopyCareScheduleInput): Promise<CareEvent[]> {
    return this.enqueue(async () => {
      await this.readyPromise;
      return this.withConflictRetry(async () => {
      const babyId = typeof input?.babyId === "string" ? input.babyId.trim() : "";
      const sourceDate = normalizeLocalDate(input?.sourceDate);
      const targetDates = Array.isArray(input?.targetDates)
        ? [...new Set(input.targetDates.map(normalizeLocalDate).filter((date): date is string => date !== null))]
            .filter((date) => date !== sourceDate)
        : [];
      if (!babyId || !sourceDate || targetDates.length === 0) return [];

      const sourceEvents = this.snapshot.events.filter((event) =>
        event.babyId === babyId && event.localDate === sourceDate && event.deletedAt === null,
      );
      if (sourceEvents.length === 0) return [];

      const next = clone(this.snapshot);
      const now = this.clock();
      const copiedEvents: CareEvent[] = [];
      const copiedReminders: Reminder[] = [];
      for (const targetDate of targetDates) {
        for (const source of sourceEvents) {
          const alreadyPresent = next.events.some((event) =>
            event.deletedAt === null &&
            event.babyId === source.babyId &&
            event.localDate === targetDate &&
            event.category === source.category &&
            event.localTime === source.localTime &&
            event.note === source.note &&
            event.durationMinutes === source.durationMinutes &&
            event.feedingMethod === source.feedingMethod &&
            event.side === source.side &&
            event.amountMl === source.amountMl &&
            event.diaperKind === source.diaperKind &&
            event.waistCm === source.waistCm && event.systolic === source.systolic &&
            event.diastolic === source.diastolic && event.pulse === source.pulse,
          );
          if (alreadyPresent) continue;

          const startsAt = localDateTimeToEpoch(targetDate, source.localTime, source.timeZone);
          const roundTrip = epochToLocal(startsAt, source.timeZone);
          if (roundTrip.date !== targetDate || roundTrip.time !== source.localTime) {
            throw new Error(`目标日期 ${targetDate} 的时间 ${source.localTime} 在时区 ${source.timeZone} 不存在（夏令时变更）`);
          }
          const copied: CareEvent = {
            ...clone(source),
            id: this.idFactory(),
            startsAt,
            endedAt: source.endedAt != null ? source.endedAt + (startsAt - source.startsAt) : null,
            localDate: targetDate,
            recurrence: null,
            occurrenceId: null,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          };
          copiedEvents.push(copied);
          next.events.push(copied);

          for (const reminder of next.reminders.filter((item) => item.eventId === source.id)) {
            const copiedReminder: Reminder = {
              ...clone(reminder),
              id: this.idFactory(),
              eventId: copied.id,
              triggerAt: copied.startsAt + (reminder.triggerAt - source.startsAt),
              deliveredAt: null,
              createdAt: now,
              updatedAt: now,
            };
            copiedReminders.push(copiedReminder);
            next.reminders.push(copiedReminder);
          }
        }
      }

      if (copiedEvents.length === 0) return [];
      next.revision = this.snapshot.revision + 1;
      const outbox: OutboxEntry[] = [
        ...copiedEvents.map((event) => ({
          id: this.idFactory(), entity: "event" as const, entityId: event.id, operation: "upsert" as const,
          payload: clone(event), revision: next.revision, createdAt: now, attempts: 0, acknowledgedAt: null,
        })),
        ...copiedReminders.map((reminder) => ({
          id: this.idFactory(), entity: "reminder" as const, entityId: reminder.id, operation: "upsert" as const,
          payload: clone(reminder), revision: next.revision, createdAt: now, attempts: 0, acknowledgedAt: null,
        })),
      ];
      await this.repository.save(next, outbox);
      this.setSnapshot(next);
      for (const listener of this.listeners) listener(this.getSnapshot());
      return clone(copiedEvents);
      });
    });
  }

  getEvent(id: string): CareEvent | undefined { const event = this.snapshot.events.find((item) => item.id === id); return event && clone(event); }
  async addEvent(input: NewCareEvent): Promise<CareEvent> {
    assertCareEvent(input);
    return this.mutate((next, now) => {
      if (!next.babies.some((baby) => baby.id === input.babyId && baby.archivedAt === null)) throw new Error("宝宝不存在");
      const timeZone = input.timeZone ?? next.settings.timeZone;
      const localDate = input.localDate ?? epochToLocal(input.startsAt ?? now, timeZone).date;
      const localTime = input.localTime ?? epochToLocal(input.startsAt ?? now, timeZone).time;
      const startsAt = input.startsAt ?? localDateTimeToEpoch(localDate, localTime, timeZone);
      const endedAt = input.endedAt ?? null;
      if (endedAt !== null && (endedAt <= startsAt || endedAt - startsAt > 24 * 60 * 60_000)) {
        throw new Error("结束时间必须晚于开始时间，且在 24 小时内");
      }
      const event: CareEvent = {
        id: this.idFactory(), babyId: input.babyId, category: input.category, startsAt, localDate, localTime, timeZone,
        durationMinutes: endedAt !== null ? Math.round((endedAt - startsAt) / 60_000) : input.durationMinutes ?? null,
        endedAt,
        feedingMethod: input.feedingMethod ?? null, side: input.side ?? null,
        amountMl: input.amountMl ?? null, diaperKind: input.diaperKind ?? null,
        waistCm: input.waistCm ?? null, systolic: input.systolic ?? null,
        diastolic: input.diastolic ?? null, pulse: input.pulse ?? null,
        note: input.note?.trim() || null, completed: input.completed ?? false,
        recurrence: input.recurrence ?? null, occurrenceId: null, createdAt: now, updatedAt: now, deletedAt: null,
      };
      assertRecurrence(event.recurrence); next.events.push(event);
      return { value: clone(event), entity: "event", entityId: event.id, payload: event };
    });
  }
  createEvent(input: NewCareEvent): Promise<CareEvent> { return this.addEvent(input); }
  async updateEvent(id: string, update: CareEventUpdate): Promise<CareEvent> {
    let rescheduleReminders = false;
    const updated = await this.mutate((next, now) => {
      const event = next.events.find((item) => item.id === id); if (!event || event.deletedAt !== null) throw new Error("事件不存在");
      const previousStartsAt = event.startsAt;
      const candidate = { ...event, ...update };
      if (update.category && update.category !== event.category) {
        if (update.feedingMethod === undefined) candidate.feedingMethod = null;
        if (update.side === undefined) candidate.side = null;
        if (update.amountMl === undefined) candidate.amountMl = null;
        if (update.diaperKind === undefined) candidate.diaperKind = null;
        if (update.waistCm === undefined) candidate.waistCm = null;
        if (update.systolic === undefined) candidate.systolic = null;
        if (update.diastolic === undefined) candidate.diastolic = null;
        if (update.pulse === undefined) candidate.pulse = null;
        if (update.endedAt === undefined && update.category !== "sleep" && update.category !== "feeding") candidate.endedAt = null;
      }
      assertCareEvent(candidate);
      if (update.localDate || update.localTime || update.timeZone) {
        const zone = candidate.timeZone;
        candidate.startsAt = localDateTimeToEpoch(candidate.localDate, candidate.localTime, zone);
      }
      if (candidate.endedAt != null) {
        if (candidate.endedAt <= candidate.startsAt || candidate.endedAt - candidate.startsAt > 24 * 60 * 60_000) {
          throw new Error("结束时间必须晚于开始时间，且在 24 小时内");
        }
        candidate.durationMinutes = Math.round((candidate.endedAt - candidate.startsAt) / 60_000);
      } else if (update.endedAt === null && update.durationMinutes === undefined) {
        candidate.durationMinutes = null;
      }
      const scheduleChanged = candidate.startsAt !== previousStartsAt;
      if (scheduleChanged) {
        for (const reminder of next.reminders) {
          if (reminder.eventId !== id || !reminder.enabled) continue;
          // Reminders created by the UI track the event start. Keep custom offsets intact.
          if (reminder.triggerAt === previousStartsAt) {
            reminder.triggerAt = candidate.startsAt;
            reminder.updatedAt = now;
            rescheduleReminders = true;
          }
        }
      }
      Object.assign(event, candidate, { updatedAt: now });
      return { value: clone(event), entity: "event", entityId: id, payload: event };
    });
    if (rescheduleReminders && this.alarmHooks) {
      for (const reminder of this.listReminders(id)) {
        if (reminder.enabled) {
          await this.alarmHooks.schedule({ reminderId: reminder.id, eventId: id, triggerAt: reminder.triggerAt, title: "宝宝提醒", body: "护理事项提醒" });
        }
      }
    }
    return updated;
  }
  async deleteEvent(id: string): Promise<void> {
    await this.mutate((next, now) => {
      const event = next.events.find((item) => item.id === id); if (!event || event.deletedAt !== null) throw new Error("事件不存在");
      event.deletedAt = now; event.updatedAt = now;
      return { value: undefined, entity: "event", entityId: id, operation: "delete", payload: event };
    });
  }

  listNotes(babyId?: string): CareNote[] { return this.snapshot.notes.filter((note) => (!babyId || note.babyId === babyId) && note.deletedAt === null).map(clone); }
  async addNote(input: NewCareNote): Promise<CareNote> {
    if (!input.body.trim()) throw new Error("备注不能为空");
    return this.mutate((next, now) => {
      if (!next.babies.some((baby) => baby.id === input.babyId && baby.archivedAt === null)) throw new Error("宝宝不存在");
      const note: CareNote = { id: this.idFactory(), babyId: input.babyId, body: input.body.trim(), createdAt: now, updatedAt: now, deletedAt: null };
      next.notes.push(note); return { value: clone(note), entity: "note", entityId: note.id, payload: note };
    });
  }
  async updateNote(id: string, update: CareNoteUpdate): Promise<CareNote> {
    return this.mutate((next, now) => {
      const note = next.notes.find((item) => item.id === id && item.deletedAt === null); if (!note) throw new Error("备注不存在");
      const body = update.body?.trim() ?? note.body; if (!body) throw new Error("备注不能为空");
      note.body = body; note.updatedAt = now; return { value: clone(note), entity: "note", entityId: id, payload: note };
    });
  }
  async deleteNote(id: string): Promise<void> {
    await this.mutate((next, now) => {
      const note = next.notes.find((item) => item.id === id && item.deletedAt === null); if (!note) throw new Error("备注不存在");
      note.deletedAt = now; note.updatedAt = now; return { value: undefined, entity: "note", entityId: id, operation: "delete", payload: note };
    });
  }

  async addReminder(input: NewReminder): Promise<Reminder> {
    const reminder = await this.mutate((next, now) => {
      if (!next.events.some((event) => event.id === input.eventId && event.deletedAt === null)) throw new Error("事件不存在");
      const created: Reminder = { id: this.idFactory(), eventId: input.eventId, triggerAt: input.triggerAt, enabled: input.enabled ?? true, deliveredAt: null, createdAt: now, updatedAt: now };
      next.reminders.push(created);
      return { value: clone(created), entity: "reminder", entityId: created.id, payload: created };
    });
    if (this.alarmHooks && reminder.enabled) {
      await this.alarmHooks.schedule({ reminderId: reminder.id, eventId: reminder.eventId, triggerAt: reminder.triggerAt, title: "宝宝提醒", body: "护理事项提醒" });
    }
    return reminder;
  }
  listReminders(eventId?: string): Reminder[] { return this.snapshot.reminders.filter((item) => !eventId || item.eventId === eventId).map(clone); }
  async cancelReminder(id: string): Promise<void> {
    await this.mutate((next, now) => {
      const reminder = next.reminders.find((item) => item.id === id); if (!reminder) throw new Error("提醒不存在");
      reminder.enabled = false; reminder.updatedAt = now;
      if (this.alarmHooks) void this.alarmHooks.cancel(id);
      return { value: undefined, entity: "reminder", entityId: id, payload: reminder };
    });
  }

  getSettings(): BabyCareSettings { return clone(this.snapshot.settings); }
  async updateSettings(update: Partial<BabyCareSettings>): Promise<BabyCareSettings> {
    return this.mutate((next, now) => {
      if (update.timeZone) {
        const candidate = { ...next.settings, ...update };
        new Intl.DateTimeFormat("en-US", { timeZone: candidate.timeZone }).format();
      }
      Object.assign(next.settings, update, { updatedAt: now });
      return { value: clone(next.settings), entity: "settings", entityId: "settings", payload: next.settings };
    });
  }
  report(babyId: string, from: number, to: number): BabyCareReport { return buildReport(babyId, clone(this.snapshot.events), from, to); }
  async listOutbox(): Promise<OutboxEntry[]> { return this.repository.listOutbox ? this.repository.listOutbox() : []; }
  async acknowledgeOutbox(ids: string[]): Promise<void> { if (this.repository.acknowledgeOutbox) await this.repository.acknowledgeOutbox(ids); }
  async clear(): Promise<void> {
    await this.enqueue(async () => {
      await this.readyPromise;
      await this.withConflictRetry(async () => {
        await this.repository.clear();
        const empty = this.emptySnapshot();
        empty.generation = this.snapshot.generation + 1;
        this.setSnapshot(empty);
        for (const listener of this.listeners) listener(this.getSnapshot());
      });
    });
  }
}
