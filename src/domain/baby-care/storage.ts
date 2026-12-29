import type { BabyCareRepository, BabyCareSnapshot, OutboxEntry } from "./types";
import { assertBabyProfile, assertCareEvent, assertRecurrence, assertTimeZone } from "./validation";

export const BABY_CARE_DB_NAME = "baby-care-pwa-baby-care";
export const BABY_CARE_DB_VERSION = 1;

export interface IndexedDbLike {
  open(name: string, version?: number): IDBOpenDBRequest;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class IndexedDbBabyCareRepository implements BabyCareRepository {
  private readonly databaseName: string;
  private readonly indexedDb: IndexedDbLike;
  private databasePromise: Promise<IDBDatabase> | null = null;

  constructor(options: { databaseName?: string; indexedDb?: IndexedDbLike } = {}) {
    this.databaseName = options.databaseName ?? BABY_CARE_DB_NAME;
    this.indexedDb = options.indexedDb ?? globalThis.indexedDB;
    if (!this.indexedDb) throw new Error("当前环境不支持 IndexedDB");
  }

  private open(): Promise<IDBDatabase> {
    if (this.databasePromise) return this.databasePromise;
    this.databasePromise = new Promise((resolve, reject) => {
      const request = this.indexedDb.open(this.databaseName, BABY_CARE_DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains("snapshots")) {
          database.createObjectStore("snapshots");
        }
        if (!database.objectStoreNames.contains("outbox")) {
          database.createObjectStore("outbox", { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
      request.onblocked = () => reject(new Error("IndexedDB upgrade blocked"));
    });
    return this.databasePromise;
  }

  async load(): Promise<BabyCareSnapshot | null> {
    const database = await this.open();
    const transaction = database.transaction("snapshots", "readonly");
    const result = await requestResult(transaction.objectStore("snapshots").get("current"));
    await transactionDone(transaction);
    return migrateBabyCareSnapshot(result);
  }

  async save(snapshot: BabyCareSnapshot, outbox: OutboxEntry[] = []): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(["snapshots", "outbox"], "readwrite");
    transaction.objectStore("snapshots").put(structuredClone(snapshot), "current");
    const outboxStore = transaction.objectStore("outbox");
    for (const entry of outbox) outboxStore.put(structuredClone(entry));
    await transactionDone(transaction);
  }

  async clear(): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(["snapshots", "outbox"], "readwrite");
    transaction.objectStore("snapshots").clear();
    transaction.objectStore("outbox").clear();
    await transactionDone(transaction);
  }

  async listOutbox(): Promise<OutboxEntry[]> {
    const database = await this.open();
    const transaction = database.transaction("outbox", "readonly");
    const entries = await requestResult(transaction.objectStore("outbox").getAll());
    await transactionDone(transaction);
    return entries.map((entry) => structuredClone(entry));
  }

  async acknowledgeOutbox(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const database = await this.open();
    const transaction = database.transaction("outbox", "readwrite");
    const store = transaction.objectStore("outbox");
    for (const id of ids) store.delete(id);
    await transactionDone(transaction);
  }
}

export class MemoryBabyCareRepository implements BabyCareRepository {
  snapshot: BabyCareSnapshot | null = null;
  readonly outbox: OutboxEntry[] = [];
  failSave = false;

  async load(): Promise<BabyCareSnapshot | null> {
    return this.snapshot ? structuredClone(this.snapshot) : null;
  }

  async save(snapshot: BabyCareSnapshot, entries: OutboxEntry[] = []): Promise<void> {
    if (this.failSave) throw new Error("存储失败");
    this.snapshot = structuredClone(snapshot);
    for (const entry of entries) {
      const index = this.outbox.findIndex((current) => current.id === entry.id);
      if (index >= 0) this.outbox[index] = structuredClone(entry);
      else this.outbox.push(structuredClone(entry));
    }
  }

  async clear(): Promise<void> {
    this.snapshot = null;
    this.outbox.length = 0;
  }

  async listOutbox(): Promise<OutboxEntry[]> {
    return structuredClone(this.outbox);
  }

  async acknowledgeOutbox(ids: string[]): Promise<void> {
    for (const id of ids) {
      const index = this.outbox.findIndex((entry) => entry.id === id);
      if (index >= 0) this.outbox.splice(index, 1);
    }
  }
}

export function migrateBabyCareSnapshot(value: unknown): BabyCareSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<BabyCareSnapshot>;
  if (candidate.schemaVersion !== 1 || !Array.isArray(candidate.babies) || !Array.isArray(candidate.events)) return null;
  const notes = Array.isArray(candidate.notes) ? candidate.notes : [];
  const reminders = Array.isArray(candidate.reminders) ? candidate.reminders : [];
  const settings = candidate.settings ?? { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 0 };
  if (!Number.isFinite(candidate.revision) || !Number.isFinite(candidate.generation)) return null;
  if (!isValidSettings(settings)) return null;
  if (!candidate.babies.every(isValidBaby) || !candidate.events.every(isValidEvent)) return null;
  if (!notes.every(isValidNote) || !reminders.every(isValidReminder)) return null;
  return {
    schemaVersion: 1,
    revision: Number(candidate.revision),
    generation: Number(candidate.generation),
    babies: structuredClone(candidate.babies),
    // Snapshots saved before structured fields existed simply lack them.
    events: structuredClone(candidate.events).map((event) => ({
      ...event,
      endedAt: event.endedAt ?? null,
      feedingMethod: event.feedingMethod ?? null,
      side: event.side ?? null,
      amountMl: event.amountMl ?? null,
      diaperKind: event.diaperKind ?? null,
      waistCm: event.waistCm ?? null,
      systolic: event.systolic ?? null,
      diastolic: event.diastolic ?? null,
      pulse: event.pulse ?? null,
    })),
    notes: structuredClone(notes),
    reminders: structuredClone(reminders),
    settings: structuredClone(settings),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isValidBaby(value: unknown): boolean {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.displayName !== "string" ||
      typeof value.birthDate !== "string" || (value.birthTime !== null && typeof value.birthTime !== "string") ||
      typeof value.timeZone !== "string" || (value.archivedAt !== null && !Number.isFinite(value.archivedAt)) ||
      !Number.isFinite(value.createdAt) || !Number.isFinite(value.updatedAt)) return false;
  try { assertBabyProfile({ displayName: value.displayName, birthDate: value.birthDate, birthTime: value.birthTime, timeZone: value.timeZone }); return true; } catch { return false; }
}

function isValidEvent(value: unknown): boolean {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.babyId !== "string" ||
      !Number.isFinite(value.startsAt) || typeof value.localDate !== "string" || typeof value.localTime !== "string" ||
      typeof value.timeZone !== "string" || (value.durationMinutes !== null && !Number.isFinite(value.durationMinutes)) ||
      (value.note !== null && typeof value.note !== "string") || typeof value.completed !== "boolean" ||
      (value.recurrence !== null && !isRecord(value.recurrence)) || (value.occurrenceId !== null && typeof value.occurrenceId !== "string") ||
      !Number.isFinite(value.createdAt) || !Number.isFinite(value.updatedAt) ||
      (value.deletedAt !== null && !Number.isFinite(value.deletedAt))) return false;
  try {
    assertTimeZone(value.timeZone);
    // Events from a newer client with an unknown category are kept as-is so
    // syncing from this client cannot delete them; the UI ignores them.
    if (typeof value.category === "string" && value.category &&
        !["feeding", "pumping", "sleep", "diaper", "medicine", "vitaminD", "probiotic", "waist", "bloodPressure", "note"].includes(value.category)) {
      const endedAt = value.endedAt ?? null;
      return endedAt === null || (Number.isFinite(endedAt) &&
        (endedAt as number) > (value.startsAt as number) &&
        (endedAt as number) - (value.startsAt as number) <= 24 * 60 * 60_000);
    }
    assertCareEvent({ babyId: value.babyId, category: value.category as never, startsAt: value.startsAt as number, localDate: value.localDate, localTime: value.localTime, timeZone: value.timeZone, durationMinutes: value.durationMinutes as number | null, endedAt: (value.endedAt ?? null) as number | null, feedingMethod: (value.feedingMethod ?? null) as never, side: (value.side ?? null) as never, amountMl: (value.amountMl ?? null) as number | null, diaperKind: (value.diaperKind ?? null) as never, waistCm: (value.waistCm ?? null) as number | null, systolic: (value.systolic ?? null) as number | null, diastolic: (value.diastolic ?? null) as number | null, pulse: (value.pulse ?? null) as number | null, note: value.note, completed: value.completed, recurrence: value.recurrence as never });
    assertRecurrence(value.recurrence as never);
    return true;
  } catch { return false; }
}

function isValidNote(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" && typeof value.babyId === "string" && typeof value.body === "string" &&
    value.body.trim().length > 0 && Number.isFinite(value.createdAt) && Number.isFinite(value.updatedAt) &&
    (value.deletedAt === null || Number.isFinite(value.deletedAt));
}

function isValidReminder(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" && typeof value.eventId === "string" && Number.isFinite(value.triggerAt) &&
    typeof value.enabled === "boolean" && (value.deliveredAt === null || Number.isFinite(value.deliveredAt)) &&
    Number.isFinite(value.createdAt) && Number.isFinite(value.updatedAt);
}

function isValidSettings(value: unknown): boolean {
  if (!isRecord(value) || typeof value.timeZone !== "string" || (value.weekStartsOn !== 0 && value.weekStartsOn !== 1) ||
      typeof value.remindersEnabled !== "boolean" || !Number.isFinite(value.updatedAt)) return false;
  try { assertTimeZone(value.timeZone); return true; } catch { return false; }
}
