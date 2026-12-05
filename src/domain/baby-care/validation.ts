import type { CareEventCategory, NewBabyProfile, NewCareEvent, RecurrenceRule } from "./types";
import { CARE_EVENT_CATEGORIES } from "./types";

export function assertBabyProfile(input: NewBabyProfile): void {
  if (!input.displayName.trim()) throw new Error("宝宝姓名不能为空");
  assertLocalDateValue(input.birthDate, "出生日期格式无效");
  if (input.birthTime !== null) assertLocalTimeValue(input.birthTime, "出生时间格式无效");
  assertTimeZone(input.timeZone);
}

export function assertTimeZone(timeZone: string): void {
  try { new Intl.DateTimeFormat("en-US", { timeZone }).format(); } catch { throw new Error("时区无效"); }
}

export function assertRecurrence(rule: RecurrenceRule | null | undefined): void {
  if (!rule) return;
  if (rule.frequency !== "daily" && rule.frequency !== "weekly") throw new Error("重复频率无效");
  if (!Number.isInteger(rule.interval) || rule.interval < 1) throw new Error("重复间隔必须为正整数");
  if (rule.count !== undefined && (!Number.isInteger(rule.count) || rule.count < 1)) throw new Error("重复次数必须为正整数");
  if (rule.untilLocalDate !== undefined) assertLocalDateValue(rule.untilLocalDate, "重复结束日期无效");
  if (rule.frequency === "daily" && rule.byWeekdays !== undefined) throw new Error("每日重复不支持按星期筛选");
  if (rule.byWeekdays !== undefined && rule.byWeekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw new Error("重复星期无效");
  }
  if (rule.byWeekdays !== undefined && new Set(rule.byWeekdays).size !== rule.byWeekdays.length) throw new Error("重复星期不能重复");
  if (rule.exceptions?.some((date) => { try { assertLocalDateValue(date, "重复例外日期无效"); return false; } catch { return true; } })) throw new Error("重复例外日期无效");
}

export function assertCareEvent(input: NewCareEvent): void {
  if (!input.babyId.trim()) throw new Error("宝宝 ID 不能为空");
  if (!(CARE_EVENT_CATEGORIES as readonly string[]).includes(input.category)) throw new Error("事件类型无效");
  if (input.startsAt !== undefined && !Number.isFinite(input.startsAt)) throw new Error("事件时间无效");
  if (input.durationMinutes !== undefined && input.durationMinutes !== null && (!Number.isFinite(input.durationMinutes) || input.durationMinutes < 0)) {
    throw new Error("持续时间无效");
  }
  if (input.localDate !== undefined) assertLocalDateValue(input.localDate, "事件日期格式无效");
  if (input.localTime !== undefined) assertLocalTimeValue(input.localTime, "事件时间格式无效");
  if (input.timeZone !== undefined) assertTimeZone(input.timeZone);
  assertRecurrence(input.recurrence);
}

function assertLocalDateValue(value: string, message: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(message);
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new Error(message);
}

function assertLocalTimeValue(value: string, message: string): void {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error(message);
}

export function assertCategory(category: string): asserts category is CareEventCategory {
  if (!(CARE_EVENT_CATEGORIES as readonly string[]).includes(category)) throw new Error("事件类型无效");
}
