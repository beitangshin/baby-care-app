import { useMemo, useState, type FormEvent } from "react";
import { epochToLocal } from "../../domain/baby-care/time";
import type { BabyCareService } from "../../domain/baby-care/service";
import type { CareEventCategory } from "../../domain/baby-care/types";
import { useBabyCare } from "../../app/useBabyCare";
import { requestAlarmPermission } from "../../app/babyCareAlarms";

const CATEGORY_LABELS: Record<CareEventCategory, string> = {
  feeding: "喂养", sleep: "睡眠", diaper: "换尿布", medicine: "用药", note: "记录",
};
const categories = Object.keys(CATEGORY_LABELS) as CareEventCategory[];

function today(zone: string): string {
  return epochToLocal(Date.now(), zone).date;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

export function BabyCareScreen({ service }: { service: BabyCareService }) {
  const snapshot = useBabyCare(service);
  const baby = snapshot.babies.find((item) => item.archivedAt === null);
  const [selectedDate, setSelectedDate] = useState(() => today(snapshot.settings.timeZone));
  const [feedback, setFeedback] = useState<{ kind: "status" | "error"; message: string } | null>(null);
  const [showBabyForm, setShowBabyForm] = useState(!baby);
  const [name, setName] = useState("");
  const [birthDate, setBirthDate] = useState(() => today(snapshot.settings.timeZone));
  const [category, setCategory] = useState<CareEventCategory>("feeding");
  const [eventTime, setEventTime] = useState("08:00");
  const [note, setNote] = useState("");
  const [reminder, setReminder] = useState(false);

  const events = useMemo(() => snapshot.events
    .filter((event) => event.babyId === baby?.id && event.localDate === selectedDate && event.deletedAt === null)
    .sort((left, right) => left.localTime.localeCompare(right.localTime)), [snapshot.events, baby?.id, selectedDate]);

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

  const toggleCompleted = async (id: string, completed: boolean) => {
    try { await service.updateEvent(id, { completed: !completed }); setFeedback({ kind: "status", message: !completed ? "已标记完成。" : "已恢复未完成。" }); }
    catch (error) { setFeedback({ kind: "error", message: errorText(error) }); }
  };

  const deleteEvent = async (id: string) => {
    try { await service.deleteEvent(id); setFeedback({ kind: "status", message: "护理事项已删除。" }); }
    catch (error) { setFeedback({ kind: "error", message: errorText(error) }); }
  };

  return (
    <main className="app-shell baby-care-shell">
      <header className="app-header">
        <div><p className="eyebrow">家庭护理 · 离线优先</p><h1>宝宝日历</h1><p className="header-copy">记录喂养、睡眠和每一个安心时刻。</p></div>
        <span className="connection-pill"><span className="connection-dot" aria-hidden="true" />本地保存</span>
      </header>
      {feedback && <p className={`feedback ${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"}>{feedback.message}</p>}
      {!baby || showBabyForm ? (
        <section className="baby-card" aria-labelledby="baby-profile-title">
          <div className="section-heading"><div><p className="eyebrow">第一步</p><h2 id="baby-profile-title">添加宝宝资料</h2></div></div>
          <form className="baby-form" onSubmit={submitBaby}>
            <label className="form-field"><span>宝宝昵称</span><input required value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：小豆包" /></label>
            <label className="form-field"><span>出生日期</span><input required type="date" value={birthDate} onChange={(event) => setBirthDate(event.target.value)} /></label>
            <button className="button button-primary" type="submit">保存资料</button>
          </form>
        </section>
      ) : (
        <section className="baby-card baby-summary"><div><p className="eyebrow">当前宝宝</p><h2>{baby.displayName}</h2><p className="header-copy">出生于 {baby.birthDate}</p></div><button className="button button-secondary" type="button" onClick={() => setShowBabyForm(true)}>编辑资料</button></section>
      )}
      {baby && <>
        <section className="baby-card calendar-toolbar" aria-label="选择日期">
          <label className="form-field"><span>查看日期</span><input type="date" value={selectedDate} onChange={(event) => setSelectedDate(event.target.value)} /></label>
          <button className="button button-secondary" type="button" onClick={() => setSelectedDate(today(snapshot.settings.timeZone))}>回到今天</button>
        </section>
        <section className="baby-card" aria-labelledby="new-care-title">
          <div className="section-heading"><div><p className="eyebrow">快速记录</p><h2 id="new-care-title">添加护理事项</h2></div></div>
          <form className="baby-form" onSubmit={submitEvent}>
            <div className="form-grid"><label className="form-field"><span>类型</span><select value={category} onChange={(event) => setCategory(event.target.value as CareEventCategory)}>{categories.map((item) => <option key={item} value={item}>{CATEGORY_LABELS[item]}</option>)}</select></label><label className="form-field"><span>时间</span><input required type="time" value={eventTime} onChange={(event) => setEventTime(event.target.value)} /></label></div>
            <label className="form-field"><span>备注（可选）</span><textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：奶量 120 ml" rows={2} /></label>
            <label className="voice-consent"><input type="checkbox" checked={reminder} onChange={(event) => setReminder(event.target.checked)} /><span>在事项时间提醒我（需要通知权限）</span></label>
            <button className="button button-primary" type="submit">保存护理事项</button>
          </form>
        </section>
        <section className="baby-card" aria-labelledby="day-events-title"><div className="section-heading"><div><p className="eyebrow">{selectedDate}</p><h2 id="day-events-title">今日安排</h2></div><span className="event-count">{events.length} 项</span></div>
          {events.length === 0 ? <p className="empty-state">这一天还没有记录，添加第一项护理事项吧。</p> : <ul className="care-event-list">{events.map((item) => <li className={`care-event ${item.completed ? "is-complete" : ""}`} key={item.id}><div className="care-event-time">{item.localTime}</div><div className="care-event-main"><strong>{CATEGORY_LABELS[item.category]}</strong>{item.note && <span>{item.note}</span>}</div><button className="button button-small" type="button" onClick={() => void toggleCompleted(item.id, item.completed)}>{item.completed ? "恢复" : "完成"}</button><button className="button button-small button-danger" type="button" onClick={() => void deleteEvent(item.id)}>删除</button></li>)}</ul>}
        </section>
      </>}
    </main>
  );
}
