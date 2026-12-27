import type { CareEventCategory, NewBabyProfile, NewCareEvent, RecurrenceRule } from "./types";
import { CARE_EVENT_CATEGORIES, DIAPER_KINDS, FEED_SIDES, FEEDING_METHODS } from "./types";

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
  if (input.durationMinutes !== undefined && input.durationMinutes !== null && (!Number.isFinite(input.durationMinutes) || input.durationMinutes < 0 || input.durationMinutes > 24 * 60)) {
    throw new Error("持续时间无效");
  }
  if (input.endedAt !== undefined && input.endedAt !== null) {
    if (!Number.isFinite(input.endedAt)) throw new Error("结束时间无效");
    if (input.category !== "sleep" && input.category !== "feeding" && input.category !== "pumping") throw new Error("结束时间只能用于睡眠、吸奶或喂养记录");
    if (input.startsAt !== undefined && (input.endedAt <= input.startsAt || input.endedAt - input.startsAt > 24 * 60 * 60_000)) {
      throw new Error("结束时间必须晚于开始时间，且在 24 小时内");
    }
  }
  if (input.feedingMethod !== undefined && input.feedingMethod !== null) {
    if (!(FEEDING_METHODS as readonly string[]).includes(input.feedingMethod)) throw new Error("喂养方式无效");
    if (input.category !== "feeding") throw new Error("喂养方式只能用于喂养记录");
  }
  if (input.side !== undefined && input.side !== null) {
    if (!(FEED_SIDES as readonly string[]).includes(input.side)) throw new Error("左右侧无效");
    if (input.category !== "feeding" && input.category !== "pumping") throw new Error("左右侧只能用于喂养或吸奶记录");
  }
  if (input.amountMl !== undefined && input.amountMl !== null) {
    if (!Number.isFinite(input.amountMl) || input.amountMl <= 0 || input.amountMl > 2000) throw new Error("奶量无效");
    if (input.category !== "feeding" && input.category !== "pumping") throw new Error("奶量只能用于喂养或吸奶记录");
  }
  if (input.diaperKind !== undefined && input.diaperKind !== null) {
    if (!(DIAPER_KINDS as readonly string[]).includes(input.diaperKind)) throw new Error("尿布类型无效");
    if (input.category !== "diaper") throw new Error("尿布类型只能用于换尿布记录");
  }
  if (input.waistCm !== undefined && input.waistCm !== null) {
    if (!Number.isFinite(input.waistCm) || input.waistCm < 40 || input.waistCm > 200) throw new Error("腰围需在 40–200 cm 之间");
    if (input.category !== "waist") throw new Error("腰围只能用于测腰围记录");
  }
  if (input.category === "waist" && (input.waistCm === undefined || input.waistCm === null)) throw new Error("请填写腰围（cm）");
  const bpFields: Array<[string, number | null | undefined, number, number]> = [
    ["收缩压", input.systolic, 60, 260],
    ["舒张压", input.diastolic, 30, 160],
    ["脉搏", input.pulse, 30, 220],
  ];
  for (const [label, value, min, max] of bpFields) {
    if (value !== undefined && value !== null) {
      if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label}需在 ${min}–${max} 之间`);
      if (input.category !== "bloodPressure") throw new Error("血压只能用于记血压记录");
    }
  }
  if (input.category === "bloodPressure") {
    if (input.systolic == null || input.diastolic == null) throw new Error("请填写收缩压和舒张压");
    if (input.diastolic >= input.systolic) throw new Error("舒张压必须小于收缩压");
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
