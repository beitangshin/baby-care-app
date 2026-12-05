import { useMemo, useState, type CSSProperties, type FormEvent } from "react";
import { addCalendarDays, assertLocalDate, dayOfWeek, epochToLocal } from "../../domain/baby-care/time";
import type { BabyCareService } from "../../domain/baby-care/service";
import type { BabyCareSnapshotView, CareEvent, CareEventCategory } from "../../domain/baby-care/types";
import { useBabyCare } from "../../app/useBabyCare";
import { requestAlarmPermission } from "../../app/babyCareAlarms";

export type CopyCareScheduleInput = {
  babyId: string;
  sourceDate: string;
  targetDates: string[];
};

type CopyScheduleService = BabyCareService & {
  copySchedule(input: CopyCareScheduleInput): Promise<CareEvent[]>;
};

type Feedback = { kind: "status" | "error"; message: string };
type CalendarDay = { date: string; inMonth: boolean };
type SnapshotCareEvent = BabyCareSnapshotView["events"][number];

const CATEGORY_LABELS: Record<CareEventCategory, string> = {
  feeding: "喂养", sleep: "睡眠", diaper: "换尿布", medicine: "用药", note: "记录",
};
const categories = Object.keys(CATEGORY_LABELS) as CareEventCategory[];
const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const MAX_EVENT_TAGS = 2;

const glassStyle: CSSProperties = {
  border: "1px solid rgba(255, 255, 255, 0.7)",
  background: "linear-gradient(135deg, rgba(255, 255, 255, 0.82), rgba(235, 247, 239, 0.74))",
  boxShadow: "0 18px 42px rgba(30, 65, 50, 0.12)",
  backdropFilter: "blur(14px)",
};

function today(zone: string): string {
  return epochToLocal(Date.now(), zone).date;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

function monthKey(date: string): string {
  return date.slice(0, 7);
}

function monthTitle(value: string): string {
  const parsed = new Date(`${value}-01T12:00:00Z`);
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", timeZone: "UTC" }).format(parsed);
}

function shiftMonth(value: string, amount: number): string {
  const [yearValue, monthValue] = value.split("-").map(Number);
  const year = yearValue ?? 0;
  const month = monthValue ?? 1;
  const date = new Date(Date.UTC(year, month - 1 + amount, 1, 12));
  return date.toISOString().slice(0, 7);
}

/** Build complete Monday-to-Sunday weeks, including adjacent-month placeholders. */
export function buildCalendarDays(value: string): CalendarDay[] {
  try { assertLocalDate(`${value}-01`); } catch { return []; }
  const firstDate = `${value}-01`;
  const [yearValue, monthValue] = value.split("-").map(Number);
  const year = yearValue ?? 0;
  const month = monthValue ?? 1;
  const lastDate = new Date(Date.UTC(year, month, 0, 12)).toISOString().slice(0, 10);
  const firstOffset = (dayOfWeek(firstDate) + 6) % 7;
  const lastOffset = 6 - ((dayOfWeek(lastDate) + 6) % 7);
  const start = addCalendarDays(firstDate, -firstOffset);
  const end = addCalendarDays(lastDate, lastOffset);
  const days: CalendarDay[] = [];
  for (let date = start; date <= end; date = addCalendarDays(date, 1)) {
    days.push({ date, inMonth: monthKey(date) === value });
  }
  return days;
}

function datesBetween(start: string, end: string): string[] {
  const dates: string[] = [];
  for (let date = start; date <= end; date = addCalendarDays(date, 1)) dates.push(date);
  return dates;
}

function announceDate(date: string, eventCount: number, isToday: boolean, isSelected: boolean): string {
  const state = [isToday ? "今天" : "", isSelected ? "已选中" : ""].filter(Boolean).join("，");
  const suffix = state ? `，${state}` : "";
  return `${date}${suffix}，${eventCount}项护理安排`;
}

export function BabyCareScreen({ service }: { service: BabyCareService }) {
  const snapshot = useBabyCare(service);
  const baby = snapshot.babies.find((item) => item.archivedAt === null);
  const currentToday = today(snapshot.settings.timeZone);
  const [selectedDate, setSelectedDate] = useState(currentToday);
  const [calendarMonth, setCalendarMonth] = useState(() => monthKey(currentToday));
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [showBabyForm, setShowBabyForm] = useState(!baby);
  const [showCopyForm, setShowCopyForm] = useState(false);
  const [name, setName] = useState("");
  const [birthDate, setBirthDate] = useState(currentToday);
  const [category, setCategory] = useState<CareEventCategory>("feeding");
  const [eventTime, setEventTime] = useState("08:00");
  const [note, setNote] = useState("");
  const [reminder, setReminder] = useState(false);
  const [copySourceDate, setCopySourceDate] = useState(selectedDate);
  const [copyStartDate, setCopyStartDate] = useState(selectedDate);
  const [copyEndDate, setCopyEndDate] = useState(selectedDate);
  const [isCopying, setIsCopying] = useState(false);

  const babyEvents = useMemo(() => snapshot.events
    .filter((event) => event.babyId === baby?.id && event.deletedAt === null), [snapshot.events, baby?.id]);
  const eventsByDate = useMemo(() => {
    const grouped = new Map<string, SnapshotCareEvent[]>();
    for (const event of babyEvents) grouped.set(event.localDate, [...(grouped.get(event.localDate) ?? []), event]);
    for (const value of grouped.values()) value.sort((left, right) => left.localTime.localeCompare(right.localTime));
    return grouped;
  }, [babyEvents]);
  const events = useMemo(() => [...(eventsByDate.get(selectedDate) ?? [])]
    .sort((left, right) => left.localTime.localeCompare(right.localTime)), [eventsByDate, selectedDate]);
  const calendarDays = useMemo(() => buildCalendarDays(calendarMonth), [calendarMonth]);
  const monthEvents = useMemo(() => babyEvents.filter((event) => monthKey(event.localDate) === calendarMonth), [babyEvents, calendarMonth]);
  const monthStats = useMemo(() => ({
    total: monthEvents.length,
    completed: monthEvents.filter((event) => event.completed).length,
    activeDays: new Set(monthEvents.map((event) => event.localDate)).size,
  }), [monthEvents]);

  const chooseDate = (date: string) => {
    try { assertLocalDate(date); } catch {
      setFeedback({ kind: "error", message: "请选择有效日期。" });
      return;
    }
    setSelectedDate(date);
    setCalendarMonth(monthKey(date));
  };
  const goToToday = () => chooseDate(today(snapshot.settings.timeZone));
  const changeMonth = (amount: number) => {
    const nextMonth = shiftMonth(calendarMonth, amount);
    setCalendarMonth(nextMonth);
    const nextDate = `${nextMonth}-01`;
    setSelectedDate(nextDate);
  };

  const submitBaby = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await service.addBaby({ displayName: name, birthDate, birthTime: null, timeZone: snapshot.settings.timeZone });
      setName(""); setShowBabyForm(false); setFeedback({ kind: "status", message: "宝宝资料已保存。" });
    } catch (error) { setFeedback({ kind: "error", message: errorText(error) }); }
  };

  const submitEvent = async (event: FormEvent) => {
    event.preventDefault();
    if (!baby) { setFeedback({ kind: "error", message: "请先添加宝宝资料。" }); return; }
    try {
      const created = await service.addEvent({ babyId: baby.id, category, localDate: selectedDate, localTime: eventTime, note: note || null });
      if (reminder) {
        const allowed = await requestAlarmPermission();
        if (!allowed) throw new Error("请允许通知权限后再设置提醒");
        await service.addReminder({ eventId: created.id, triggerAt: created.startsAt });
      }
      setNote(""); setReminder(false); setFeedback({ kind: "status", message: reminder ? "护理事项和提醒已保存。" : "护理事项已保存。" });
    } catch (error) { setFeedback({ kind: "error", message: errorText(error) }); }
  };

  const submitCopy = async (event: FormEvent) => {
    event.preventDefault();
    if (!baby) { setFeedback({ kind: "error", message: "请先添加宝宝资料。" }); return; }
    try {
      assertLocalDate(copySourceDate);
      assertLocalDate(copyStartDate);
      assertLocalDate(copyEndDate);
    } catch {
      setFeedback({ kind: "error", message: "来源和目标日期不能为空且必须有效。" });
      return;
    }
    if (copyStartDate > copyEndDate) {
      setFeedback({ kind: "error", message: "目标起始日期不能晚于目标结束日期。" });
      return;
    }
    const sourceEvents = eventsByDate.get(copySourceDate) ?? [];
    if (sourceEvents.length === 0) {
      setFeedback({ kind: "status", message: "来源日期没有可复制的护理事项。" });
      return;
    }
    const targetDates = datesBetween(copyStartDate, copyEndDate);
    if (targetDates.length === 0) {
      setFeedback({ kind: "status", message: "没有有效的目标日期，未进行复制。" });
      return;
    }
    setIsCopying(true);
    try {
      const copySchedule = (service as CopyScheduleService).copySchedule;
      if (typeof copySchedule !== "function") throw new Error("当前护理服务暂不支持批量复制");
      const copied = await copySchedule.call(service, { babyId: baby.id, sourceDate: copySourceDate, targetDates });
      setFeedback({ kind: "status", message: copied.length > 0 ? `已复制 ${copied.length} 项护理安排。` : "没有新增安排（可能目标日期含来源日或已有安排）。" });
    } catch (error) {
      setFeedback({ kind: "error", message: errorText(error) });
    } finally {
      setIsCopying(false);
    }
  };

  const toggleCompleted = async (id: string, completed: boolean) => {
    try { await service.updateEvent(id, { completed: !completed }); setFeedback({ kind: "status", message: !completed ? "已标记完成。" : "已恢复未完成。" }); }
    catch (error) { setFeedback({ kind: "error", message: errorText(error) }); }
  };

  const deleteEvent = async (id: string) => {
    try { await service.deleteEvent(id); setFeedback({ kind: "status", message: "护理事项已删除。" }); }
    catch (error) { setFeedback({ kind: "error", message: errorText(error) }); }
  };

  return (
    <main className="app-shell baby-care-shell" style={{ ...glassStyle, background: "linear-gradient(135deg, rgba(17, 56, 48, 0.97), rgba(38, 103, 79, 0.94) 44%, rgba(229, 244, 232, 0.97) 44%, rgba(255, 255, 255, 0.94))", color: "#f7fff8", overflow: "hidden" }}>
      <header className="app-header" style={{ color: "#f7fff8" }}>
        <div><p className="eyebrow" style={{ color: "#bce7c9" }}>家庭护理 · 离线优先</p><h1 style={{ color: "#ffffff" }}>宝宝日历</h1><p className="header-copy" style={{ color: "rgba(255,255,255,0.78)" }}>记录喂养、睡眠和每一个安心时刻。</p></div>
        <span className="connection-pill"><span className="connection-dot" aria-hidden="true" />本地保存</span>
      </header>
      {feedback && <p className={`feedback ${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"} aria-live="polite">{feedback.message}</p>}
      {!baby || showBabyForm ? (
        <section className="baby-card" aria-labelledby="baby-profile-title" style={glassStyle}>
          <div className="section-heading"><div><p className="eyebrow">第一步</p><h2 id="baby-profile-title">添加宝宝资料</h2></div></div>
          <form className="baby-form" onSubmit={submitBaby}>
            <label className="form-field"><span>宝宝昵称</span><input required value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：小豆包" /></label>
            <label className="form-field"><span>出生日期</span><input required type="date" value={birthDate} onChange={(event) => setBirthDate(event.target.value)} /></label>
            <button className="button button-primary" type="submit">保存资料</button>
          </form>
        </section>
      ) : (
        <section className="baby-card baby-summary" style={glassStyle}><div><p className="eyebrow">当前宝宝</p><h2>{baby.displayName}</h2><p className="header-copy">出生于 {baby.birthDate}</p></div><button className="button button-secondary" type="button" onClick={() => setShowBabyForm(true)}>编辑资料</button></section>
      )}
      {baby && <>
        <section className="baby-card calendar-panel" aria-labelledby="calendar-title" style={glassStyle}>
          <div className="section-heading calendar-heading">
            <div><p className="eyebrow">月历排期</p><h2 id="calendar-title" aria-live="polite">{monthTitle(calendarMonth)}</h2></div>
            <div className="calendar-actions" aria-label="月份操作">
              <button className="button button-secondary" type="button" aria-label="上一个月" onClick={() => changeMonth(-1)}>‹</button>
              <button className="button button-secondary" type="button" onClick={goToToday}>回到今天</button>
              <button className="button button-secondary" type="button" aria-label="下一个月" onClick={() => changeMonth(1)}>›</button>
            </div>
          </div>
          <div className="calendar-stats" aria-label="月份统计">
            <span><strong>{monthStats.total}</strong> 项安排</span>
            <span><strong>{monthStats.activeDays}</strong> 个有记录日</span>
            <span><strong>{monthStats.completed}</strong> 项已完成</span>
          </div>
          <div className="calendar-grid" role="grid" aria-label={`${monthTitle(calendarMonth)}月历`}>
            <div className="calendar-weekdays" role="row">
              {WEEKDAY_LABELS.map((label) => <div className="calendar-weekday" role="columnheader" key={label}>{label}</div>)}
            </div>
            <div className="calendar-days">
              {Array.from({ length: Math.ceil(calendarDays.length / 7) }, (_, weekIndex) => (
                <div className="calendar-week" role="row" key={`week-${weekIndex}`}>
                  {calendarDays.slice(weekIndex * 7, weekIndex * 7 + 7).map(({ date, inMonth }) => {
                    const dayEvents = eventsByDate.get(date) ?? [];
                    const isToday = date === currentToday;
                    const isSelected = date === selectedDate;
                    return <div role="gridcell" aria-selected={isSelected} key={date}>
                      <button
                        className={`calendar-day ${inMonth ? "" : "is-outside"} ${isToday ? "is-today" : ""} ${isSelected ? "is-selected" : ""}`}
                        type="button"
                        aria-selected={isSelected}
                        data-date={date}
                        aria-current={isToday ? "date" : undefined}
                        aria-pressed={isSelected}
                        aria-label={announceDate(date, dayEvents.length, isToday, isSelected)}
                        onClick={() => chooseDate(date)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            chooseDate(date);
                          }
                        }}
                      >
                        <span className="calendar-day-number">{Number(date.slice(-2))}</span>
                        {isToday && <span className="calendar-day-state">今天</span>}
                        {isSelected && !isToday && <span className="calendar-day-state">已选</span>}
                        <span className="calendar-day-events" aria-hidden="true">
                          {dayEvents.slice(0, MAX_EVENT_TAGS).map((item) => <span className="calendar-event-tag" key={item.id}>{item.localTime} {CATEGORY_LABELS[item.category]}</span>)}
                          {dayEvents.length > MAX_EVENT_TAGS && <span className="calendar-event-more">+{dayEvents.length - MAX_EVENT_TAGS} 项</span>}
                        </span>
                        <span className="calendar-event-count">{dayEvents.length > 0 ? `${dayEvents.length}项` : ""}</span>
                      </button>
                    </div>;
                  })}
                </div>
              ))}
            </div>
          </div>
        </section>
        <section className="baby-card calendar-toolbar" aria-label="选择日期" style={glassStyle}>
          <label className="form-field"><span>查看日期</span><input type="date" value={selectedDate} onChange={(event) => chooseDate(event.target.value)} /></label>
          <button className="button button-secondary" type="button" onClick={goToToday}>回到今天</button>
        </section>
        <section className="baby-card" aria-labelledby="new-care-title" style={glassStyle}>
          <div className="section-heading"><div><p className="eyebrow">快速记录</p><h2 id="new-care-title">添加护理事项</h2></div></div>
          <form className="baby-form" onSubmit={submitEvent}>
            <div className="form-grid"><label className="form-field"><span>类型</span><select value={category} onChange={(event) => setCategory(event.target.value as CareEventCategory)}>{categories.map((item) => <option key={item} value={item}>{CATEGORY_LABELS[item]}</option>)}</select></label><label className="form-field"><span>时间</span><input required type="time" value={eventTime} onChange={(event) => setEventTime(event.target.value)} /></label></div>
            <label className="form-field"><span>备注（可选）</span><textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：奶量 120 ml" rows={2} /></label>
            <label className="voice-consent"><input type="checkbox" checked={reminder} onChange={(event) => setReminder(event.target.checked)} /><span>在事项时间提醒我（需要通知权限）</span></label>
            <button className="button button-primary" type="submit">保存护理事项</button>
          </form>
        </section>
        <section className="baby-card" aria-labelledby="copy-care-title" style={glassStyle}>
          <div className="section-heading"><div><p className="eyebrow">批量排期</p><h2 id="copy-care-title">复制护理安排</h2></div><button className="button button-secondary" type="button" aria-expanded={showCopyForm} aria-controls="copy-care-form" onClick={() => setShowCopyForm((value) => !value)}>{showCopyForm ? "收起" : "展开表单"}</button></div>
          {showCopyForm && <form className="baby-form" id="copy-care-form" onSubmit={submitCopy}>
            <p className="muted-copy">将来源日期的未删除护理事项复制到目标日期范围；来源日期会跳过，已有安排会保留且不会被覆盖。</p>
            <div className="form-grid">
              <label className="form-field"><span>来源日期</span><input required type="date" value={copySourceDate} onChange={(event) => setCopySourceDate(event.target.value)} /></label>
              <label className="form-field"><span>目标起始日期</span><input required type="date" value={copyStartDate} onChange={(event) => setCopyStartDate(event.target.value)} /></label>
              <label className="form-field"><span>目标结束日期</span><input required type="date" value={copyEndDate} onChange={(event) => setCopyEndDate(event.target.value)} /></label>
            </div>
            <button className="button button-primary" type="submit" disabled={isCopying}>{isCopying ? "正在复制…" : "提交批量复制"}</button>
          </form>}
        </section>
        <section className="baby-card" aria-labelledby="day-events-title" style={glassStyle}><div className="section-heading"><div><p className="eyebrow">{selectedDate}</p><h2 id="day-events-title">当天安排</h2></div><span className="event-count">{events.length} 项</span></div>
          {events.length === 0 ? <p className="empty-state">这一天还没有记录，添加第一项护理事项吧。</p> : <ul className="care-event-list">{events.map((item) => <li className={`care-event ${item.completed ? "is-complete" : ""}`} key={item.id}><div className="care-event-time">{item.localTime}</div><div className="care-event-main"><strong>{CATEGORY_LABELS[item.category]}</strong>{item.note && <span>{item.note}</span>}</div><button className="button button-small" type="button" onClick={() => void toggleCompleted(item.id, item.completed)}>{item.completed ? "恢复" : "完成"}</button><button className="button button-small button-danger" type="button" onClick={() => void deleteEvent(item.id)}>删除</button></li>)}</ul>}
        </section>
      </>}
    </main>
  );
}
