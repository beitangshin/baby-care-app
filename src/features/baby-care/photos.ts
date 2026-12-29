import { API_BASE } from "../../app/apiBase";
import { epochToLocal, localDateTimeToEpoch } from "../../domain/baby-care/time";

export interface PhotoMetadata {
  id: string;
  babyId: string;
  localDate: string;
  takenAt: number;
  createdAt: number;
  width: number;
  height: number;
  sizeBytes: number;
  thumbnailWidth: number;
  thumbnailHeight: number;
  thumbnailSizeBytes: number;
  // Optional so rows from an older server still parse; absent = photo.
  mediaType?: "photo" | "video";
  contentType?: string;
  durationMs?: number | null;
}

export function isVideo(photo: Pick<PhotoMetadata, "mediaType">): boolean {
  return photo.mediaType === "video";
}

export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

const VIDEO_EXTENSIONS: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
  "video/3gpp": "3gp",
  "video/mpeg": "mpg",
};

const VIDEO_TYPES_BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  m4v: "video/x-m4v",
  "3gp": "video/3gpp",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
};

/** Container type for a picked file; some pickers leave File.type empty. */
export function videoContentType(file: Pick<File, "name" | "type">): string | null {
  if (file.type && VIDEO_EXTENSIONS[file.type]) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_TYPES_BY_EXTENSION[extension] ?? null;
}

export function formatDuration(durationMs: number | null | undefined): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  const totalSeconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}:${String(seconds).padStart(2, "0")}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export interface PhotoStatus {
  enabled: boolean;
  reason: string | null;
}

export type PhotoCounts = Record<string, number>;

export function photoCountForDate(counts: PhotoCounts, date: string): number {
  const count = counts[date] ?? 0;
  return Number.isInteger(count) && count > 0 ? count : 0;
}

export function resizeDimensions(width: number, height: number, maxLongEdge: number): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("照片尺寸无效");
  }
  const scale = Math.min(1, maxLongEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export interface ExifDateTime {
  date: string;
  time: string;
  seconds: number;
  offsetMinutes: number | null;
}

function parseExifDateValue(value: string): Omit<ExifDateTime, "offsetMinutes"> | null {
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = `${year}-${month}-${day}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 60) return null;
  if (Number(year) < 2000 || Number(year) > 2100) return null;
  return { date, time: `${hour}:${minute}`, seconds: Number(second) };
}

function parseOffsetValue(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^([+-])(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  if (minutes > 14 * 60) return null;
  return match[1] === "-" ? -minutes : minutes;
}

type TiffReader = {
  view: DataView;
  base: number;
  littleEndian: boolean;
};

function readAscii(reader: TiffReader, entryOffset: number, type: number, count: number): string | null {
  if (type !== 2 || count <= 0 || count > 64) return null;
  const valueOffset = count <= 4 ? entryOffset + 8 : reader.base + reader.view.getUint32(entryOffset + 8, reader.littleEndian);
  if (valueOffset < 0 || valueOffset + count > reader.view.byteLength) return null;
  let text = "";
  for (let index = 0; index < count; index += 1) {
    const code = reader.view.getUint8(valueOffset + index);
    if (code === 0) break;
    text += String.fromCharCode(code);
  }
  return text;
}

function readIfd(reader: TiffReader, ifdOffset: number): Map<number, { type: number; count: number; entryOffset: number }> {
  const tags = new Map<number, { type: number; count: number; entryOffset: number }>();
  const start = reader.base + ifdOffset;
  if (start < 0 || start + 2 > reader.view.byteLength) return tags;
  const entries = reader.view.getUint16(start, reader.littleEndian);
  for (let index = 0; index < entries; index += 1) {
    const entryOffset = start + 2 + index * 12;
    if (entryOffset + 12 > reader.view.byteLength) break;
    const tag = reader.view.getUint16(entryOffset, reader.littleEndian);
    const type = reader.view.getUint16(entryOffset + 2, reader.littleEndian);
    const count = reader.view.getUint32(entryOffset + 4, reader.littleEndian);
    tags.set(tag, { type, count, entryOffset });
  }
  return tags;
}

function asciiTag(reader: TiffReader, tags: Map<number, { type: number; count: number; entryOffset: number }>, tag: number): string | undefined {
  const entry = tags.get(tag);
  if (!entry) return undefined;
  return readAscii(reader, entry.entryOffset, entry.type, entry.count) ?? undefined;
}

function pointerTag(reader: TiffReader, tags: Map<number, { type: number; count: number; entryOffset: number }>, tag: number): number | null {
  const entry = tags.get(tag);
  if (!entry) return null;
  if (entry.type === 4 && entry.count >= 1) return reader.view.getUint32(entry.entryOffset + 8, reader.littleEndian);
  if (entry.type === 3 && entry.count >= 1) return reader.view.getUint16(entry.entryOffset + 8, reader.littleEndian);
  return null;
}

/**
 * Read DateTimeOriginal (preferred) / DateTimeDigitized / DateTime from a
 * JPEG EXIF block. Only the head of the file is needed, so callers can pass
 * a slice. Returns null for PNG/HEIC-without-EXIF/stripped photos, in which
 * case the caller falls back to the date selected in the calendar.
 */
export function parseExifDateTime(input: ArrayBuffer | Uint8Array): ExifDateTime | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker >= 0xd0 && marker <= 0xd8) { offset += 2; continue; }
    const segmentLength = view.getUint16(offset + 2, false);
    if (segmentLength < 2 || offset + 2 + segmentLength > bytes.length) return null;
    const segmentStart = offset + 4;
    const isExif = marker === 0xe1 && segmentLength >= 8 &&
      bytes[segmentStart] === 0x45 && bytes[segmentStart + 1] === 0x78 &&
      bytes[segmentStart + 2] === 0x69 && bytes[segmentStart + 3] === 0x66 &&
      bytes[segmentStart + 4] === 0 && bytes[segmentStart + 5] === 0;
    if (isExif) {
      const base = segmentStart + 6;
      if (base + 8 > bytes.length) return null;
      const byteOrder = String.fromCharCode(bytes[base] ?? 0, bytes[base + 1] ?? 0);
      const littleEndian = byteOrder === "II";
      if (!littleEndian && byteOrder !== "MM") return null;
      const reader: TiffReader = { view, base, littleEndian };
      if (view.getUint16(base + 2, littleEndian) !== 42) return null;
      const ifd0 = readIfd(reader, view.getUint32(base + 4, littleEndian));
      const exifPointer = pointerTag(reader, ifd0, 0x8769);
      const exif = exifPointer === null ? new Map() : readIfd(reader, exifPointer);
      const candidates: Array<{ value: string | undefined; offset: string | undefined }> = [
        { value: asciiTag(reader, exif, 0x9003), offset: asciiTag(reader, exif, 0x9011) },
        { value: asciiTag(reader, exif, 0x9004), offset: asciiTag(reader, exif, 0x9012) },
        { value: asciiTag(reader, ifd0, 0x0132), offset: asciiTag(reader, exif, 0x9010) },
      ];
      for (const candidate of candidates) {
        if (!candidate.value) continue;
        const parsed = parseExifDateValue(candidate.value);
        if (parsed) return { ...parsed, offsetMinutes: parseOffsetValue(candidate.offset) };
      }
      return null;
    }
    offset += 2 + segmentLength;
  }
  return null;
}

export interface AssignedPhotoDate {
  localDate: string;
  takenAt: number;
  source: "exif" | "selected" | "file";
}

/**
 * Assign a photo to a calendar day in the family's time zone. EXIF times
 * with an offset are converted into that zone (so a photo taken just after
 * midnight abroad lands on the right local day); naive EXIF times are read
 * as wall time in that zone. Without EXIF, the selected calendar date wins.
 */
export function assignPhotoDate(input: {
  exif: ExifDateTime | null;
  selectedDate: string;
  timeZone: string;
}): AssignedPhotoDate {
  const { exif, selectedDate, timeZone } = input;
  if (!exif) {
    return {
      localDate: selectedDate,
      takenAt: localDateTimeToEpoch(selectedDate, "12:00", timeZone),
      source: "selected",
    };
  }
  if (exif.offsetMinutes !== null) {
    const [year = 0, month = 1, day = 1] = exif.date.split("-").map(Number);
    const [hour = 0, minute = 0] = exif.time.split(":").map(Number);
    const takenAt = Date.UTC(year, month - 1, day, hour, minute, exif.seconds) - exif.offsetMinutes * 60_000;
    return { localDate: epochToLocal(takenAt, timeZone).date, takenAt, source: "exif" };
  }
  return {
    localDate: exif.date,
    takenAt: localDateTimeToEpoch(exif.date, exif.time, timeZone) + exif.seconds * 1000,
    source: "exif",
  };
}

/**
 * Assign a video to a calendar day. Files picked from the iOS photo library
 * carry the capture time as lastModified, so use it when plausible;
 * otherwise fall back to the selected calendar date.
 */
export function assignVideoDate(input: {
  lastModified: number;
  selectedDate: string;
  timeZone: string;
  now?: number;
}): AssignedPhotoDate {
  const now = input.now ?? Date.now();
  if (Number.isFinite(input.lastModified) &&
      input.lastModified >= Date.UTC(2000, 0, 1) &&
      input.lastModified <= now + 24 * 60 * 60_000) {
    return {
      localDate: epochToLocal(input.lastModified, input.timeZone).date,
      takenAt: Math.round(input.lastModified),
      source: "file",
    };
  }
  return {
    localDate: input.selectedDate,
    takenAt: localDateTimeToEpoch(input.selectedDate, "12:00", input.timeZone),
    source: "selected",
  };
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    });
  } catch {
    throw new Error("照片/视频服务连接失败，请检查网络后重试");
  }
  const payload = await response.json().catch(() => null) as { error?: string } | T | null;
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
      ? payload.error
      : "照片/视频操作失败，请稍后重试";
    throw new Error(message);
  }
  return payload as T;
}

export function fetchPhotoStatus(): Promise<PhotoStatus> {
  return requestJson<PhotoStatus>("/api/photos/status");
}

/** Minimal baby profile a viewer may read: identity only, no care records. */
export interface ViewerBaby {
  id: string;
  displayName: string;
  birthDate: string;
}

export async function fetchViewerBabies(): Promise<ViewerBaby[]> {
  const result = await requestJson<{ babies: ViewerBaby[] }>("/api/photos/babies");
  return result.babies ?? [];
}

export async function fetchPhotoCounts(babyId: string, from: string, to: string): Promise<PhotoCounts> {
  const query = new URLSearchParams({ babyId, from, to });
  const result = await requestJson<{ counts: PhotoCounts }>(`/api/photos/counts?${query}`);
  return result.counts ?? {};
}

export async function fetchDayPhotos(babyId: string, date: string): Promise<PhotoMetadata[]> {
  const query = new URLSearchParams({ babyId, date });
  const result = await requestJson<{ photos: PhotoMetadata[] }>(`/api/photos?${query}`);
  return result.photos ?? [];
}

export async function fetchPhotoBlob(id: string, variant: "original" | "thumbnail"): Promise<Blob> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}/api/photos/${encodeURIComponent(id)}/${variant}`, {
      credentials: "include",
      headers: { Accept: "image/jpeg" },
    });
  } catch {
    throw new Error("照片加载失败，请检查网络后重试");
  }
  if (!response.ok) throw new Error("照片加载失败，请稍后重试");
  return response.blob();
}


export type PhotoArchiveScope = "all" | "month" | "day";

export interface PhotoArchiveRequest {
  babyId: string;
  scope: PhotoArchiveScope;
  month?: string;
  date?: string;
}

export function photoArchivePath(request: PhotoArchiveRequest): string {
  const query = new URLSearchParams({ babyId: request.babyId, scope: request.scope });
  if (request.scope === "month" && request.month) query.set("month", request.month);
  if (request.scope === "day" && request.date) query.set("date", request.date);
  return `/api/photos/archive?${query}`;
}

export function archiveFilenameFromDisposition(header: string | null, fallback: string): string {
  const match = header?.match(/filename="?([^";]+)"?/i);
  const name = match?.[1]?.trim();
  return name && /^[\w.-]+$/.test(name) ? name : fallback;
}

async function archiveError(response: Response): Promise<Error> {
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  return new Error(payload?.error ?? "照片下载失败，请稍后重试");
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Cross-origin save: system share sheet when available, else download attribute. */
async function saveFileViaShareOrDownload(blob: Blob, filename: string, type: string): Promise<void> {
  const file = new File([blob], filename, { type });
  const shareNavigator = navigator as Navigator & {
    canShare?: (data: { files: File[] }) => boolean;
    share?: (data: { files: File[]; title?: string }) => Promise<void>;
  };
  if (shareNavigator.canShare?.({ files: [file] }) && shareNavigator.share) {
    try {
      await shareNavigator.share({ files: [file], title: filename });
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      // Fall through to the download attribute.
    }
  }
  saveBlob(blob, filename);
}

/** Above this, a download must not sit whole in page memory as a blob. */
export const MAX_BLOB_DOWNLOAD_BYTES = 200 * 1024 * 1024;

export function shouldBlobDownload(sizeBytes: number): boolean {
  return sizeBytes <= MAX_BLOB_DOWNLOAD_BYTES;
}

/** True when the platform can save a File through the system share sheet. */
export function canShareFiles(): boolean {
  const nav = navigator as Navigator & { canShare?: (data: { files: File[] }) => boolean };
  try {
    return Boolean(nav.canShare?.({ files: [new File([""], "probe.zip", { type: "application/zip" })] }));
  } catch {
    return false;
  }
}

export type ArchiveDownloadMode = "blob" | "anchor" | "too-large";

/**
 * Pick how a ZIP archive is saved without ever navigating the app page:
 * - up to 200 MB: fetch as blob, save via share sheet (iOS "存储到文件")
 *   or download attribute; cancelling the share sheet stays in the app.
 * - over 200 MB where share-sheet saving exists (iOS PWA): a plain anchor
 *   navigation lands on iOS's file-preview page with no way back, and a
 *   new-tab navigation would not carry the PWA session cookie, so refuse
 *   with guidance (smaller scope, or a computer) instead of trapping.
 * - over 200 MB without share-sheet saving (desktop): anchor download
 *   streams to disk through the browser download manager, no trap there.
 * Unknown size (older server without the total-bytes header) streams as
 * blob with a hard cap enforced while reading.
 */
export function archiveDownloadMode(totalBytes: number | null, shareFiles: boolean): ArchiveDownloadMode {
  if (totalBytes === null || shouldBlobDownload(totalBytes)) return "blob";
  return shareFiles ? "too-large" : "anchor";
}

export type OriginalDownloadMode = "blob" | "external";

/**
 * Single originals: blob + share sheet up to 200 MB; larger files open the
 * presigned URL in a new tab/context. The signature needs no cookie, so
 * iOS hands it to Safari's download manager (Files) and the PWA itself is
 * never navigated or trapped on a preview page.
 */
export function originalDownloadMode(sizeBytes: number): OriginalDownloadMode {
  return shouldBlobDownload(sizeBytes) ? "blob" : "external";
}

/**
 * Download stored originals as one ZIP. The session cookie is the only
 * credential, so the same account signed in on another phone/browser (or
 * the Capacitor shell) downloads the same photos.
 *
 * Never navigates the app page: a same-origin anchor download in the iOS
 * PWA opens the ZIP preview page with no back control. See
 * archiveDownloadMode for the size/platform split.
 */
export async function downloadPhotoArchive(
  request: PhotoArchiveRequest,
  onProgress?: (receivedBytes: number) => void,
): Promise<{ count: number; filename: string; mode: ArchiveDownloadMode }> {
  const path = photoArchivePath(request);
  let head: Response;
  try {
    head = await fetch(`${API_BASE}${path}`, { method: "HEAD", credentials: "include" });
  } catch {
    throw new Error("照片下载连接失败，请检查网络后重试");
  }
  if (!head.ok) throw await archiveError(head);
  const count = Number(head.headers.get("X-Photo-Count") ?? 0);
  const totalHeader = head.headers.get("X-Archive-Total-Bytes");
  const totalBytes = totalHeader === null ? null : Number(totalHeader);
  const filename = archiveFilenameFromDisposition(
    head.headers.get("Content-Disposition"),
    `baby-photos-${request.scope}.zip`,
  );

  const mode = archiveDownloadMode(
    totalBytes !== null && Number.isFinite(totalBytes) ? totalBytes : null,
    canShareFiles(),
  );
  if (mode === "too-large") {
    const sizeMb = Math.round((totalBytes ?? 0) / 1_048_576);
    throw new Error(
      `这个打包文件约 ${sizeMb} MB，超过手机上安全下载的上限（200 MB）。` +
      "请改按天或按月分段下载，或用电脑登录同一账号下载全部。",
    );
  }
  if (mode === "anchor") {
    const anchor = document.createElement("a");
    anchor.href = `${API_BASE}${path}`;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { count, filename, mode };
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      credentials: "include",
      headers: { Accept: "application/zip" },
    });
  } catch {
    throw new Error("照片下载连接失败，请检查网络后重试");
  }
  if (!response.ok) throw await archiveError(response);

  const chunks: Uint8Array[] = [];
  let received = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.length;
        if (!shouldBlobDownload(received)) {
          // Declared size was missing or wrong; stop before memory balloons.
          await reader.cancel().catch(() => undefined);
          throw new Error(
            "这个打包文件超过手机上安全下载的上限（200 MB）。" +
            "请改按天或按月分段下载，或用电脑登录同一账号下载全部。",
          );
        }
        chunks.push(value);
        onProgress?.(received);
      }
    }
  }
  const blob = new Blob(chunks as BlobPart[], { type: "application/zip" });
  await saveFileViaShareOrDownload(blob, filename, "application/zip");
  return { count, filename, mode };
}

export function photoDownloadPath(id: string): string {
  return `/api/photos/${encodeURIComponent(id)}/original?download=1`;
}

/** Fallback filename from metadata, mirroring the server's dated name. */
export function photoDownloadFilename(
  photo: Pick<PhotoMetadata, "id" | "localDate" | "takenAt" | "mediaType" | "contentType">,
): string {
  const time = new Date(photo.takenAt).toISOString().slice(11, 19).replace(/:/g, "");
  const suffix = photo.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "photo";
  const extension = isVideo(photo) ? VIDEO_EXTENSIONS[photo.contentType ?? ""] ?? "mp4" : "jpg";
  return `${photo.localDate}_${time}_${suffix}.${extension}`;
}

export interface OriginalUrl {
  url: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  mediaType: "photo" | "video";
  expiresAt: number;
}

/**
 * Ask the server (session-checked) for a short-lived presigned R2 URL for
 * one original. Bytes then move browser-direct; Render bandwidth is not
 * involved in playback or downloads.
 */
export function fetchOriginalUrl(id: string, download = false): Promise<OriginalUrl> {
  const query = new URLSearchParams({ url: "1" });
  if (download) query.set("download", "1");
  return requestJson<OriginalUrl>(`/api/photos/${encodeURIComponent(id)}/original?${query}`);
}

/**
 * Download one stored original (photo JPG or video file, not a ZIP) via a
 * presigned R2 URL. Up to 200 MB the blob goes through the system share
 * sheet (iOS "Save Image" / "Save Video" into Photos); larger files open
 * the signed URL in a new tab/context (see originalDownloadMode) so the
 * app page itself is never navigated to a preview with no way back.
 */
export async function downloadPhotoOriginal(
  photo: Pick<PhotoMetadata, "id" | "localDate" | "takenAt" | "mediaType" | "contentType" | "sizeBytes">,
): Promise<{ filename: string; mode: OriginalDownloadMode }> {
  const signed = await fetchOriginalUrl(photo.id, true).catch(() => {
    throw new Error("照片/视频下载连接失败，请检查网络后重试");
  });
  const filename = signed.filename || photoDownloadFilename(photo);
  const contentType = signed.contentType ||
    (isVideo(photo) ? photo.contentType ?? "video/mp4" : "image/jpeg");
  if (originalDownloadMode(signed.sizeBytes ?? photo.sizeBytes ?? 0) === "external") {
    const anchor = document.createElement("a");
    anchor.href = signed.url;
    anchor.download = filename;
    anchor.target = "_blank";
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { filename, mode: "external" };
  }
  let response: Response;
  try {
    // No credentials: the signature is the credential, and R2 CORS answers
    // the app origins for plain GETs.
    response = await fetch(signed.url, { headers: { Accept: contentType } });
  } catch {
    throw new Error("照片/视频下载连接失败，请检查网络后重试");
  }
  if (!response.ok) throw new Error("照片/视频下载失败，请稍后重试");
  const blob = await response.blob();
  await saveFileViaShareOrDownload(blob, filename, contentType);
  return { filename, mode: "blob" };
}

export function deletePhoto(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/photos/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function deleteBabyPhotos(babyId: string): Promise<{ ok: true; deleted: number }> {
  return requestJson(`/api/photos/baby/${encodeURIComponent(babyId)}`, { method: "DELETE" });
}

export function mergeBabyPhotos(sourceBabyId: string, targetBabyId: string): Promise<{ ok: true; moved: number }> {
  return requestJson("/api/photos/merge", {
    method: "POST",
    body: JSON.stringify({ sourceBabyId, targetBabyId }),
  });
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

async function decodeImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // Fall through to the <img> decoder (some formats/browsers differ).
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("这张照片无法读取，请换一张试试"));
      element.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function renderJpeg(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  maxLongEdge: number,
  maxBytes: number,
): Promise<{ blob: Blob; width: number; height: number }> {
  let edge = maxLongEdge;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { width, height } = resizeDimensions(sourceWidth, sourceHeight, edge);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("照片处理失败，请稍后重试");
    // JPEG has no alpha; paint white first so transparent PNGs stay clean.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(source, 0, 0, width, height);
    for (const quality of [0.86, 0.76, 0.66]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= maxBytes) return { blob, width, height };
      if (!blob) throw new Error("照片处理失败，请稍后重试");
    }
    edge = Math.round(edge * 0.75);
  }
  throw new Error("这张照片压缩后仍然太大，请换一张试试");
}

export interface UploadedPhotoResult {
  photo: PhotoMetadata;
  assigned: AssignedPhotoDate;
}

/**
 * Compress (2048px) + thumbnail (480px) in the browser, strip EXIF by
 * re-encoding, then upload. The original file never leaves the phone.
 */
export async function processAndUploadPhoto(
  file: File,
  input: { babyId: string; selectedDate: string; timeZone: string },
): Promise<UploadedPhotoResult> {
  if (!file.type.startsWith("image/")) throw new Error("只能上传图片文件");
  const head = await file.slice(0, 512 * 1024).arrayBuffer().catch(() => new ArrayBuffer(0));
  const assigned = assignPhotoDate({
    exif: parseExifDateTime(head),
    selectedDate: input.selectedDate,
    timeZone: input.timeZone,
  });
  const decoded = await decodeImage(file);
  try {
    const original = await renderJpeg(decoded.source, decoded.width, decoded.height, 2048, 2_900_000);
    const thumbnail = await renderJpeg(decoded.source, decoded.width, decoded.height, 480, 450_000);
    const photo = await requestJson<PhotoMetadata>("/api/photos", {
      method: "POST",
      body: JSON.stringify({
        babyId: input.babyId,
        localDate: assigned.localDate,
        takenAt: assigned.takenAt,
        width: original.width,
        height: original.height,
        original: { contentType: "image/jpeg", dataBase64: await blobToBase64(original.blob) },
        thumbnail: { contentType: "image/jpeg", dataBase64: await blobToBase64(thumbnail.blob) },
      }),
    });
    return { photo, assigned };
  } finally {
    decoded.close();
  }
}


interface ProbedVideo {
  width: number;
  height: number;
  durationMs: number;
  thumbnail: { blob: Blob; width: number; height: number };
}

/**
 * Read video metadata and grab one frame as the JPEG thumbnail. If the
 * browser cannot decode the codec for a frame (e.g. HEVC in desktop
 * Chrome), fall back to a plain dark thumbnail: the original still uploads
 * untouched and plays on devices that support it.
 */
async function probeVideo(file: File): Promise<ProbedVideo> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  try {
    const metadata = await new Promise<{ width: number; height: number; durationMs: number }>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("这个视频无法读取，请换一个试试")), 20_000);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve({
          width: video.videoWidth,
          height: video.videoHeight,
          durationMs: Math.round(video.duration * 1000),
        });
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error("这个视频无法读取，请换一个试试"));
      };
      video.src = url;
    });
    if (!metadata.width || !metadata.height || !Number.isFinite(metadata.durationMs) || metadata.durationMs <= 0) {
      throw new Error("这个视频无法读取，请换一个试试");
    }
    let thumbnail: ProbedVideo["thumbnail"] | null = null;
    try {
      // Seek slightly in: the very first frame is often black.
      const target = Math.min(1, metadata.durationMs / 2000);
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error("seek timeout")), 10_000);
        video.onseeked = () => { window.clearTimeout(timer); resolve(); };
        video.onerror = () => { window.clearTimeout(timer); reject(new Error("seek failed")); };
        video.currentTime = target;
      });
      thumbnail = await renderJpeg(video, metadata.width, metadata.height, 480, 450_000);
    } catch {
      thumbnail = null;
    }
    if (!thumbnail) {
      const { width, height } = resizeDimensions(metadata.width, metadata.height, 480);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("视频处理失败，请稍后重试");
      context.fillStyle = "#16213d";
      context.fillRect(0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
      if (!blob) throw new Error("视频处理失败，请稍后重试");
      thumbnail = { blob, width, height };
    }
    return { ...metadata, thumbnail };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

export interface UploadProgress {
  loadedBytes: number;
  totalBytes: number;
}

export interface VideoUploadPart {
  partNumber: number;
  sizeBytes: number;
  url: string;
}

/**
 * Validate the server's part plan against the picked file and return the
 * byte slice for each part. A plan that does not add up to the file size
 * must never be uploaded against.
 */
export function planVideoParts(
  fileSize: number,
  parts: VideoUploadPart[],
): Array<{ partNumber: number; url: string; start: number; end: number }> {
  if (!parts.length) throw new Error("视频上传初始化失败，请重新上传");
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  let offset = 0;
  const planned = sorted.map((part, index) => {
    if (part.partNumber !== index + 1 || !Number.isInteger(part.sizeBytes) ||
        part.sizeBytes <= 0 || !part.url) {
      throw new Error("视频上传初始化失败，请重新上传");
    }
    const slice = { partNumber: part.partNumber, url: part.url, start: offset, end: offset + part.sizeBytes };
    offset += part.sizeBytes;
    return slice;
  });
  if (offset !== fileSize) throw new Error("视频上传初始化失败，请重新上传");
  return planned;
}

function putPartDirect(
  url: string,
  body: Blob,
  contentType: string,
  onLoaded: (loadedBytes: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    // No withCredentials: the presigned URL is the credential. The ETag
    // response header is readable because the bucket CORS exposes it.
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onLoaded(event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag");
        if (etag) resolve(etag);
        else reject(new Error("视频上传失败，请稍后重试"));
      } else {
        reject(new Error("视频上传失败，请稍后重试"));
      }
    };
    xhr.onerror = () => reject(new Error("视频上传连接失败，请检查网络后重试"));
    xhr.onabort = () => reject(new Error("视频上传已中断，请重新上传"));
    xhr.send(body);
  });
}

/**
 * Upload one video untouched, browser-direct to R2: init declares the
 * metadata + thumbnail frame and returns presigned per-part PUT URLs, the
 * parts go straight to R2 (progress aggregated across parts, one retry
 * per part), then complete reports the ETags and the server verifies the
 * stored size before writing metadata. Any failure aborts the multipart
 * upload server-side so no parts linger. No base64, no transcoding, and
 * no video byte passes through Render.
 */
export async function processAndUploadVideo(
  file: File,
  input: { babyId: string; selectedDate: string; timeZone: string },
  onProgress?: (progress: UploadProgress) => void,
): Promise<UploadedPhotoResult> {
  const contentType = videoContentType(file);
  if (!contentType) throw new Error("不支持这种视频格式，请选择 MP4、MOV 或 WebM 视频");
  if (file.size <= 0) throw new Error("这个视频是空文件，请换一个试试");
  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error("视频太大了，单个视频不能超过 500MB，请截短或压缩后再上传");
  }
  const assigned = assignVideoDate({
    lastModified: file.lastModified,
    selectedDate: input.selectedDate,
    timeZone: input.timeZone,
  });
  const probed = await probeVideo(file);
  const init = await requestJson<{ uploadId: string; parts: VideoUploadPart[] }>(
    "/api/photos/video/init",
    {
      method: "POST",
      body: JSON.stringify({
        babyId: input.babyId,
        localDate: assigned.localDate,
        takenAt: assigned.takenAt,
        width: probed.width,
        height: probed.height,
        durationMs: probed.durationMs,
        contentType,
        sizeBytes: file.size,
        thumbnail: { contentType: "image/jpeg", dataBase64: await blobToBase64(probed.thumbnail.blob) },
      }),
    },
  );
  try {
    const planned = planVideoParts(file.size, init.parts ?? []);
    const completed: Array<{ partNumber: number; etag: string }> = [];
    let completedBytes = 0;
    for (const part of planned) {
      const body = file.slice(part.start, part.end);
      const report = (loaded: number) =>
        onProgress?.({ loadedBytes: completedBytes + loaded, totalBytes: file.size });
      let etag: string;
      try {
        etag = await putPartDirect(part.url, body, contentType, report);
      } catch {
        // One retry per part: a dropped connection should not kill a
        // 500 MB upload that is otherwise nearly done.
        etag = await putPartDirect(part.url, body, contentType, report);
      }
      completed.push({ partNumber: part.partNumber, etag });
      completedBytes = part.end;
      onProgress?.({ loadedBytes: completedBytes, totalBytes: file.size });
    }
    const photo = await requestJson<PhotoMetadata>(
      `/api/photos/video/${encodeURIComponent(init.uploadId)}/complete`,
      { method: "POST", body: JSON.stringify({ parts: completed }) },
    );
    return { photo, assigned };
  } catch (error) {
    // Best effort: tell the server to abort the multipart upload so the
    // already-uploaded parts do not linger in R2.
    await requestJson(`/api/photos/video/${encodeURIComponent(init.uploadId)}/abort`, {
      method: "POST",
      body: JSON.stringify({}),
    }).catch(() => undefined);
    throw error;
  }
}

/** Upload one picked file, dispatching on photo vs video. */
export async function processAndUploadMedia(
  file: File,
  input: { babyId: string; selectedDate: string; timeZone: string },
  onProgress?: (progress: UploadProgress) => void,
): Promise<UploadedPhotoResult> {
  if (file.type.startsWith("video/") || videoContentType(file)) {
    return processAndUploadVideo(file, input, onProgress);
  }
  if (file.type.startsWith("image/")) return processAndUploadPhoto(file, input);
  throw new Error("只能上传照片或视频文件");
}

/**
 * Baby merge/delete happens in the synced snapshot, photo cleanup on the
 * server. If the second step fails (offline, storage down), remember it and
 * retry on next load instead of orphaning the photos under a removed baby.
 */
export interface PendingPhotoCleanup {
  username: string | null;
  type: "delete-baby" | "merge-baby";
  sourceBabyId: string;
  targetBabyId?: string;
}

const PENDING_KEY = "baby-care-pending-photo-cleanup";

export function readPendingPhotoCleanups(): PendingPhotoCleanup[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(PENDING_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PendingPhotoCleanup =>
      Boolean(item) && typeof item === "object" &&
      ((item as PendingPhotoCleanup).type === "delete-baby" || (item as PendingPhotoCleanup).type === "merge-baby") &&
      typeof (item as PendingPhotoCleanup).sourceBabyId === "string");
  } catch {
    return [];
  }
}

function writePendingPhotoCleanups(items: PendingPhotoCleanup[]): void {
  try {
    if (items.length) window.localStorage.setItem(PENDING_KEY, JSON.stringify(items));
    else window.localStorage.removeItem(PENDING_KEY);
  } catch {
    // Storage unavailable; the in-session retry below still applies.
  }
}

export function queuePendingPhotoCleanup(item: PendingPhotoCleanup): void {
  const items = readPendingPhotoCleanups();
  const exists = items.some((existing) =>
    existing.username === item.username && existing.type === item.type &&
    existing.sourceBabyId === item.sourceBabyId && existing.targetBabyId === item.targetBabyId);
  if (!exists) writePendingPhotoCleanups([...items, item]);
}

export async function processPendingPhotoCleanups(username: string | null): Promise<number> {
  const items = readPendingPhotoCleanups();
  const remaining: PendingPhotoCleanup[] = [];
  let completed = 0;
  for (const item of items) {
    if (item.username !== username) {
      remaining.push(item);
      continue;
    }
    try {
      if (item.type === "delete-baby") await deleteBabyPhotos(item.sourceBabyId);
      else if (item.targetBabyId) await mergeBabyPhotos(item.sourceBabyId, item.targetBabyId);
      completed += 1;
    } catch {
      remaining.push(item);
    }
  }
  writePendingPhotoCleanups(remaining);
  return completed;
}
