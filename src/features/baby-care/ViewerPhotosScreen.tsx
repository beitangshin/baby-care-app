import { useEffect, useMemo, useState } from "react";
import { addCalendarDays, dayOfWeek, epochToLocal } from "../../domain/baby-care/time";
import { PhotoWall } from "./PhotoWall";
import {
  downloadPhotoArchive, fetchPhotoCounts, fetchPhotoStatus, fetchViewerBabies, photoCountForDate,
  type PhotoArchiveScope, type PhotoCounts, type PhotoStatus, type ViewerBaby,
} from "./photos";

type Feedback = { kind: "status" | "error"; message: string };

const WEEKDAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}
function monthKey(date: string): string { return date.slice(0, 7); }
function monthTitle(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", timeZone: "UTC" })
    .format(new Date(`${value}-01T12:00:00Z`));
}
function shiftMonth(value: string, amount: number): string {
  const [y = 0, m = 1] = value.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + amount, 1, 12)).toISOString().slice(0, 7);
}
// Day 1 is the birth date itself.
function babyAgeDays(birthDate: string, todayDate: string): number {
  const diff = Math.round((Date.parse(`${todayDate}T00:00:00Z`) - Date.parse(`${birthDate}T00:00:00Z`)) / 86_400_000);
  return Math.max(1, diff + 1);
}
function buildCalendarDays(value: string): Array<{ date: string; inMonth: boolean }> {
  const firstDate = `${value}-01`;
  const [y = 0, m = 1] = value.split("-").map(Number);
  const lastDate = new Date(Date.UTC(y, m, 0, 12)).toISOString().slice(0, 10);
  const firstOffset = (dayOfWeek(firstDate) + 6) % 7;
  const lastOffset = 6 - ((dayOfWeek(lastDate) + 6) % 7);
  const days: Array<{ date: string; inMonth: boolean }> = [];
  const start = addCalendarDays(firstDate, -firstOffset);
  const end = addCalendarDays(lastDate, lastOffset);
  for (let date = start; date <= end; date = addCalendarDays(date, 1)) {
    days.push({ date, inMonth: monthKey(date) === value });
  }
  return days;
}

/**
 * Viewer (family) mode: baby profile plus photos/videos only. No care
 * records, schedule, trends or adding — the server also refuses record
 * reads for this role, so this screen never requests them.
 */
export function ViewerPhotosScreen({ username, onLogout }: {
  username: string | null;
  onLogout: () => void;
}) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const currentToday = epochToLocal(Date.now(), timeZone).date;
  const [babies, setBabies] = useState<ViewerBaby[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedBabyId, setSelectedBabyId] = useState<string | null>(() => {
    try { return window.localStorage.getItem("baby-care-selected-baby"); } catch { return null; }
  });
  const [selectedDate, setSelectedDate] = useState(currentToday);
  const [calendarMonth, setCalendarMonth] = useState(() => monthKey(currentToday));
  const [photoStatus, setPhotoStatus] = useState<PhotoStatus | null>(null);
  const [photoCounts, setPhotoCounts] = useState<PhotoCounts>({});
  const [archiveBusy, setArchiveBusy] = useState<PhotoArchiveScope | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const baby = babies?.find((item) => item.id === selectedBabyId) ?? babies?.[0];
  const calendarDays = useMemo(() => buildCalendarDays(calendarMonth), [calendarMonth]);

  useEffect(() => {
    let cancelled = false;
    fetchViewerBabies()
      .then((items) => { if (!cancelled) setBabies(items); })
      .catch((error) => { if (!cancelled) setLoadError(errorText(error)); });
    fetchPhotoStatus()
      .then((status) => { if (!cancelled) setPhotoStatus(status); })
      .catch((error) => {
        if (!cancelled) {
          setPhotoStatus({
            enabled: false,
            reason: errorText(error) === "未登录" ? "照片/视频需要登录账号后使用" : "照片/视频服务暂时不可用",
          });
        }
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!photoStatus?.enabled || !baby || !calendarDays.length) { setPhotoCounts({}); return; }
    let cancelled = false;
    fetchPhotoCounts(baby.id, calendarDays[0]?.date ?? selectedDate, calendarDays[calendarDays.length - 1]?.date ?? selectedDate)
      .then((counts) => { if (!cancelled) setPhotoCounts(counts); })
      .catch(() => { if (!cancelled) setPhotoCounts({}); });
    return () => { cancelled = true; };
  }, [baby?.id, calendarDays, photoStatus?.enabled]);

  const selectBaby = (id: string) => {
    setSelectedBabyId(id);
    try { window.localStorage.setItem("baby-care-selected-baby", id); } catch { /* storage unavailable */ }
  };
  const chooseDate = (date: string) => {
    setSelectedDate(date);
    setCalendarMonth(monthKey(date));
  };
  const goToToday = () => chooseDate(currentToday);

  const downloadArchive = async (scope: PhotoArchiveScope) => {
    if (!baby || archiveBusy) return;
    setArchiveBusy(scope);
    try {
      const result = await downloadPhotoArchive(
        { babyId: baby.id, scope, month: calendarMonth },
        (received) => setFeedback({ kind: "status", message: `正在下载照片/视频原文件…已接收 ${(received / 1_048_576).toFixed(1)} MB` }),
      );
      setFeedback({
        kind: "status",
        message: result.mode === "blob"
          ? `已打包 ${result.count} 个照片/视频原文件（${result.filename}），在弹出的分享面板里选“存储到文件”保存。`
          : `已开始下载 ${result.count} 个照片/视频原文件（${result.filename}），请在浏览器下载里查看。`,
      });
    } catch (error) {
      setFeedback({ kind: "error", message: errorText(error) });
    } finally {
      setArchiveBusy(null);
    }
  };

  return <main className="app-shell baby-care-shell focused-shell">
    <header className="focused-header">
      <div><p className="eyebrow">家人观看</p><h1>宝宝照片</h1></div>
      <div className="header-status"><span className="connection-dot" aria-hidden="true" />观看模式</div>
    </header>
    {feedback && <p className={`feedback ${feedback.kind}`} role={feedback.kind === "error" ? "alert" : "status"} aria-live="polite">{feedback.message}</p>}
    {loadError
      ? <section className="empty-onboarding"><h2>加载失败</h2><p role="alert">{loadError}</p></section>
      : babies === null
        ? <section className="empty-onboarding"><p>正在加载宝宝资料…</p></section>
        : !baby
          ? <section className="empty-onboarding"><h2>还没有宝宝资料</h2><p>等账号主人添加宝宝资料后，这里就能看照片和视频了。</p></section>
          : <>
            <section className="focused-view more-view" aria-label="宝宝资料">
              <div className="profile-card">
                <span className="profile-avatar" aria-hidden="true">{baby.displayName.slice(0, 1)}</span>
                <span className="profile-main">
                  <span className="profile-name-row">
                    <strong>{baby.displayName}</strong>
                    <span className="profile-role is-viewer">观看模式</span>
                  </span>
                  <small>出生于 {baby.birthDate} · 第 {babyAgeDays(baby.birthDate, currentToday)} 天</small>
                  <small>只能查看宝宝资料、看和保存照片/视频</small>
                </span>
              </div>
              {babies.length > 1 && <div className="baby-list">
                {babies.map((item) => <div className={`action-card${item.id === baby.id ? " is-current" : ""}`} key={item.id}>
                  <span><strong>{item.displayName}</strong><small>出生于 {item.birthDate}{item.id === baby.id ? " · 当前查看" : ""}</small></span>
                  <span className="baby-actions">
                    {item.id !== baby.id && <button className="button button-small" type="button" onClick={() => selectBaby(item.id)}>切换</button>}
                  </span>
                </div>)}
              </div>}
            </section>
            <section className="focused-view" aria-labelledby="viewer-calendar-title">
              <div className="view-heading">
                <div><p className="eyebrow">照片月历</p><h2 id="viewer-calendar-title" aria-live="polite">{monthTitle(calendarMonth)}</h2></div>
                <div className="calendar-actions">
                  <button className="button button-ghost" type="button" aria-label="上一个月" onClick={() => setCalendarMonth(shiftMonth(calendarMonth, -1))}>‹</button>
                  <button className="button button-ghost" type="button" onClick={goToToday}>今天</button>
                  <button className="button button-ghost" type="button" aria-label="下一个月" onClick={() => setCalendarMonth(shiftMonth(calendarMonth, 1))}>›</button>
                </div>
              </div>
              <div className="calendar-grid" role="grid" aria-label={`${monthTitle(calendarMonth)}照片月历`}>
                <div className="calendar-weekdays" role="row">
                  {WEEKDAY_LABELS.map((label) => <div className="calendar-weekday" role="columnheader" key={label}>{label}</div>)}
                </div>
                <div className="calendar-days">
                  {Array.from({ length: Math.ceil(calendarDays.length / 7) }, (_, weekIndex) => (
                    <div className="calendar-week" role="row" key={weekIndex}>
                      {calendarDays.slice(weekIndex * 7, weekIndex * 7 + 7).map(({ date, inMonth }) => {
                        const isToday = date === currentToday;
                        const isSelected = date === selectedDate;
                        const photoCount = photoCountForDate(photoCounts, date);
                        return <div role="gridcell" aria-selected={isSelected} key={date}>
                          <button
                            className={`calendar-day ${inMonth ? "" : "is-outside"} ${isToday ? "is-today" : ""} ${isSelected ? "is-selected" : ""}`}
                            type="button"
                            data-date={date}
                            aria-current={isToday ? "date" : undefined}
                            aria-pressed={isSelected}
                            aria-label={`${date}${isToday ? "，今天" : ""}${isSelected ? "，已选中" : ""}${photoCount ? `，${photoCount}个照片/视频` : "，没有照片/视频"}`}
                            onClick={() => chooseDate(date)}
                          >
                            <span className="calendar-day-heading">
                              <span>{Number(date.slice(-2))}</span>
                              {photoCount > 0 && <span className="calendar-photo-count" aria-hidden="true"><span className="calendar-photo-dot" />{photoCount}</span>}
                            </span>
                          </button>
                        </div>;
                      })}
                    </div>
                  ))}
                </div>
              </div>
              {photoStatus?.enabled && <div className="photo-download-row photo-archive-row">
                <button className="photo-download-link" type="button" disabled={archiveBusy !== null} onClick={() => void downloadArchive("month")}>
                  {archiveBusy === "month" ? "打包下载中…" : "下载本月照片和视频 ZIP"}
                </button>
                <button className="photo-download-link" type="button" disabled={archiveBusy !== null} onClick={() => void downloadArchive("all")}>
                  {archiveBusy === "all" ? "打包下载中…" : "下载全部照片和视频 ZIP"}
                </button>
              </div>}
              <h3 className="today-subtitle">{selectedDate}</h3>
              <PhotoWall
                babyId={baby.id}
                date={selectedDate}
                timeZone={timeZone}
                status={photoStatus}
                readOnly
                onStatusChange={setPhotoStatus}
                onPhotosChanged={() => undefined}
                onFeedback={setFeedback}
              />
            </section>
          </>}
    <nav className="bottom-nav is-viewer" aria-label="主要视图">
      <button className="active" type="button" aria-current="page" onClick={goToToday}>照片</button>
      <button type="button" onClick={onLogout}>退出登录{username ? `（${username}）` : ""}</button>
    </nav>
  </main>;
}
