import { useEffect, useRef, useState } from "react";
import {
  deletePhoto, downloadPhotoArchive, downloadPhotoOriginal, fetchDayPhotos, fetchPhotoBlob, fetchPhotoStatus, processAndUploadPhoto,
  type PhotoMetadata, type PhotoStatus,
} from "./photos";

type Feedback = { kind: "status" | "error"; message: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "照片操作失败，请稍后重试";
}

function PhotoImage({ photo, variant, className }: {
  photo: PhotoMetadata;
  variant: "original" | "thumbnail";
  className?: string;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    fetchPhotoBlob(photo.id, variant)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [photo.id, variant]);
  if (failed) return <span className="photo-image-placeholder">照片加载失败</span>;
  if (!url) return <span className="photo-image-placeholder" aria-label="照片加载中" />;
  return <img className={className} src={url} alt={`${photo.localDate} 的宝宝照片`} loading="lazy" />;
}

/**
 * Photo wall at the top of the day detail sheet. Uploads are compressed in
 * the browser and assigned to their EXIF day when available, so a batch
 * picked from the camera roll can land on several calendar days at once.
 */
export function PhotoWall({ babyId, date, timeZone, status, readOnly = false, onStatusChange, onPhotosChanged, onFeedback }: {
  babyId: string;
  date: string;
  timeZone: string;
  status: PhotoStatus | null;
  readOnly?: boolean;
  onStatusChange: (status: PhotoStatus) => void;
  onPhotosChanged: () => void;
  onFeedback: (feedback: Feedback) => void;
}) {
  const [photos, setPhotos] = useState<PhotoMetadata[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadingOriginal, setDownloadingOriginal] = useState(false);
  const [viewer, setViewer] = useState<PhotoMetadata | null>(null);
  const [localFeedback, setLocalFeedback] = useState<Feedback | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const enabled = status?.enabled === true;

  useEffect(() => { setViewer(null); }, [babyId, date]);

  useEffect(() => {
    if (!enabled) {
      setPhotos([]);
      setLoading(false);
      setLoadError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    fetchDayPhotos(babyId, date)
      .then((items) => { if (!cancelled) setPhotos(items); })
      .catch((error) => { if (!cancelled) setLoadError(errorText(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [babyId, date, enabled]);

  const report = (feedback: Feedback) => { setLocalFeedback(feedback); onFeedback(feedback); };

  const refresh = async () => {
    try {
      setPhotos(await fetchDayPhotos(babyId, date));
      setLoadError(null);
    } catch (error) {
      setLoadError(errorText(error));
    }
  };

  const handleFiles = async (files: FileList | null) => {
    const selected = files ? [...files] : [];
    if (!selected.length || uploadProgress) return;
    setUploadProgress({ done: 0, total: selected.length });
    const assignedDates = new Map<string, number>();
    const failures: string[] = [];
    let uploaded = 0;
    for (const [index, file] of selected.entries()) {
      try {
        const result = await processAndUploadPhoto(file, { babyId, selectedDate: date, timeZone });
        uploaded += 1;
        assignedDates.set(result.assigned.localDate, (assignedDates.get(result.assigned.localDate) ?? 0) + 1);
      } catch (error) {
        failures.push(errorText(error));
      }
      setUploadProgress({ done: index + 1, total: selected.length });
    }
    setUploadProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    await refresh();
    onPhotosChanged();
    if (uploaded > 0) {
      const otherDays = [...assignedDates.entries()]
        .filter(([assignedDate]) => assignedDate !== date)
        .map(([assignedDate, count]) => `${assignedDate} ${count} 张`);
      report({
        kind: failures.length ? "error" : "status",
        message: `已上传 ${uploaded} 张照片${otherDays.length ? `，其中按拍摄日期归到 ${otherDays.join("、")}` : ""}` +
          `${failures.length ? `；${failures.length} 张失败：${failures[0]}` : "。"}`,
      });
    } else {
      report({ kind: "error", message: failures[0] ?? "照片上传失败，请稍后重试" });
    }
  };


  const handleDownloadDay = async () => {
    if (downloading || !photos.length) return;
    setDownloading(true);
    try {
      const result = await downloadPhotoArchive({ babyId, scope: "day", date });
      report({ kind: "status", message: `已开始下载当天 ${result.count} 张照片原图（${result.filename}）。` });
    } catch (error) {
      report({ kind: "error", message: errorText(error) });
    } finally {
      setDownloading(false);
    }
  };

  const handleDownloadOriginal = async (photo: PhotoMetadata) => {
    if (downloadingOriginal) return;
    setDownloadingOriginal(true);
    try {
      const result = await downloadPhotoOriginal(photo);
      report({ kind: "status", message: `已开始下载这张照片原图（${result.filename}）。` });
    } catch (error) {
      report({ kind: "error", message: errorText(error) });
    } finally {
      setDownloadingOriginal(false);
    }
  };

  const handleDelete = async (photo: PhotoMetadata) => {
    if (deletingId) return;
    if (!window.confirm(`删除 ${photo.localDate} 的这张照片？此操作不可恢复。`)) return;
    setDeletingId(photo.id);
    try {
      await deletePhoto(photo.id);
      setPhotos((current) => current.filter((item) => item.id !== photo.id));
      if (viewer?.id === photo.id) setViewer(null);
      onPhotosChanged();
      report({ kind: "status", message: "照片已删除。" });
    } catch (error) {
      report({ kind: "error", message: errorText(error) });
    } finally {
      setDeletingId(null);
    }
  };

  if (status === null) {
    return <section className="photo-wall" aria-label="当天照片"><p className="muted-copy">正在确认照片功能…</p></section>;
  }
  if (!enabled) {
    return <section className="photo-wall photo-wall-disabled" aria-label="当天照片">
      <div className="photo-wall-heading">
        <h3>照片</h3>
        <button
          className="button button-small button-secondary"
          type="button"
          onClick={() => void fetchPhotoStatus().then(onStatusChange).catch((error) => {
            onStatusChange({ enabled: false, reason: errorText(error) === "未登录" ? "照片需要登录账号后使用" : "照片服务暂时不可用" });
          })}
        >
          重新确认
        </button>
      </div>
      <p className="muted-copy">{status.reason ?? "照片功能尚未开启"}。护理记录不受影响，配置好照片存储后这里就能上传。</p>
    </section>;
  }

  return <section className="photo-wall" aria-label="当天照片">
    <div className="photo-wall-heading">
      <h3>照片{photos.length ? ` · ${photos.length} 张` : ""}</h3>
      <span className="photo-wall-actions">
      {photos.length > 0 && <button
        className="button button-small button-secondary"
        type="button"
        disabled={downloading}
        onClick={() => void handleDownloadDay()}
      >
        {downloading ? "准备中…" : "下载当天原图"}
      </button>}
      {!readOnly && <button
        className="button button-small button-secondary"
        type="button"
        disabled={uploadProgress !== null}
        onClick={() => fileInputRef.current?.click()}
      >
        {uploadProgress ? `上传中 ${uploadProgress.done}/${uploadProgress.total}` : "添加照片"}
      </button>}
      </span>
      {!readOnly && <input
        ref={fileInputRef}
        className="photo-file-input"
        type="file"
        accept="image/*"
        multiple
        aria-label="选择要上传的照片，可多选"
        onChange={(event) => void handleFiles(event.target.files)}
      />}
    </div>
    {!readOnly && <p className="muted-copy photo-wall-hint">可多选，想传多少传多少；有拍摄时间的照片会自动归到拍摄那天，没有的归到这一天。</p>}
    {localFeedback && <p className={`feedback ${localFeedback.kind} photo-wall-feedback`} role={localFeedback.kind === "error" ? "alert" : "status"}>{localFeedback.message}</p>}
    {loading ? <p className="muted-copy">正在加载照片…</p>
      : loadError ? <p className="photo-wall-error" role="alert">{loadError}<button className="button button-small" type="button" onClick={() => void refresh()}>重试</button></p>
      : photos.length ? <div className="photo-grid">
          {photos.map((photo) => <figure className="photo-tile" key={photo.id}>
            <button
              className="photo-tile-button"
              type="button"
              aria-label={`查看 ${photo.localDate} 的照片大图`}
              onClick={() => setViewer(photo)}
            >
              <PhotoImage photo={photo} variant="thumbnail" />
            </button>
            {!readOnly && <button
              className="photo-delete-button"
              type="button"
              aria-label="删除这张照片"
              disabled={deletingId !== null}
              onClick={() => void handleDelete(photo)}
            >
              {deletingId === photo.id ? "…" : "删除"}
            </button>}
          </figure>)}
        </div>
      : <p className="empty-state photo-empty">{readOnly ? "这一天还没有照片。" : "这一天还没有照片，点“添加照片”留住宝宝今天的样子。"}</p>}
    {viewer && <div className="photo-viewer" role="dialog" aria-modal="true" aria-label={`${viewer.localDate} 的照片大图`}>
      <div className="photo-viewer-bar">
        <span>{viewer.localDate}</span>
        <span className="photo-viewer-actions">
          <button className="button button-small button-secondary" type="button" disabled={downloadingOriginal} onClick={() => void handleDownloadOriginal(viewer)}>{downloadingOriginal ? "下载中…" : "下载原图"}</button>
          {!readOnly && <button className="button button-small button-danger" type="button" disabled={deletingId !== null} onClick={() => void handleDelete(viewer)}>删除</button>}
          <button className="icon-button" type="button" aria-label="关闭大图" onClick={() => setViewer(null)}>×</button>
        </span>
      </div>
      <PhotoImage photo={viewer} variant="original" className="photo-viewer-image" />
    </div>}
  </section>;
}
