import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createD1PhotoMetadataStore, createLocalPhotoMetadataStore,
  createMemoryPhotoMetadataStore, createPhotoService, createR2Client, createZipWriter,
  crc32, parseJpegDimensions, parseRangeHeader, photoArchiveEntryName, photoConfigFromEnv,
  photoDownloadFilename, publicPhoto, validatePhotoUpload, validateVideoInit, PHOTO_LIMITS,
} from "./photos.mjs";

function jpeg(width, height) {
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff; app0[1] = 0xe0; app0.writeUInt16BE(16, 2);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

function imagePayload(buffer) {
  return { contentType: "image/jpeg", dataBase64: buffer.toString("base64") };
}

function uploadInput(overrides = {}) {
  const original = jpeg(1600, 1200);
  const thumbnail = jpeg(480, 360);
  return {
    babyId: "baby-1",
    localDate: "2026-12-20",
    takenAt: Date.UTC(2026, 11, 20, 10, 0, 0),
    width: 1600,
    height: 1200,
    original: imagePayload(original),
    thumbnail: imagePayload(thumbnail),
    ...overrides,
  };
}

function account(id = "account-a") {
  return {
    id,
    snapshot: {
      babies: [{ id: "baby-1", archivedAt: null }, { id: "baby-2", archivedAt: null }],
    },
  };
}

function fakeObjectStore() {
  const objects = new Map();
  const multiparts = new Map();
  let multipartSequence = 0;
  return {
    objects,
    multiparts,
    async put(key, body, contentType) { objects.set(key, { body, contentType }); },
    async get(key) { return objects.get(key) ?? null; },
    async getStream(key, { range = null } = {}) {
      const object = objects.get(key);
      if (!object) return null;
      let body = object.body;
      let status = 200;
      let contentRange = null;
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        const start = Number(match[1]);
        const end = Number(match[2]);
        if (start >= object.body.length) return { status: 416, body: null };
        body = object.body.subarray(start, end + 1);
        status = 206;
        contentRange = `bytes ${start}-${end}/${object.body.length}`;
      }
      // Yield in small slices so tests prove nothing is buffered whole.
      async function* chunks() {
        for (let index = 0; index < body.length; index += 3) yield body.subarray(index, index + 3);
      }
      return { status, body: chunks(), contentType: object.contentType, contentLength: body.length, contentRange };
    },
    async delete(key) { objects.delete(key); },
    async head(key) {
      const object = objects.get(key);
      return object ? { contentLength: object.body.length, contentType: object.contentType } : null;
    },
    presign(method, key, { expiresSeconds = 3600, query = {} } = {}) {
      const params = new URLSearchParams({
        method, key, expires: String(expiresSeconds),
        ...Object.fromEntries(Object.entries(query).map(([name, value]) => [name, String(value)])),
      });
      return `https://r2.test/presigned?${params}`;
    },
    async createMultipart(key, contentType) {
      const uploadId = `mp-${++multipartSequence}`;
      multiparts.set(uploadId, { key, contentType, parts: new Map(), aborted: false });
      return uploadId;
    },
    async uploadPart(key, uploadId, partNumber, body) {
      const upload = multiparts.get(uploadId);
      if (!upload || upload.key !== key) throw new Error("no such multipart");
      upload.parts.set(partNumber, Buffer.from(body));
      return `"etag-${partNumber}"`;
    },
    async completeMultipart(key, uploadId, parts) {
      const upload = multiparts.get(uploadId);
      if (!upload || upload.key !== key) throw new Error("no such multipart");
      const body = Buffer.concat(parts.map((part) => upload.parts.get(part.partNumber)));
      objects.set(key, { body, contentType: upload.contentType });
      multiparts.delete(uploadId);
    },
    async abortMultipart(key, uploadId) {
      const upload = multiparts.get(uploadId);
      if (upload) upload.aborted = true;
      multiparts.delete(uploadId);
    },
  };
}

function videoInitInput(overrides = {}) {
  return {
    babyId: "baby-1",
    localDate: "2026-12-20",
    takenAt: Date.UTC(2026, 11, 20, 10, 0, 0),
    width: 1920,
    height: 1080,
    durationMs: 12_500,
    contentType: "video/quicktime",
    sizeBytes: 11,
    thumbnail: imagePayload(jpeg(480, 270)),
    ...overrides,
  };
}

/**
 * Simulate the browser: PUT each part straight to the (fake) presigned URL
 * target, collect ETags, then call complete. Returns the stored video.
 */
async function uploadVideoDirect(service, objectStore, owner, init, bytes) {
  const completed = [];
  let offset = 0;
  for (const part of init.parts) {
    const url = new URL(part.url);
    const slice = bytes.subarray(offset, offset + part.sizeBytes);
    offset += part.sizeBytes;
    const etag = await objectStore.uploadPart(
      url.searchParams.get("key"), url.searchParams.get("uploadId"), part.partNumber, slice,
    );
    completed.push({ partNumber: part.partNumber, etag });
  }
  expect(offset).toBe(bytes.length);
  return service.completeVideoUpload(owner, init.uploadId, { parts: completed });
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("photo configuration", () => {
  it("disables photos gracefully when R2 is absent or partial", () => {
    expect(photoConfigFromEnv({})).toMatchObject({ enabled: false });
    const partial = photoConfigFromEnv({ R2_ACCOUNT_ID: "acct", R2_BUCKET: "baby-photos" });
    expect(partial.enabled).toBe(false);
    expect(partial.missing).toEqual(["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]);
    expect(partial.reason).toContain("R2_ACCESS_KEY_ID");
  });

  it("rejects malformed account/bucket without echoing secrets", () => {
    const result = photoConfigFromEnv({
      R2_ACCOUNT_ID: "bad/account",
      R2_ACCESS_KEY_ID: "access",
      R2_SECRET_ACCESS_KEY: "super-secret-value",
      R2_BUCKET: "Bad Bucket",
    });
    expect(result.enabled).toBe(false);
    expect(result.invalid).toEqual(["R2_ACCOUNT_ID", "R2_BUCKET"]);
    expect(result.reason).not.toContain("super-secret-value");
  });

  it("accepts a complete configuration", () => {
    const result = photoConfigFromEnv({
      R2_ACCOUNT_ID: "abc123",
      R2_ACCESS_KEY_ID: "access",
      R2_SECRET_ACCESS_KEY: "secret",
      R2_BUCKET: "baby-photos",
    });
    expect(result.enabled).toBe(true);
    expect(result.config.bucket).toBe("baby-photos");
  });
});

describe("R2 S3 client", () => {
  it("signs requests for the private bucket and treats missing objects as null", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (init.method === "GET") return { ok: false, status: 404, headers: new Headers() };
      return { ok: true, status: 200, headers: new Headers() };
    });
    const client = createR2Client({
      accountId: "abc123",
      accessKeyId: "access-key",
      secretAccessKey: "secret-key",
      bucket: "baby-photos",
      fetchImpl,
      clock: () => new Date("2026-12-20T10:00:00Z"),
    });
    await client.put("accounts/a/photo original.jpg", Buffer.from("jpeg"), "image/jpeg");
    expect(calls[0].url).toBe("https://abc123.r2.cloudflarestorage.com/baby-photos/accounts/a/photo%20original.jpg");
    expect(calls[0].init.headers.Authorization).toContain("Credential=access-key/20261220/auto/s3/aws4_request");
    expect(calls[0].init.headers.Authorization).toContain("SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date");
    expect(calls[0].init.headers.Authorization).not.toContain("secret-key");
    await expect(client.get("missing.jpg")).resolves.toBeNull();
    await client.delete("missing.jpg");
  });
});

describe("photo upload validation", () => {
  it("parses JPEG dimensions and rejects non-JPEG bytes", () => {
    expect(parseJpegDimensions(jpeg(800, 600))).toEqual({ width: 800, height: 600 });
    expect(parseJpegDimensions(Buffer.from("not a jpeg"))).toBeNull();
  });

  it("accepts a valid compressed photo for the account's own baby", () => {
    const validated = validatePhotoUpload(uploadInput(), account(), Date.UTC(2026, 11, 20, 12));
    expect(validated).toMatchObject({ babyId: "baby-1", width: 1600, height: 1200, thumbnailWidth: 480 });
  });

  it("rejects another baby, fake images, oversized dimensions and mismatched thumbnails", () => {
    const now = Date.UTC(2026, 11, 20, 12);
    expect(() => validatePhotoUpload(uploadInput({ babyId: "someone-else" }), account(), now))
      .toThrow("找不到这个宝宝");
    expect(() => validatePhotoUpload(uploadInput({
      original: { contentType: "image/jpeg", dataBase64: Buffer.from("hello").toString("base64") },
    }), account(), now)).toThrow("不是有效的 JPEG");
    expect(() => validatePhotoUpload(uploadInput({
      width: 3000, height: 1200, original: imagePayload(jpeg(3000, 1200)),
    }), account(), now)).toThrow("尺寸过大");
    expect(() => validatePhotoUpload(uploadInput({
      thumbnail: imagePayload(jpeg(480, 480)),
    }), account(), now)).toThrow("缩略图与照片不一致");
    expect(() => validatePhotoUpload(uploadInput({ localDate: "2026-02-30" }), account(), now))
      .toThrow("日期无效");
  });
});

describe("photo service", () => {
  it("uploads, lists, counts, serves and deletes with account isolation", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    let sequence = 0;
    const service = createPhotoService({
      objectStore,
      metadataStore,
      idFactory: () => `photo-${++sequence}`,
      clock: () => Date.UTC(2026, 11, 20, 12),
    });
    const owner = account("account-a");
    const other = account("account-b");
    const first = await service.upload(owner, uploadInput());
    await service.upload(owner, uploadInput({ localDate: "2026-12-19", takenAt: Date.UTC(2026, 11, 19, 9) }));
    expect(first).not.toHaveProperty("originalKey");
    expect(objectStore.objects.size).toBe(4);
    await expect(service.list(owner, { babyId: "baby-1", date: "2026-12-20" }))
      .resolves.toEqual([expect.objectContaining({ id: "photo-1" })]);
    await expect(service.counts(owner, { babyId: "baby-1", from: "2026-12-14", to: "2026-12-20" }))
      .resolves.toEqual({ "2026-12-19": 1, "2026-12-20": 1 });
    // Same baby id in another account must not see or touch the photo.
    await expect(service.list(other, { babyId: "baby-1", date: "2026-12-20" })).resolves.toEqual([]);
    await expect(service.getImage(other, "photo-1", "thumbnail")).rejects.toThrow("照片不存在");
    await expect(service.deletePhoto(other, "photo-1")).rejects.toThrow("照片不存在");
    const image = await service.getImage(owner, "photo-1", "original");
    expect(image.contentType).toBe("image/jpeg");
    expect(image.body.length).toBeGreaterThan(0);
    await service.deletePhoto(owner, "photo-1");
    expect(objectStore.objects.size).toBe(2);
    await expect(service.list(owner, { babyId: "baby-1", date: "2026-12-20" })).resolves.toEqual([]);
  });

  it("rolls back stored binaries when metadata insertion fails", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    metadataStore.insert = async () => { throw new Error("db down"); };
    const service = createPhotoService({ objectStore, metadataStore, idFactory: () => "photo-x" });
    await expect(service.upload(account(), uploadInput())).rejects.toThrow("db down");
    expect(objectStore.objects.size).toBe(0);
  });

  it("moves photos on baby merge and removes them on baby/account deletion", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    let sequence = 0;
    const service = createPhotoService({
      objectStore, metadataStore, idFactory: () => `photo-${++sequence}`,
    });
    const owner = account();
    await service.upload(owner, uploadInput());
    await service.upload(owner, uploadInput({ babyId: "baby-2" }));
    await expect(service.mergeBabyPhotos(owner, "baby-1", "baby-2")).resolves.toEqual({ ok: true, moved: 1 });
    await expect(service.list(owner, { babyId: "baby-2", date: "2026-12-20" }))
      .resolves.toHaveLength(2);
    await expect(service.deleteBabyPhotos(owner, "baby-2")).resolves.toEqual({ ok: true, deleted: 2 });
    expect(objectStore.objects.size).toBe(0);
    await service.upload(owner, uploadInput());
    await expect(service.deleteAccountPhotos(owner)).resolves.toEqual({ ok: true, deleted: 1 });
    expect(objectStore.objects.size).toBe(0);
    expect(metadataStore.dump()).toEqual([]);
  });
  it("streams scoped ZIP archives of originals with account isolation", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    let sequence = 0;
    const service = createPhotoService({
      objectStore, metadataStore, idFactory: () => `photo-${++sequence}`,
    });
    const owner = account("account-a");
    const other = account("account-b");
    await service.upload(owner, uploadInput());
    await service.upload(owner, uploadInput({ localDate: "2026-11-30", takenAt: Date.UTC(2026, 10, 30, 9) }));
    await service.upload(other, uploadInput());

    // Month scope only includes that month; another account gets nothing.
    const december = await service.prepareArchive(owner, { babyId: "baby-1", scope: "month", month: "2026-12" });
    expect(december).toMatchObject({ count: 1, filename: "baby-photos-2026-12.zip" });
    await expect(service.prepareArchive(other, { babyId: "baby-1", scope: "month", month: "2026-11" }))
      .rejects.toThrow("还没有照片");
    await expect(service.prepareArchive(owner, { babyId: "baby-1", scope: "month", month: "2026-13" }))
      .rejects.toThrow("月份无效");

    const all = await service.prepareArchive(owner, { babyId: "baby-1", scope: "all" });
    expect(all.count).toBe(2);
    const chunks = [];
    const result = await service.streamArchive(all, async (chunk) => { chunks.push(chunk); });
    expect(result).toMatchObject({ written: 2, skipped: 0 });
    const zip = Buffer.concat(chunks);
    expect(result.bytes).toBe(zip.length);
    // Local header, central directory and end record signatures.
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.readUInt32LE(zip.length - 22)).toBe(0x06054b50);
    expect(zip.readUInt16LE(zip.length - 22 + 10)).toBe(2);
    const text = zip.toString("latin1");
    expect(text).toContain("2026-11-30/2026-11-30_090000_photo2.jpg");
    expect(text).toContain("2026-12-20/2026-12-20_100000_photo1.jpg");
    // Entries stream with data descriptors: local CRC is zero, the real
    // CRC sits in the descriptor/central directory.
    const original = jpeg(1600, 1200);
    expect(zip.readUInt32LE(14)).toBe(0);
    expect(text).toContain("2026-11-30/2026-11-30_090000_photo2.jpg");
    const centralAt = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(zip.readUInt32LE(centralAt + 16)).toBe(crc32(original));
    expect(photoArchiveEntryName({ id: "abc-def", localDate: "2026-12-20", takenAt: Date.UTC(2026, 11, 20, 1, 2, 3) }))
      .toBe("2026-12-20/2026-12-20_010203_abcdef.jpg");
  });

  it("names single-photo downloads with date and time", () => {
    expect(photoDownloadFilename({ id: "abc-def", localDate: "2026-12-20", takenAt: Date.UTC(2026, 11, 20, 1, 2, 3) }))
      .toBe("2026-12-20_010203_abcdef.jpg");
  });

  it("notes missing objects inside the archive instead of aborting", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    const service = createPhotoService({ objectStore, metadataStore, idFactory: () => "photo-1" });
    const owner = account();
    await service.upload(owner, uploadInput());
    objectStore.objects.clear();
    const prepared = await service.prepareArchive(owner, { babyId: "baby-1", scope: "day", date: "2026-12-20" });
    const chunks = [];
    const result = await service.streamArchive(prepared, async (chunk) => { chunks.push(chunk); });
    expect(result).toMatchObject({ written: 0, skipped: 1 });
    expect(Buffer.concat(chunks).toString("utf8")).toContain("missing-photos.txt");
  });

});

describe("photo metadata stores", () => {
  it("creates a dedicated D1 table and maps count rows", async () => {
    const calls = [];
    const d1Store = {
      query: vi.fn(async (sql, params = []) => {
        calls.push({ sql, params });
        if (sql.includes("GROUP BY")) return [{ date: "2026-12-20", count: 3 }];
        if (sql.startsWith("PRAGMA")) {
          // Pre-video table: no media columns yet.
          return ["id", "account_id", "baby_id", "local_date", "taken_at", "created_at",
            "width", "height", "size_bytes", "thumbnail_width", "thumbnail_height",
            "thumbnail_size_bytes", "original_key", "thumbnail_key"].map((name) => ({ name }));
        }
        return [];
      }),
    };
    const store = createD1PhotoMetadataStore(d1Store);
    await store.initialize();
    expect(calls[0].sql).toContain("CREATE TABLE IF NOT EXISTS baby_care_photos");
    expect(calls[0].sql).toContain("media_type TEXT NOT NULL DEFAULT 'photo'");
    const alters = calls.filter((call) => call.sql.startsWith("ALTER TABLE"));
    expect(alters.map((call) => call.sql)).toEqual([
      "ALTER TABLE baby_care_photos ADD COLUMN media_type TEXT NOT NULL DEFAULT 'photo'",
      "ALTER TABLE baby_care_photos ADD COLUMN content_type TEXT NOT NULL DEFAULT 'image/jpeg'",
      "ALTER TABLE baby_care_photos ADD COLUMN duration_ms INTEGER",
    ]);
    expect(calls.at(-1).sql).toContain("CREATE INDEX IF NOT EXISTS");
    await expect(store.counts({ accountId: "a", babyId: "b", from: "2026-12-01", to: "2026-12-31" }))
      .resolves.toEqual([{ date: "2026-12-20", count: 3 }]);
    const countCall = calls.at(-1);
    expect(countCall.sql).toContain("account_id = ? AND baby_id = ?");
    expect(countCall.params).toEqual(["a", "b", "2026-12-01", "2026-12-31"]);
  });

  it("persists local metadata atomically for development", async () => {
    const directory = await mkdtemp(join(tmpdir(), "baby-care-photos-"));
    const file = join(directory, "photos.json");
    const store = createLocalPhotoMetadataStore(file);
    await store.initialize();
    await store.insert({
      id: "p1", accountId: "a", babyId: "b", localDate: "2026-12-20",
      takenAt: 1, createdAt: 2, width: 10, height: 10, sizeBytes: 3,
      thumbnailWidth: 5, thumbnailHeight: 5, thumbnailSizeBytes: 2,
      originalKey: "o", thumbnailKey: "t",
    });
    const reopened = createLocalPhotoMetadataStore(file);
    await expect(reopened.get("a", "p1")).resolves.toMatchObject({ id: "p1" });
    await expect(reopened.get("other", "p1")).resolves.toBeNull();
    expect(JSON.parse(await readFile(file, "utf8"))).toHaveLength(1);
  });
});

describe("video upload", () => {
  it("validates init declarations: type whitelist, 500MB cap, baby ownership, thumbnail", () => {
    const now = Date.UTC(2026, 11, 20, 12);
    expect(validateVideoInit(videoInitInput(), account(), now))
      .toMatchObject({ contentType: "video/quicktime", sizeBytes: 11, durationMs: 12_500 });
    expect(() => validateVideoInit(videoInitInput({ contentType: "video/x-matroska" }), account(), now))
      .toThrow("不支持这种视频格式");
    expect(() => validateVideoInit(videoInitInput({ sizeBytes: PHOTO_LIMITS.maxVideoBytes + 1 }), account(), now))
      .toThrow("单个视频不能超过 500MB");
    expect(() => validateVideoInit(videoInitInput({ babyId: "someone-else" }), account(), now))
      .toThrow("找不到这个宝宝");
    expect(() => validateVideoInit(videoInitInput({ thumbnail: imagePayload(jpeg(270, 480)) }), account(), now))
      .toThrow("缩略图与视频不一致");
    expect(() => validateVideoInit(videoInitInput({ durationMs: 0 }), account(), now))
      .toThrow("时长无效");
  });

  it("inits presigned parts, completes direct uploads and stores metadata + thumbnail", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    const service = createPhotoService({
      objectStore, metadataStore, idFactory: () => "video-1", videoPartBytes: 4,
      clock: () => Date.UTC(2026, 11, 20, 12),
    });
    const owner = account();
    const init = await service.initVideoUpload(owner, videoInitInput());
    expect(init.uploadId).toBe("video-1");
    expect(init.maxBytes).toBe(PHOTO_LIMITS.maxVideoBytes);
    expect(init.partSizeBytes).toBe(4);
    expect(init.partCount).toBe(3);
    expect(init.parts.map((part) => part.sizeBytes)).toEqual([4, 4, 3]);
    for (const part of init.parts) {
      const url = new URL(part.url);
      expect(url.searchParams.get("method")).toBe("PUT");
      expect(url.searchParams.get("partNumber")).toBe(String(part.partNumber));
      expect(url.searchParams.get("uploadId")).toBeTruthy();
      expect(url.searchParams.get("expires")).toBe("7200");
    }
    // Nothing stored before complete: no object, no metadata row.
    expect(objectStore.objects.size).toBe(0);
    expect(metadataStore.dump()).toEqual([]);
    const video = await uploadVideoDirect(service, objectStore, owner, init, Buffer.from("hello world"));
    expect(video).toMatchObject({
      id: "video-1", mediaType: "video", contentType: "video/quicktime",
      durationMs: 12_500, sizeBytes: 11, width: 1920, height: 1080,
    });
    const original = [...objectStore.objects.entries()].find(([key]) => key.endsWith("original.mov"));
    expect(original[1].body.toString()).toBe("hello world");
    expect([...objectStore.objects.keys()].some((key) => key.endsWith("thumbnail.jpg"))).toBe(true);
    await expect(service.list(owner, { babyId: "baby-1", date: "2026-12-20" }))
      .resolves.toEqual([expect.objectContaining({ id: "video-1", mediaType: "video" })]);
    // Pending declaration is consumed: complete/abort cannot reuse it.
    await expect(service.completeVideoUpload(owner, init.uploadId, { parts: [] }))
      .rejects.toThrow("已过期");
    await expect(service.abortVideoUpload(owner, init.uploadId)).rejects.toThrow("已过期");
  });

  it("rejects bad part lists and another account without storing anything", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    const service = createPhotoService({ objectStore, metadataStore, idFactory: () => "video-2", videoPartBytes: 4 });
    const owner = account("account-a");
    const init = await service.initVideoUpload(owner, videoInitInput());
    await expect(service.completeVideoUpload(account("account-b"), init.uploadId, { parts: [] }))
      .rejects.toThrow("已过期");
    await expect(service.abortVideoUpload(account("account-b"), init.uploadId))
      .rejects.toThrow("已过期");
    // Wrong count, duplicate part, missing etag: pending survives for retry.
    await expect(service.completeVideoUpload(owner, init.uploadId, {
      parts: [{ partNumber: 1, etag: '"a"' }],
    })).rejects.toThrow("分片不完整");
    await expect(service.completeVideoUpload(owner, init.uploadId, {
      parts: [
        { partNumber: 1, etag: '"a"' }, { partNumber: 1, etag: '"b"' }, { partNumber: 3, etag: '"c"' },
      ],
    })).rejects.toThrow("分片不完整");
    await expect(service.completeVideoUpload(owner, init.uploadId, {
      parts: [
        { partNumber: 1, etag: '"a"' }, { partNumber: 2, etag: "" }, { partNumber: 3, etag: '"c"' },
      ],
    })).rejects.toThrow("分片不完整");
    expect(objectStore.objects.size).toBe(0);
    expect(metadataStore.dump()).toEqual([]);
    // Still completable after the rejected attempts.
    const video = await uploadVideoDirect(service, objectStore, owner, init, Buffer.from("hello world"));
    expect(video.id).toBe("video-2");
  });

  it("aborts cleanly and rolls back when completion or metadata fails", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    let sequence = 0;
    const service = createPhotoService({
      objectStore, metadataStore, idFactory: () => `video-${++sequence}`, videoPartBytes: 4,
    });
    const owner = account();

    // Explicit abort after parts were uploaded: multipart gone, nothing stored.
    const init = await service.initVideoUpload(owner, videoInitInput());
    for (const part of init.parts) {
      const url = new URL(part.url);
      await objectStore.uploadPart(url.searchParams.get("key"), url.searchParams.get("uploadId"), part.partNumber, Buffer.alloc(part.sizeBytes));
    }
    await expect(service.abortVideoUpload(owner, init.uploadId)).resolves.toMatchObject({ ok: true });
    expect(objectStore.multiparts.size).toBe(0);
    expect(objectStore.objects.size).toBe(0);
    expect(metadataStore.dump()).toEqual([]);

    // Stored size differs from the declaration (short parts): complete
    // deletes the object and writes no metadata.
    const init2 = await service.initVideoUpload(owner, videoInitInput());
    const shortParts = [];
    for (const part of init2.parts) {
      const url = new URL(part.url);
      const etag = await objectStore.uploadPart(
        url.searchParams.get("key"), url.searchParams.get("uploadId"), part.partNumber, Buffer.from("x"),
      );
      shortParts.push({ partNumber: part.partNumber, etag });
    }
    await expect(service.completeVideoUpload(owner, init2.uploadId, { parts: shortParts }))
      .rejects.toThrow("大小与申报不一致");
    expect(objectStore.objects.size).toBe(0);
    expect(metadataStore.dump()).toEqual([]);

    // Metadata insert fails after a good complete: object + thumbnail removed.
    const failingMetadata = createMemoryPhotoMetadataStore();
    failingMetadata.insert = async () => { throw new Error("db down"); };
    const service2 = createPhotoService({
      objectStore, metadataStore: failingMetadata, idFactory: () => "video-x", videoPartBytes: 4,
    });
    const init3 = await service2.initVideoUpload(owner, videoInitInput());
    await expect(uploadVideoDirect(service2, objectStore, owner, init3, Buffer.from("hello world")))
      .rejects.toThrow("db down");
    expect(objectStore.objects.size).toBe(0);
  });

  it("deletes, merges and account-deletes videos like photos", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    const service = createPhotoService({ objectStore, metadataStore, idFactory: () => "video-9" });
    const owner = account();
    const init = await service.initVideoUpload(owner, videoInitInput());
    await uploadVideoDirect(service, objectStore, owner, init, Buffer.from("hello world"));
    await expect(service.mergeBabyPhotos(owner, "baby-1", "baby-2")).resolves.toEqual({ ok: true, moved: 1 });
    await expect(service.list(owner, { babyId: "baby-2", date: "2026-12-20" })).resolves.toHaveLength(1);
    await service.deletePhoto(owner, "video-9");
    expect(objectStore.objects.size).toBe(0);
    expect(metadataStore.dump()).toEqual([]);
  });
});

describe("range playback", () => {
  it("parses single ranges and rejects unsatisfiable ones", () => {
    expect(parseRangeHeader(null, 100)).toBeNull();
    expect(parseRangeHeader("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRangeHeader("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRangeHeader("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRangeHeader("bytes=0-999", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRangeHeader("bytes=100-", 100)).toBe("invalid");
    expect(parseRangeHeader("bytes=50-40", 100)).toBe("invalid");
    expect(parseRangeHeader("bytes=0-1,3-4", 100)).toBe("invalid");
    expect(parseRangeHeader("items=0-1", 100)).toBe("invalid");
  });

  it("issues presigned original URLs with account isolation", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    const service = createPhotoService({ objectStore, metadataStore, idFactory: () => "video-1" });
    const owner = account("account-a");
    const init = await service.initVideoUpload(owner, videoInitInput());
    await uploadVideoDirect(service, objectStore, owner, init, Buffer.from("hello world"));

    const playback = await service.getOriginalUrl(owner, "video-1");
    const playbackUrl = new URL(playback.url);
    expect(playbackUrl.searchParams.get("method")).toBe("GET");
    expect(playbackUrl.searchParams.get("expires")).toBe("3600");
    expect(playbackUrl.searchParams.get("response-content-disposition"))
      .toContain('inline; filename="2026-12-20_100000_video1.mov"');
    expect(playback.filename).toBe("2026-12-20_100000_video1.mov");

    const download = await service.getOriginalUrl(owner, "video-1", { download: true });
    expect(new URL(download.url).searchParams.get("response-content-disposition"))
      .toContain("attachment;");

    await expect(service.getOriginalUrl(account("account-b"), "video-1"))
      .rejects.toThrow("照片不存在");
    await expect(service.getOriginal(owner, "video-1"))
      .resolves.toMatchObject({ mediaType: "video", sizeBytes: 11 });
  });
});

describe("zip archives with videos", () => {
  it("names video entries with the container extension", () => {
    const base = { id: "abc-def", localDate: "2026-12-20", takenAt: Date.UTC(2026, 11, 20, 1, 2, 3) };
    expect(photoArchiveEntryName({ ...base, mediaType: "video", contentType: "video/quicktime" }))
      .toBe("2026-12-20/2026-12-20_010203_abcdef.mov");
    expect(photoDownloadFilename({ ...base, mediaType: "video", contentType: "video/webm" }))
      .toBe("2026-12-20_010203_abcdef.webm");
    expect(photoDownloadFilename({ ...base, mediaType: "photo", contentType: "image/jpeg" }))
      .toBe("2026-12-20_010203_abcdef.jpg");
    // Legacy rows without media fields still read as photos.
    expect(publicPhoto({ ...base, babyId: "b", createdAt: 1, width: 1, height: 1, sizeBytes: 1, thumbnailWidth: 1, thumbnailHeight: 1, thumbnailSizeBytes: 1 }))
      .toMatchObject({ mediaType: "photo", contentType: "image/jpeg", durationMs: null });
  });

  it("streams a video entry with a data descriptor and correct CRC", async () => {
    const chunks = [];
    const zip = createZipWriter(async (chunk) => { chunks.push(Buffer.from(chunk)); });
    const body = Buffer.from("hello world, hello zip descriptor. ".repeat(10));
    async function* source() {
      for (let index = 0; index < body.length; index += 5) yield body.subarray(index, index + 5);
    }
    await zip.addStream("2026-12-20/clip.mov", body.length, Date.UTC(2026, 11, 20), source());
    const { entries, bytes } = await zip.finish();
    expect(entries).toBe(1);
    const archive = Buffer.concat(chunks);
    expect(bytes).toBe(archive.length);
    // Local header: descriptor flag set, CRC/sizes zeroed locally.
    expect(archive.readUInt32LE(0)).toBe(0x04034b50);
    expect(archive.readUInt16LE(6) & 0x0008).toBe(0x0008);
    expect(archive.readUInt32LE(14)).toBe(0);
    const nameLength = archive.readUInt16LE(26);
    const dataStart = 30 + nameLength;
    expect(archive.subarray(dataStart, dataStart + body.length)).toEqual(body);
    const descriptorAt = dataStart + body.length;
    expect(archive.readUInt32LE(descriptorAt)).toBe(0x08074b50);
    expect(archive.readUInt32LE(descriptorAt + 4)).toBe(crc32(body));
    expect(archive.readUInt32LE(descriptorAt + 8)).toBe(body.length);
    // Central directory carries the real CRC/size and the .mov name.
    const centralAt = descriptorAt + 16;
    expect(archive.readUInt32LE(centralAt)).toBe(0x02014b50);
    expect(archive.readUInt32LE(centralAt + 16)).toBe(crc32(body));
    expect(archive.readUInt32LE(centralAt + 20)).toBe(body.length);
    expect(archive.toString("latin1")).toContain("2026-12-20/clip.mov");
    // No single write held the whole entry.
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThan(body.length);
  });

  it("includes videos in scoped archives alongside photos", async () => {
    const objectStore = fakeObjectStore();
    const metadataStore = createMemoryPhotoMetadataStore();
    let sequence = 0;
    const service = createPhotoService({ objectStore, metadataStore, idFactory: () => `media-${++sequence}` });
    const owner = account();
    await service.upload(owner, uploadInput());
    const init = await service.initVideoUpload(owner, videoInitInput());
    await uploadVideoDirect(service, objectStore, owner, init, Buffer.from("hello world"));
    const prepared = await service.prepareArchive(owner, { babyId: "baby-1", scope: "day", date: "2026-12-20" });
    expect(prepared.count).toBe(2);
    const chunks = [];
    const result = await service.streamArchive(prepared, async (chunk) => { chunks.push(Buffer.from(chunk)); });
    expect(result).toMatchObject({ written: 2, skipped: 0 });
    const text = Buffer.concat(chunks).toString("latin1");
    expect(text).toContain(".jpg");
    expect(text).toContain(".mov");
    expect(text).toContain("hello world");
  });
});

describe("R2 multipart and range requests", () => {
  it("signs multipart calls and range reads", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (url.includes("uploads=")) {
        return { ok: true, status: 200, headers: new Headers(), text: async () => "<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>" };
      }
      if (init.method === "PUT") return { ok: true, status: 200, headers: new Headers({ etag: '"abc"' }) };
      if (init.method === "POST") return { ok: true, status: 200, headers: new Headers(), text: async () => "<CompleteMultipartUploadResult/>" };
      if (init.method === "GET") {
        return {
          ok: true, status: 206,
          headers: new Headers({ "content-length": "5", "content-range": "bytes 6-10/11", "content-type": "video/quicktime" }),
          body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("world")); controller.close(); } }),
        };
      }
      return { ok: true, status: 204, headers: new Headers() };
    });
    const client = createR2Client({
      accountId: "abc123", accessKeyId: "access-key", secretAccessKey: "secret-key",
      bucket: "baby-photos", fetchImpl, clock: () => new Date("2026-12-20T10:00:00Z"),
    });
    const uploadId = await client.createMultipart("accounts/a/original.mov", "video/quicktime");
    expect(uploadId).toBe("up-1");
    expect(calls[0].url).toContain("?uploads=");
    const etag = await client.uploadPart("accounts/a/original.mov", uploadId, 1, Buffer.from("hello"));
    expect(etag).toBe('"abc"');
    expect(calls[1].url).toContain("partNumber=1&uploadId=up-1");
    await client.completeMultipart("accounts/a/original.mov", uploadId, [{ partNumber: 1, etag }]);
    expect(calls[2].init.body.toString()).toContain("<PartNumber>1</PartNumber><ETag>&quot;abc&quot;</ETag>");
    await client.abortMultipart("accounts/a/original.mov", uploadId);
    expect(calls[3].init.method).toBe("DELETE");
    const stream = await client.getStream("accounts/a/original.mov", { range: "bytes=6-10" });
    expect(stream).toMatchObject({ status: 206, contentLength: 5, contentRange: "bytes 6-10/11" });
    expect(calls[4].init.headers.range).toBe("bytes=6-10");
    expect(calls[4].init.headers.Authorization).toContain("range");
    expect((await collectStream(stream.body)).toString()).toBe("world");
  });

  it("presigns part PUTs and original GETs with encoded params and expiry", async () => {
    const calls = [];
    const fetchImpl = vi.fn(async (url, init) => {
      calls.push({ url, init });
      if (init.method === "HEAD") {
        return { ok: true, status: 200, headers: new Headers({ "content-length": "11", "content-type": "video/quicktime" }) };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });
    const client = createR2Client({
      accountId: "abc123", accessKeyId: "access-key", secretAccessKey: "secret-key",
      bucket: "baby-photos", fetchImpl, clock: () => new Date("2026-12-20T10:00:00Z"),
    });

    const partUrl = new URL(client.presign("PUT", "accounts/a/original.mov", {
      expiresSeconds: 7200,
      query: { partNumber: "2", uploadId: "up+load/id=" },
    }));
    expect(partUrl.origin).toBe("https://abc123.r2.cloudflarestorage.com");
    expect(partUrl.pathname).toBe("/baby-photos/accounts/a/original.mov");
    expect(partUrl.searchParams.get("partNumber")).toBe("2");
    // uploadId round-trips through exactly one level of encoding.
    expect(partUrl.searchParams.get("uploadId")).toBe("up+load/id=");
    expect(partUrl.search).toContain("uploadId=up%2Bload%2Fid%3D");
    expect(partUrl.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(partUrl.searchParams.get("X-Amz-Credential"))
      .toBe("access-key/20261220/auto/s3/aws4_request");
    expect(partUrl.searchParams.get("X-Amz-Date")).toBe("20261220T100000Z");
    expect(partUrl.searchParams.get("X-Amz-Expires")).toBe("7200");
    expect(partUrl.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(partUrl.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(partUrl.search).not.toContain("secret-key");
    // Canonical order: X-Amz-* params sort before partNumber/uploadId.
    expect(partUrl.search.indexOf("X-Amz-Algorithm")).toBeLessThan(partUrl.search.indexOf("partNumber"));

    const getUrl = new URL(client.presign("GET", "accounts/a/original.mov", {
      expiresSeconds: 3600,
      query: {
        "response-content-disposition": 'attachment; filename="2026-12-20_100000_video1.mov"',
        "response-content-type": "video/quicktime",
      },
    }));
    expect(getUrl.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(getUrl.searchParams.get("response-content-disposition"))
      .toBe('attachment; filename="2026-12-20_100000_video1.mov"');
    // Semicolon/space/equals/quotes are percent-encoded in the raw query.
    expect(getUrl.search).toContain("attachment%3B%20filename%3D%22");
    expect(getUrl.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    // Different method/params must produce a different signature.
    expect(getUrl.searchParams.get("X-Amz-Signature"))
      .not.toBe(partUrl.searchParams.get("X-Amz-Signature"));

    await expect(client.head("accounts/a/original.mov"))
      .resolves.toEqual({ contentLength: 11, contentType: "video/quicktime" });
    expect(calls[0].init.method).toBe("HEAD");
    expect(calls[0].init.headers.Authorization).toContain("Credential=access-key/");
  });
});
