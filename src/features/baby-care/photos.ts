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
  source: "exif" | "selected";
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

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: "include",
      headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    });
  } catch {
    throw new Error("照片服务连接失败，请检查网络后重试");
  }
  const payload = await response.json().catch(() => null) as { error?: string } | T | null;
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
      ? payload.error
      : "照片操作失败，请稍后重试";
    throw new Error(message);
  }
  return payload as T;
}

export function fetchPhotoStatus(): Promise<PhotoStatus> {
  return requestJson<PhotoStatus>("/api/photos/status");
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

/**
 * Download stored originals as one ZIP. The session cookie is the only
 * credential, so the same account signed in on another phone/browser (or
 * the Capacitor shell) downloads the same photos.
 *
 * Same-origin (web/PWA): after a HEAD check for auth/count, hand the GET to
 * the browser's own download manager, which streams to disk — iOS Safari
 * saves it to Files and a huge archive never sits in page memory.
 * Cross-origin (Capacitor): a plain navigation would not carry the
 * cross-site session cookie, so fetch with credentials, report progress,
 * then offer the file through the share sheet / download attribute.
 */
export async function downloadPhotoArchive(
  request: PhotoArchiveRequest,
  onProgress?: (receivedBytes: number) => void,
): Promise<{ count: number; filename: string }> {
  const path = photoArchivePath(request);
  let head: Response;
  try {
    head = await fetch(`${API_BASE}${path}`, { method: "HEAD", credentials: "include" });
  } catch {
    throw new Error("照片下载连接失败，请检查网络后重试");
  }
  if (!head.ok) throw await archiveError(head);
  const count = Number(head.headers.get("X-Photo-Count") ?? 0);
  const filename = archiveFilenameFromDisposition(
    head.headers.get("Content-Disposition"),
    `baby-photos-${request.scope}.zip`,
  );

  if (!API_BASE) {
    const anchor = document.createElement("a");
    anchor.href = path;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { count, filename };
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
        chunks.push(value);
        received += value.length;
        onProgress?.(received);
      }
    }
  }
  const blob = new Blob(chunks as BlobPart[], { type: "application/zip" });
  await saveFileViaShareOrDownload(blob, filename, "application/zip");
  return { count, filename };
}

export function photoDownloadPath(id: string): string {
  return `/api/photos/${encodeURIComponent(id)}/original?download=1`;
}

/** Fallback filename from metadata, mirroring the server's dated name. */
export function photoDownloadFilename(photo: Pick<PhotoMetadata, "id" | "localDate" | "takenAt">): string {
  const time = new Date(photo.takenAt).toISOString().slice(11, 19).replace(/:/g, "");
  const suffix = photo.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "photo";
  return `${photo.localDate}_${time}_${suffix}.jpg`;
}

/**
 * Download one stored original as a JPG file (not a ZIP). Same auth and
 * save paths as the bulk archive: same-origin hands the GET to the
 * browser download manager (iOS saves to Files), Capacitor fetches with
 * the session cookie and offers the share sheet.
 */
export async function downloadPhotoOriginal(
  photo: Pick<PhotoMetadata, "id" | "localDate" | "takenAt">,
): Promise<{ filename: string }> {
  const path = photoDownloadPath(photo.id);
  let head: Response;
  try {
    head = await fetch(`${API_BASE}${path}`, { method: "HEAD", credentials: "include" });
  } catch {
    throw new Error("照片下载连接失败，请检查网络后重试");
  }
  if (!head.ok) throw await archiveError(head);
  const filename = archiveFilenameFromDisposition(
    head.headers.get("Content-Disposition"),
    photoDownloadFilename(photo),
  );

  if (!API_BASE) {
    const anchor = document.createElement("a");
    anchor.href = path;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { filename };
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      credentials: "include",
      headers: { Accept: "image/jpeg" },
    });
  } catch {
    throw new Error("照片下载连接失败，请检查网络后重试");
  }
  if (!response.ok) throw await archiveError(response);
  const blob = await response.blob();
  await saveFileViaShareOrDownload(blob, filename, "image/jpeg");
  return { filename };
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
