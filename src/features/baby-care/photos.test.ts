import { describe, expect, it } from "vitest";
import {
  archiveFilenameFromDisposition, assignPhotoDate, assignVideoDate, formatDuration, isVideo,
  parseExifDateTime, photoArchivePath, photoCountForDate, photoDownloadFilename,
  photoDownloadPath, planVideoParts, resizeDimensions, shouldBlobDownload, archiveDownloadMode, originalDownloadMode, videoContentType,
} from "./photos";

/** Build a minimal JPEG whose EXIF block carries DateTimeOriginal + offset. */
function jpegWithExif(dateTime: string, offset?: string): Uint8Array {
  const dateBytes = new TextEncoder().encode(`${dateTime}\0`);
  const offsetBytes = offset ? new TextEncoder().encode(`${offset}\0`) : new Uint8Array(0);
  const exifEntries = offset ? 2 : 1;
  const ifd0Offset = 8;
  const exifOffset = ifd0Offset + 2 + 12 + 4;
  const dataOffset = exifOffset + 2 + exifEntries * 12 + 4;
  const tiffLength = dataOffset + dateBytes.length + offsetBytes.length;
  const tiff = new Uint8Array(tiffLength);
  const view = new DataView(tiff.buffer);
  tiff.set([0x49, 0x49], 0); // little-endian
  view.setUint16(2, 42, true);
  view.setUint32(4, ifd0Offset, true);
  view.setUint16(ifd0Offset, 1, true);
  view.setUint16(ifd0Offset + 2, 0x8769, true);
  view.setUint16(ifd0Offset + 4, 4, true); // LONG
  view.setUint32(ifd0Offset + 6, 1, true);
  view.setUint32(ifd0Offset + 10, exifOffset, true);
  view.setUint16(exifOffset, exifEntries, true);
  const dateEntry = exifOffset + 2;
  view.setUint16(dateEntry, 0x9003, true);
  view.setUint16(dateEntry + 2, 2, true); // ASCII
  view.setUint32(dateEntry + 4, dateBytes.length, true);
  view.setUint32(dateEntry + 8, dataOffset, true);
  if (offset) {
    const offsetEntry = dateEntry + 12;
    view.setUint16(offsetEntry, 0x9011, true);
    view.setUint16(offsetEntry + 2, 2, true);
    view.setUint32(offsetEntry + 4, offsetBytes.length, true);
    view.setUint32(offsetEntry + 8, dataOffset + dateBytes.length, true);
  }
  tiff.set(dateBytes, dataOffset);
  tiff.set(offsetBytes, dataOffset + dateBytes.length);

  const segmentLength = 2 + 6 + tiff.length;
  const jpeg = new Uint8Array(2 + 2 + segmentLength + 2);
  jpeg.set([0xff, 0xd8, 0xff, 0xe1], 0);
  new DataView(jpeg.buffer).setUint16(4, segmentLength, false);
  jpeg.set(new TextEncoder().encode("Exif\0\0"), 6);
  jpeg.set(tiff, 12);
  jpeg.set([0xff, 0xd9], jpeg.length - 2);
  return jpeg;
}

describe("EXIF photo dates", () => {
  it("reads DateTimeOriginal and its UTC offset", () => {
    expect(parseExifDateTime(jpegWithExif("2026:12:20 00:30:15", "+09:00"))).toEqual({
      date: "2026-12-20",
      time: "00:30",
      seconds: 15,
      offsetMinutes: 540,
    });
  });

  it("converts offset EXIF times into the family time zone for day assignment", () => {
    const exif = parseExifDateTime(jpegWithExif("2026:12:20 00:30:00", "+09:00"));
    const assigned = assignPhotoDate({ exif, selectedDate: "2026-12-25", timeZone: "Europe/Stockholm" });
    expect(assigned.source).toBe("exif");
    expect(assigned.localDate).toBe("2026-12-19");
    expect(assigned.takenAt).toBe(Date.UTC(2026, 11, 19, 15, 30, 0));
  });

  it("treats naive EXIF times as wall time in the family time zone", () => {
    const exif = parseExifDateTime(jpegWithExif("2026:12:18 23:45:30"));
    const assigned = assignPhotoDate({ exif, selectedDate: "2026-12-25", timeZone: "Europe/Stockholm" });
    expect(assigned.localDate).toBe("2026-12-18");
    expect(assigned.takenAt).toBe(Date.UTC(2026, 11, 18, 22, 45, 30));
  });

  it("falls back to the selected calendar date without EXIF", () => {
    expect(parseExifDateTime(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    const assigned = assignPhotoDate({ exif: null, selectedDate: "2026-12-17", timeZone: "Europe/Stockholm" });
    expect(assigned).toMatchObject({ localDate: "2026-12-17", source: "selected" });
  });

  it("rejects impossible EXIF dates", () => {
    expect(parseExifDateTime(jpegWithExif("2026:02:30 10:00:00"))).toBeNull();
    expect(parseExifDateTime(jpegWithExif("0000:00:00 00:00:00"))).toBeNull();
  });
});

describe("photo sizing and counts", () => {
  it("caps the long edge while preserving aspect ratio and never upscales", () => {
    expect(resizeDimensions(4032, 3024, 2048)).toEqual({ width: 2048, height: 1536 });
    expect(resizeDimensions(3024, 4032, 480)).toEqual({ width: 360, height: 480 });
    expect(resizeDimensions(800, 600, 2048)).toEqual({ width: 800, height: 600 });
  });

  it("reads positive counts for the calendar dot marker", () => {
    const counts = { "2026-12-20": 12, "2026-12-21": 0 };
    expect(photoCountForDate(counts, "2026-12-20")).toBe(12);
    expect(photoCountForDate(counts, "2026-12-21")).toBe(0);
    expect(photoCountForDate(counts, "2026-12-22")).toBe(0);
  });
});

describe("photo archive download", () => {
  it("builds scoped archive paths", () => {
    expect(photoArchivePath({ babyId: "baby 1", scope: "all" }))
      .toBe("/api/photos/archive?babyId=baby+1&scope=all");
    expect(photoArchivePath({ babyId: "b", scope: "month", month: "2026-12" }))
      .toBe("/api/photos/archive?babyId=b&scope=month&month=2026-12");
    expect(photoArchivePath({ babyId: "b", scope: "day", date: "2026-12-20" }))
      .toBe("/api/photos/archive?babyId=b&scope=day&date=2026-12-20");
  });

  it("builds single-photo download path and dated filename", () => {
    expect(photoDownloadPath("photo 1")).toBe("/api/photos/photo%201/original?download=1");
    expect(photoDownloadFilename({
      id: "abc-def", localDate: "2026-12-20", takenAt: Date.UTC(2026, 11, 20, 1, 2, 3),
    })).toBe("2026-12-20_010203_abcdef.jpg");
  });

  it("reads a safe filename from Content-Disposition", () => {
    expect(archiveFilenameFromDisposition('attachment; filename="baby-photos-all.zip"', "fallback.zip"))
      .toBe("baby-photos-all.zip");
    expect(archiveFilenameFromDisposition('attachment; filename="../evil.zip"', "fallback.zip"))
      .toBe("fallback.zip");
    expect(archiveFilenameFromDisposition(null, "fallback.zip")).toBe("fallback.zip");
  });
});

describe("videos", () => {
  it("assigns by file lastModified in the family time zone, else the selected date", () => {
    const takenAt = Date.UTC(2026, 11, 19, 23, 30, 0); // 2026-12-20 00:30 Stockholm
    const assigned = assignVideoDate({
      lastModified: takenAt, selectedDate: "2026-12-25", timeZone: "Europe/Stockholm",
      now: Date.UTC(2026, 11, 26),
    });
    expect(assigned).toEqual({ localDate: "2026-12-20", takenAt, source: "file" });
    const fallback = assignVideoDate({
      lastModified: 0, selectedDate: "2026-12-25", timeZone: "Europe/Stockholm",
      now: Date.UTC(2026, 11, 26),
    });
    expect(fallback).toMatchObject({ localDate: "2026-12-25", source: "selected" });
    const future = assignVideoDate({
      lastModified: Date.UTC(2027, 5, 1), selectedDate: "2026-12-25", timeZone: "Europe/Stockholm",
      now: Date.UTC(2026, 11, 26),
    });
    expect(future.source).toBe("selected");
  });

  it("detects container type from MIME or extension and rejects others", () => {
    expect(videoContentType({ name: "IMG_0001.MOV", type: "video/quicktime" })).toBe("video/quicktime");
    expect(videoContentType({ name: "clip.mov", type: "" })).toBe("video/quicktime");
    expect(videoContentType({ name: "clip.webm", type: "" })).toBe("video/webm");
    expect(videoContentType({ name: "clip.mkv", type: "video/x-matroska" })).toBeNull();
    expect(videoContentType({ name: "photo.jpg", type: "image/jpeg" })).toBeNull();
  });

  it("formats durations and names video downloads with the right extension", () => {
    expect(formatDuration(12_500)).toBe("0:13");
    expect(formatDuration(125_000)).toBe("2:05");
    expect(formatDuration(3_725_000)).toBe("1:02:05");
    expect(formatDuration(null)).toBe("");
    expect(isVideo({ mediaType: "video" })).toBe(true);
    expect(isVideo({})).toBe(false);
    expect(photoDownloadFilename({
      id: "abc-def", localDate: "2026-12-20", takenAt: Date.UTC(2026, 11, 20, 1, 2, 3),
      mediaType: "video", contentType: "video/quicktime",
    })).toBe("2026-12-20_010203_abcdef.mov");
  });

  it("plans direct-upload part slices and rejects plans that do not add up", () => {
    const parts = [
      { partNumber: 2, sizeBytes: 4, url: "https://r2.test/2" },
      { partNumber: 1, sizeBytes: 4, url: "https://r2.test/1" },
      { partNumber: 3, sizeBytes: 3, url: "https://r2.test/3" },
    ];
    expect(planVideoParts(11, parts)).toEqual([
      { partNumber: 1, url: "https://r2.test/1", start: 0, end: 4 },
      { partNumber: 2, url: "https://r2.test/2", start: 4, end: 8 },
      { partNumber: 3, url: "https://r2.test/3", start: 8, end: 11 },
    ]);
    expect(() => planVideoParts(12, parts)).toThrow("初始化失败");
    expect(() => planVideoParts(11, [])).toThrow("初始化失败");
    expect(() => planVideoParts(11, [{ partNumber: 2, sizeBytes: 11, url: "https://r2.test/2" }]))
      .toThrow("初始化失败");
  });

  it("downloads via blob up to 200MB and direct anchor above it", () => {
    expect(shouldBlobDownload(200 * 1024 * 1024)).toBe(true);
    expect(shouldBlobDownload(200 * 1024 * 1024 + 1)).toBe(false);
    expect(shouldBlobDownload(3_000_000)).toBe(true);
  });

  it("never navigates the app page for ZIP archives", () => {
    const mb = 1024 * 1024;
    // Small archive (the reported ~1 MB day ZIP): blob + share sheet.
    expect(archiveDownloadMode(1 * mb, true)).toBe("blob");
    expect(archiveDownloadMode(200 * mb, true)).toBe("blob");
    // Large archive on iOS (share sheet exists): refuse with guidance
    // instead of anchor navigation into the no-back preview page.
    expect(archiveDownloadMode(201 * mb, true)).toBe("too-large");
    expect(archiveDownloadMode(2 * 1024 * mb, true)).toBe("too-large");
    // Large archive on desktop (no share sheet): anchor streams to disk.
    expect(archiveDownloadMode(201 * mb, false)).toBe("anchor");
    expect(archiveDownloadMode(1 * mb, false)).toBe("blob");
    // Unknown size from an older server: blob with a streaming cap.
    expect(archiveDownloadMode(null, true)).toBe("blob");
    expect(archiveDownloadMode(null, false)).toBe("blob");
  });

  it("opens oversized single originals externally, never in-page", () => {
    const mb = 1024 * 1024;
    expect(originalDownloadMode(3 * mb)).toBe("blob");
    expect(originalDownloadMode(200 * mb)).toBe("blob");
    expect(originalDownloadMode(201 * mb)).toBe("external");
  });
});
