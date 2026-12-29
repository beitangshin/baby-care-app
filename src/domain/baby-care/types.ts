export const BABY_CARE_SCHEMA_VERSION = 1 as const;

export const CARE_EVENT_CATEGORIES = ["feeding", "pumping", "sleep", "diaper", "medicine", "vitaminD", "probiotic", "waist", "bloodPressure", "note"] as const;
export type CareEventCategory = (typeof CARE_EVENT_CATEGORIES)[number];

export const FEEDING_METHODS = ["breast", "bottle", "solid"] as const;
export type FeedingMethod = (typeof FEEDING_METHODS)[number];

export const FEED_SIDES = ["left", "right", "both"] as const;
export type FeedSide = (typeof FEED_SIDES)[number];

export const DIAPER_KINDS = ["wet", "dirty", "both"] as const;
export type DiaperKind = (typeof DIAPER_KINDS)[number];

export type RecurrenceFrequency = "daily" | "weekly";

export interface RecurrenceRule {
  frequency: RecurrenceFrequency;
  interval: number;
  count?: number;
  untilLocalDate?: string;
  byWeekdays?: number[];
  exceptions?: string[];
}

export interface BabyProfile {
  id: string;
  displayName: string;
  birthDate: string;
  birthTime: string | null;
  timeZone: string;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface CareEvent {
  id: string;
  babyId: string;
  category: CareEventCategory;
  startsAt: number;
  localDate: string;
  localTime: string;
  timeZone: string;
  durationMinutes: number | null;
  /** Wake-up / end time for sleep (and feeding); durationMinutes is derived from it when set. Legacy pumping records may still carry one; it is ignored in display/stats. */
  endedAt: number | null;
  /** Structured feeding details; null when not recorded or not applicable. */
  feedingMethod: FeedingMethod | null;
  side: FeedSide | null;
  amountMl: number | null;
  diaperKind: DiaperKind | null;
  /** Mother's postpartum tracking; null when not recorded or not applicable. */
  waistCm: number | null;
  systolic: number | null;
  diastolic: number | null;
  pulse: number | null;
  note: string | null;
  completed: boolean;
  recurrence: RecurrenceRule | null;
  occurrenceId: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface CareNote {
  id: string;
  babyId: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface Reminder {
  id: string;
  eventId: string;
  triggerAt: number;
  enabled: boolean;
  deliveredAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BabyCareSettings {
  timeZone: string;
  weekStartsOn: 0 | 1;
  remindersEnabled: boolean;
  updatedAt: number;
}

export interface BabyCareSnapshot {
  schemaVersion: typeof BABY_CARE_SCHEMA_VERSION;
  revision: number;
  generation: number;
  babies: BabyProfile[];
  events: CareEvent[];
  notes: CareNote[];
  reminders: Reminder[];
  settings: BabyCareSettings;
}

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/**
 * Read-only view handed out by BabyCareService.getSnapshot(): frozen at runtime
 * and immutable at the type level so callers cannot mutate service state.
 */
export type BabyCareSnapshotView = DeepReadonly<BabyCareSnapshot>;

export type NewBabyProfile = Pick<BabyProfile, "displayName" | "birthDate" | "birthTime" | "timeZone">;
export type BabyProfileUpdate = Partial<NewBabyProfile>;

export interface NewCareEvent {
  babyId: string;
  category: CareEventCategory;
  startsAt?: number;
  localDate?: string;
  localTime?: string;
  timeZone?: string;
  durationMinutes?: number | null;
  endedAt?: number | null;
  feedingMethod?: FeedingMethod | null;
  side?: FeedSide | null;
  amountMl?: number | null;
  diaperKind?: DiaperKind | null;
  waistCm?: number | null;
  systolic?: number | null;
  diastolic?: number | null;
  pulse?: number | null;
  note?: string | null;
  completed?: boolean;
  recurrence?: RecurrenceRule | null;
}

export interface CopyCareScheduleInput {
  babyId: string;
  sourceDate: string;
  targetDates: string[];
}

export type CareEventUpdate = Partial<Omit<NewCareEvent, "babyId">> & { babyId?: string };

export interface NewCareNote { babyId: string; body: string; }
export interface CareNoteUpdate { body?: string; }
export interface NewReminder { eventId: string; triggerAt: number; enabled?: boolean; }

export type OutboxEntity = "baby" | "event" | "note" | "reminder" | "settings";
export type OutboxOperation = "upsert" | "delete";
export interface OutboxEntry {
  id: string;
  entity: OutboxEntity;
  entityId: string;
  operation: OutboxOperation;
  payload: unknown;
  revision: number;
  createdAt: number;
  attempts: number;
  acknowledgedAt: number | null;
}

export interface BabyCareReport {
  babyId: string;
  from: number;
  to: number;
  totals: Record<CareEventCategory, number>;
  events: CareEvent[];
}

export interface AlarmRequest {
  reminderId: string;
  eventId: string;
  triggerAt: number;
  title: string;
  body: string;
}
export interface AlarmHooks {
  schedule(request: AlarmRequest): Promise<void> | void;
  cancel(reminderId: string): Promise<void> | void;
}

export interface BabyCareRepository {
  load(): Promise<BabyCareSnapshot | null>;
  save(snapshot: BabyCareSnapshot, outbox?: OutboxEntry[]): Promise<void>;
  clear(): Promise<void>;
  listOutbox?(): Promise<OutboxEntry[]>;
  acknowledgeOutbox?(ids: string[]): Promise<void>;
}

export interface BabyCareServiceOptions {
  idFactory?: () => string;
  clock?: () => number;
  alarmHooks?: AlarmHooks;
}
