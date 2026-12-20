import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createD1PhotoMetadataStore, createLocalPhotoMetadataStore,
  createMemoryPhotoMetadataStore, createPhotoService, createR2Client,
  crc32, parseJpegDimensions, photoArchiveEntryName, photoConfigFromEnv, photoDownloadFilename, validatePhotoUpload,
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
  return {
    objects,
    async put(key, body, contentType) { objects.set(key, { body, contentType }); },
    async get(key) { return objects.get(key) ?? null; },
    async delete(key) { objects.delete(key); },
  };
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
    // Stored CRC matches the original bytes.
    const original = jpeg(1600, 1200);
    expect(zip.readUInt32LE(14)).toBe(crc32(original));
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
        return [];
      }),
    };
    const store = createD1PhotoMetadataStore(d1Store);
    await store.initialize();
    expect(calls[0].sql).toContain("CREATE TABLE IF NOT EXISTS baby_care_photos");
    expect(calls[1].sql).toContain("CREATE INDEX IF NOT EXISTS");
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
