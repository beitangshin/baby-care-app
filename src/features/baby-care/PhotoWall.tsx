import { useEffect, useRef, useState } from "react";
import { API_BASE } from "../../app/apiBase";
import {
  deletePhoto, downloadPhotoArchive, downloadPhotoOriginal, fetchDayPhotos, fetchOriginalUrl, fetchPhotoBlob, fetchPhotoStatus,
  formatDuration, isVideo, processAndUploadMedia,
  type PhotoMetadata, type PhotoStatus,
} from "./photos";

type Feedback = { kind: "status" | "error"; message: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "照片/视频操作失败，请稍后重试";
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
  if (failed) return <span className="photo-image-placeholder">加载失败</span>;
  if (!url) return <span className="photo-image-placeholder" aria-label="加载中" />;
  return <img className={className} src={url} alt={`${photo.localDate} 的宝宝${isVideo(photo) ? "视频" : "照片"}`} loading="lazy" />;
}

/**
 * Video playback straight from R2. Same-origin, the <video> element hits
 * the session-checked original endpoint and follows its 302 to a presigned
 * R2 URL (Range/seek handled by R2). In the Capacitor shell the API is
 * cross-origin and a media element cannot send the session cookie there,
 * so fetch the presigned URL as JSON first and play that directly.
 */
function VideoPlayer({ photo }: { photo: PhotoMetadata }) {
  const [url, setUrl] = useState<string | null>(
    API_BASE ? null : `/api/photos/${encodeURIComponent(photo.id)}/original`,
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!API_BASE) return;
    let cancelled = false;
    fetchOriginalUrl(photo.id)
      .then((signed) => { if (!cancelled) setUrl(signed.url); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [photo.id]);
  if (failed) return <span className="photo-image-placeholder">视频加载失败</span>;
  if (!url) return <span className="photo-image-placeholder" aria-label="视频加载中" />;
  return <video
    className="photo-viewer-video"
    src={url}
    controls
    playsInline
    preload="metadata"
  />;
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
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number; percent: number | null } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadNote, setDownloadNote] = useState<Feedback | null>(null);
  const [downloadingOriginal, setDownloadingOriginal] = useState(false);
  const [viewer, setViewer] = useState<PhotoMetadata | null>(null);
  const [localFeedback, setLocalFeedback] = useState<Feedback | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const enabled = status?.enabled === true;

  useEffect(() => { setViewer(null); setDownloadNote(null); }, [babyId, date]);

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

  const report = (feedback: Feedback, local = true) => { if (local) setLocalFeedback(feedback); onFeedback(feedback); };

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
    setUploadProgress({ done: 0, total: selected.length, percent: null });
    const assignedDates = new Map<string, number>();
    const failures: string[] = [];
    let uploadedPhotos = 0;
    let uploadedVideos = 0;
    for (const [index, file] of selected.entries()) {
      try {
        const result = await processAndUploadMedia(file, { babyId, selectedDate: date, timeZone }, (progress) => {
          setUploadProgress({
            done: index,
            total: selected.length,
            percent: progress.totalBytes > 0
              ? Math.min(100, Math.round((progress.loadedBytes / progress.totalBytes) * 100))
              : null,
          });
        });
        if (isVideo(result.photo)) uploadedVideos += 1;
        else uploadedPhotos += 1;
        assignedDates.set(result.assigned.localDate, (assignedDates.get(result.assigned.localDate) ?? 0) + 1);
      } catch (error) {
        failures.push(errorText(error));
      }
      setUploadProgress({ done: index + 1, total: selected.length, percent: null });
    }
    setUploadProgress(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
    await refresh();
    onPhotosChanged();
    const uploaded = uploadedPhotos + uploadedVideos;
    if (uploaded > 0) {
      const otherDays = [...assignedDates.entries()]
        .filter(([assignedDate]) => assignedDate !== date)
        .map(([assignedDate, count]) => `${assignedDate} ${count} 个`);
      const summary = [
        uploadedPhotos ? `${uploadedPhotos} 张照片` : "",
        uploadedVideos ? `${uploadedVideos} 个视频` : "",
      ].filter(Boolean).join("、");
      report({
        kind: failures.length ? "error" : "status",
        message: `已上传 ${summary}${otherDays.length ? `，其中按拍摄日期归到 ${otherDays.join("、")}` : ""}` +
          `${failures.length ? `；${failures.length} 个失败：${failures[0]}` : "。"}`,
      });
    } else {
      report({ kind: "error", message: failures[0] ?? "上传失败，请稍后重试" });
    }
  };


  const handleDownloadDay = async () => {
    if (downloading || !photos.length) return;
    setDownloading(true);
    setDownloadNote({ kind: "status", message: "正在打包下载当天照片/视频…" });
    try {
      let shownMb = -1;
      const result = await downloadPhotoArchive({ babyId, scope: "day", date }, (received) => {
        const mb = Math.floor(received / 1_048_576);
        if (mb !== shownMb) {
          shownMb = mb;
          const note = { kind: "status" as const, message: `正在打包下载当天照片/视频…已接收 ${mb} MB` };
          setDownloadNote(note);
          report(note, false);
        }
      });
      const note = { kind: "status" as const, message: result.mode === "blob"
        ? `已打包当天 ${result.count} 个照片/视频原文件（${result.filename}），在弹出的分享面板里选“存储到文件”保存。`
        : `已开始下载当天 ${result.count} 个照片/视频原文件（${result.filename}）。` };
      setDownloadNote(note);
      report(note, false);
    } catch (error) {
      const note = { kind: "error" as const, message: errorText(error) };
      setDownloadNote(note);
      report(note, false);
    } finally {
      setDownloading(false);
    }
  };

  const handleDownloadOriginal = async (photo: PhotoMetadata) => {
    if (downloadingOriginal) return;
    setDownloadingOriginal(true);
    try {
      const result = await downloadPhotoOriginal(photo);
      report({ kind: "status", message: result.mode === "external"
        ? `这个${isVideo(photo) ? "视频" : "照片"}较大，已在浏览器中打开下载（${result.filename}），下载完切回本 App 即可。`
        : `已下载这个${isVideo(photo) ? "视频" : "照片"}原文件（${result.filename}），在分享面板里选存储保存。` });
    } catch (error) {
      report({ kind: "error", message: errorText(error) });
    } finally {
      setDownloadingOriginal(false);
    }
  };

  const handleDelete = async (photo: PhotoMetadata) => {
    if (deletingId) return;
    if (!window.confirm(`删除 ${photo.localDate} 的这个${isVideo(photo) ? "视频" : "照片"}？此操作不可恢复。`)) return;
    setDeletingId(photo.id);
    try {
      await deletePhoto(photo.id);
      setPhotos((current) => current.filter((item) => item.id !== photo.id));
      if (viewer?.id === photo.id) setViewer(null);
      onPhotosChanged();
      report({ kind: "status", message: isVideo(photo) ? "视频已删除。" : "照片已删除。" });
    } catch (error) {
      report({ kind: "error", message: errorText(error) });
    } finally {
      setDeletingId(null);
    }
  };

  if (status === null) {
    return <section className="photo-wall" aria-label="当天照片和视频"><p className="muted-copy">正在确认照片/视频功能…</p></section>;
  }
  if (!enabled) {
    return <section className="photo-wall photo-wall-disabled" aria-label="当天照片和视频">
      <div className="photo-wall-heading">
        <h3>照片和视频</h3>
        <button
          className="button button-small button-secondary"
          type="button"
          onClick={() => void fetchPhotoStatus().then(onStatusChange).catch((error) => {
            onStatusChange({ enabled: false, reason: errorText(error) === "未登录" ? "照片/视频需要登录账号后使用" : "照片/视频服务暂时不可用" });
          })}
        >
          重新确认
        </button>
      </div>
      <p className="muted-copy">{status.reason ?? "照片/视频功能尚未开启"}。护理记录不受影响，配置好存储后这里就能上传。</p>
    </section>;
  }

  return <section className="photo-wall" aria-label="当天照片和视频">
    <div className="photo-wall-heading">
      <h3>照片和视频{photos.length ? ` · ${photos.length} 个` : ""}</h3>
      <span className="photo-wall-actions">
      {!readOnly && <button
        className="button button-small button-secondary"
        type="button"
        disabled={uploadProgress !== null}
        onClick={() => fileInputRef.current?.click()}
      >
        {uploadProgress ? `上传中 ${uploadProgress.done}/${uploadProgress.total}${uploadProgress.percent !== null ? ` · ${uploadProgress.percent}%` : ""}` : "添加照片/视频"}
      </button>}
      </span>
      {!readOnly && <input
        ref={fileInputRef}
        className="photo-file-input"
        type="file"
        accept="image/*,video/*"
        multiple
        aria-label="选择要上传的照片或视频，可多选"
        onChange={(event) => void handleFiles(event.target.files)}
      />}
    </div>
    {!readOnly && <p className="muted-copy photo-wall-hint">照片和视频可混合多选；视频原样保存，单个不超过 500MB。有拍摄时间的会自动归到拍摄那天，没有的归到这一天。</p>}
    {localFeedback && <p className={`feedback ${localFeedback.kind} photo-wall-feedback`} role={localFeedback.kind === "error" ? "alert" : "status"}>{localFeedback.message}</p>}
    {loading ? <p className="muted-copy">正在加载照片和视频…</p>
      : loadError ? <p className="photo-wall-error" role="alert">{loadError}<button className="button button-small" type="button" onClick={() => void refresh()}>重试</button></p>
      : photos.length ? <div className="photo-grid">
          {photos.map((photo) => <figure className="photo-tile" key={photo.id}>
            <button
              className="photo-tile-button"
              type="button"
              aria-label={isVideo(photo) ? `播放 ${photo.localDate} 的视频` : `查看 ${photo.localDate} 的照片大图`}
              onClick={() => setViewer(photo)}
            >
              <PhotoImage photo={photo} variant="thumbnail" />
              {isVideo(photo) && <span className="photo-video-badge" aria-hidden="true">
                <span className="photo-video-play">▶</span>
                {formatDuration(photo.durationMs) && <span>{formatDuration(photo.durationMs)}</span>}
              </span>}
            </button>
            {!readOnly && <button
              className="photo-delete-button"
              type="button"
              aria-label={isVideo(photo) ? "删除这个视频" : "删除这张照片"}
              disabled={deletingId !== null}
              onClick={() => void handleDelete(photo)}
            >
              {deletingId === photo.id ? "…" : "删除"}
            </button>}
          </figure>)}
        </div>
      : <p className="empty-state photo-empty">{readOnly ? "这一天还没有照片或视频。" : "这一天还没有照片或视频，点“添加照片/视频”留住宝宝今天的样子。"}</p>}
    {downloadNote && <p className={`photo-download-note${downloadNote.kind === "error" ? " is-error" : ""}`} role={downloadNote.kind === "error" ? "alert" : "status"}>{downloadNote.message}</p>}
    {photos.length > 0 && <div className="photo-download-row">
      <button
        className="photo-download-link"
        type="button"
        disabled={downloading}
        onClick={() => void handleDownloadDay()}
      >
        {downloading ? "打包下载中…" : "下载当天原文件 ZIP"}
      </button>
    </div>}
    {viewer && <div className="photo-viewer" role="dialog" aria-modal="true" aria-label={`${viewer.localDate} 的${isVideo(viewer) ? "视频" : "照片大图"}`}>
      <div className="photo-viewer-bar">
        <span>{viewer.localDate}</span>
        <span className="photo-viewer-actions">
          <button className="button button-small button-secondary" type="button" disabled={downloadingOriginal} onClick={() => void handleDownloadOriginal(viewer)}>{downloadingOriginal ? "下载中…" : "下载原文件"}</button>
          {!readOnly && <button className="button button-small button-danger" type="button" disabled={deletingId !== null} onClick={() => void handleDelete(viewer)}>删除</button>}
          <button className="icon-button" type="button" aria-label="关闭" onClick={() => setViewer(null)}>×</button>
        </span>
      </div>
      {isVideo(viewer)
        ? <VideoPlayer photo={viewer} />
        : <PhotoImage photo={viewer} variant="original" className="photo-viewer-image" />}
    </div>}
  </section>;
}
