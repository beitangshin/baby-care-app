import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Calendar photos.
 *
 * Photo binaries live only in Cloudflare R2. Metadata lives in a dedicated
 * D1 table (or a local JSON file in development), never in the baby-care
 * snapshot: snapshot writes are whole-document, revision-checked sync, so
 * putting photo rows there would make every upload/delete contend with care
 * records from other devices and would grow the 2 MB single-row snapshot.
 * A separate table lets photos be created/deleted independently, with the
 * account id on every row as the isolation boundary.
 */

export const PHOTO_ENV_NAMES = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
];

export const PHOTO_LIMITS = Object.freeze({
  maxOriginalBytes: 3_000_000,
  maxThumbnailBytes: 512_000,
  maxOriginalLongEdge: 2048,
  maxThumbnailLongEdge: 480,
  maxCountRangeDays: 62,
});

export function photoError(status, message) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}

function validLocalDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !/[\u0000-\u001f\u007f/\\]/.test(value);
}

/**
 * Read R2 configuration without ever exposing values. Partial or malformed
 * configuration disables photos instead of crashing the records service.
 */
export function photoConfigFromEnv(env = process.env) {
  const values = Object.fromEntries(PHOTO_ENV_NAMES.map((name) => [name, env[name]?.trim() ?? ""]));
  const missing = PHOTO_ENV_NAMES.filter((name) => !values[name]);
  if (missing.length === PHOTO_ENV_NAMES.length) {
    return { enabled: false, missing, invalid: [], config: null, reason: "照片存储尚未配置（缺少 R2 环境变量）" };
  }
  if (missing.length > 0) {
    return { enabled: false, missing, invalid: [], config: null, reason: `照片存储配置不完整，缺少 ${missing.join("、")}` };
  }
  const invalid = [];
  if (!/^[A-Za-z0-9]+$/.test(values.R2_ACCOUNT_ID)) invalid.push("R2_ACCOUNT_ID");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(values.R2_BUCKET)) invalid.push("R2_BUCKET");
  if (invalid.length > 0) {
    return { enabled: false, missing: [], invalid, config: null, reason: `照片存储配置无效：${invalid.join("、")}` };
  }
  return {
    enabled: true,
    missing: [],
    invalid: [],
    reason: null,
    config: {
      accountId: values.R2_ACCOUNT_ID,
      accessKeyId: values.R2_ACCESS_KEY_ID,
      secretAccessKey: values.R2_SECRET_ACCESS_KEY,
      bucket: values.R2_BUCKET,
    },
  };
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}
function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}
function encodeKey(key) {
  return key.split("/").map((part) => encodeURIComponent(part)).join("/");
}

/**
 * Minimal dependency-free S3 client for Cloudflare R2 (region "auto").
 * Objects are private: the browser only ever talks to this server, which
 * checks the session and account ownership before proxying bytes.
 */
export function createR2Client({ accountId, accessKeyId, secretAccessKey, bucket, fetchImpl = globalThis.fetch, clock = () => new Date() }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;

  async function request(method, key, { body = null, contentType = null } = {}) {
    const now = clock();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body ?? "");
    const canonicalUri = `/${encodeURIComponent(bucket)}/${encodeKey(key)}`;
    const headers = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (contentType) headers["content-type"] = contentType;
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames.map((name) => `${name}:${String(headers[name]).trim()}\n`).join("");
    const signedHeaders = signedHeaderNames.join(";");
    const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, "auto");
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    let response;
    try {
      response = await fetchImpl(`https://${host}${canonicalUri}`, {
        method,
        headers: { ...headers, Authorization: authorization },
        body: body ?? undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw photoError(502, "照片存储暂时不可用，请稍后重试");
    }
    return response;
  }

  return {
    async put(key, body, contentType) {
      const response = await request("PUT", key, { body, contentType });
      if (!response.ok) throw photoError(502, "照片上传到存储失败，请稍后重试");
    },
    async get(key) {
      const response = await request("GET", key);
      if (response.status === 404) return null;
      if (!response.ok) throw photoError(502, "照片读取失败，请稍后重试");
      const body = Buffer.from(await response.arrayBuffer());
      return { body, contentType: response.headers.get("content-type") ?? "image/jpeg" };
    },
    async delete(key) {
      const response = await request("DELETE", key);
      // S3 delete is idempotent; a missing object is already the goal state.
      if (!response.ok && response.status !== 404) {
        throw photoError(502, "照片删除失败，请稍后重试");
      }
    },
  };
}

/** Parse JPEG dimensions from SOF markers; returns null for non-JPEG data. */
export function parseJpegDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  if (buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) return null;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    let marker = buffer[offset + 1];
    // Skip padding 0xff bytes.
    while (marker === 0xff && offset + 2 < buffer.length) {
      offset += 1;
      marker = buffer[offset + 1];
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS: no SOF found
    if (marker >= 0xd0 && marker <= 0xd8) { offset += 2; continue; } // standalone markers
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > buffer.length) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (segmentLength < 7) return null;
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      if (!width || !height) return null;
      return { width, height };
    }
    offset += 2 + segmentLength;
  }
  return null;
}

function decodeBase64Image(value, label, maxBytes) {
  if (!value || typeof value !== "object") throw photoError(400, `${label}缺失`);
  if (value.contentType !== "image/jpeg") throw photoError(400, `${label}必须是 JPEG 图片`);
  const data = value.dataBase64;
  if (typeof data !== "string" || !data || data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw photoError(400, `${label}数据无效`);
  }
  const buffer = Buffer.from(data, "base64");
  if (!buffer.length || buffer.toString("base64") !== data) throw photoError(400, `${label}数据无效`);
  if (buffer.length > maxBytes) throw photoError(413, `${label}太大，请重新选择照片`);
  const dimensions = parseJpegDimensions(buffer);
  if (!dimensions) throw photoError(400, `${label}不是有效的 JPEG 图片`);
  return { buffer, ...dimensions };
}

/**
 * Validate an upload against the account's own snapshot. The client sends a
 * 2048px JPEG plus a thumbnail; the server re-checks type, size, dimensions
 * and baby ownership so a crafted request cannot store arbitrary files or
 * attach photos to another account's baby.
 */
export function validatePhotoUpload(input, account, now = Date.now()) {
  if (!input || typeof input !== "object") throw photoError(400, "照片数据无效");
  if (!validId(input.babyId)) throw photoError(400, "宝宝标识无效");
  const babies = account?.snapshot?.babies;
  if (!Array.isArray(babies) || !babies.some((baby) => baby.id === input.babyId && baby.archivedAt === null)) {
    throw photoError(404, "找不到这个宝宝，照片未保存");
  }
  if (!validLocalDate(input.localDate)) throw photoError(400, "照片日期无效");
  const year = Number(input.localDate.slice(0, 4));
  if (year < 2000 || year > 2100) throw photoError(400, "照片日期无效");
  if (!Number.isInteger(input.takenAt) || input.takenAt < Date.UTC(2000, 0, 1) ||
      input.takenAt > now + 366 * 24 * 60 * 60_000) {
    throw photoError(400, "照片拍摄时间无效");
  }
  const original = decodeBase64Image(input.original, "照片", PHOTO_LIMITS.maxOriginalBytes);
  const thumbnail = decodeBase64Image(input.thumbnail, "缩略图", PHOTO_LIMITS.maxThumbnailBytes);
  if (Math.max(original.width, original.height) > PHOTO_LIMITS.maxOriginalLongEdge) {
    throw photoError(400, "照片尺寸过大，请重新选择照片");
  }
  if (Math.max(thumbnail.width, thumbnail.height) > PHOTO_LIMITS.maxThumbnailLongEdge) {
    throw photoError(400, "缩略图尺寸过大");
  }
  if (input.width !== original.width || input.height !== original.height) {
    throw photoError(400, "照片尺寸与数据不一致");
  }
  const originalRatio = original.width / original.height;
  const thumbnailRatio = thumbnail.width / thumbnail.height;
  if (Math.abs(originalRatio - thumbnailRatio) / originalRatio > 0.03) {
    throw photoError(400, "缩略图与照片不一致");
  }
  return {
    babyId: input.babyId,
    localDate: input.localDate,
    takenAt: input.takenAt,
    width: original.width,
    height: original.height,
    originalBuffer: original.buffer,
    thumbnailWidth: thumbnail.width,
    thumbnailHeight: thumbnail.height,
    thumbnailBuffer: thumbnail.buffer,
  };
}

export function publicPhoto(photo) {
  return {
    id: photo.id,
    babyId: photo.babyId,
    localDate: photo.localDate,
    takenAt: photo.takenAt,
    createdAt: photo.createdAt,
    width: photo.width,
    height: photo.height,
    sizeBytes: photo.sizeBytes,
    thumbnailWidth: photo.thumbnailWidth,
    thumbnailHeight: photo.thumbnailHeight,
    thumbnailSizeBytes: photo.thumbnailSizeBytes,
  };
}

function sortPhotos(photos) {
  return [...photos].sort((a, b) => a.takenAt - b.takenAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** In-memory metadata store, used by tests and as the local store's core. */
export function createMemoryPhotoMetadataStore(initial = []) {
  let photos = initial.map((photo) => ({ ...photo }));
  return {
    async initialize() {},
    async insert(photo) { photos.push({ ...photo }); },
    async get(accountId, id) {
      const photo = photos.find((item) => item.accountId === accountId && item.id === id);
      return photo ? { ...photo } : null;
    },
    async list({ accountId, babyId, date }) {
      return sortPhotos(photos.filter((item) =>
        item.accountId === accountId && item.babyId === babyId && item.localDate === date))
        .map((photo) => ({ ...photo }));
    },
    async counts({ accountId, babyId, from, to }) {
      const counts = new Map();
      for (const photo of photos) {
        if (photo.accountId !== accountId || photo.babyId !== babyId) continue;
        if (photo.localDate < from || photo.localDate > to) continue;
        counts.set(photo.localDate, (counts.get(photo.localDate) ?? 0) + 1);
      }
      return [...counts.entries()].sort().map(([date, count]) => ({ date, count }));
    },
    async delete(accountId, id) {
      const before = photos.length;
      photos = photos.filter((item) => !(item.accountId === accountId && item.id === id));
      return photos.length < before;
    },
    async listAccount(accountId) {
      return photos.filter((item) => item.accountId === accountId).map((photo) => ({ ...photo }));
    },
    async deleteAccount(accountId) {
      const before = photos.length;
      photos = photos.filter((item) => item.accountId !== accountId);
      return before - photos.length;
    },
    async listBaby(accountId, babyId) {
      return photos.filter((item) => item.accountId === accountId && item.babyId === babyId)
        .map((photo) => ({ ...photo }));
    },
    async deleteBaby(accountId, babyId) {
      const before = photos.length;
      photos = photos.filter((item) => !(item.accountId === accountId && item.babyId === babyId));
      return before - photos.length;
    },
    async reassignBaby(accountId, sourceBabyId, targetBabyId) {
      let moved = 0;
      for (const photo of photos) {
        if (photo.accountId === accountId && photo.babyId === sourceBabyId) {
          photo.babyId = targetBabyId;
          moved += 1;
        }
      }
      return moved;
    },
    dump() { return photos.map((photo) => ({ ...photo })); },
  };
}

/**
 * Local-development metadata store: a JSON file next to the snapshot file,
 * written atomically and serialized so concurrent uploads cannot clobber it.
 * Production uses the D1 table below instead.
 */
export function createLocalPhotoMetadataStore(filePath) {
  let inner = null;
  let queue = Promise.resolve();
  async function load() {
    if (inner) return inner;
    let initial = [];
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("invalid photo metadata file");
      initial = parsed;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    inner = createMemoryPhotoMetadataStore(initial);
    return inner;
  }
  async function persist() {
    await mkdir(dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(inner.dump(), null, 2) + "\n", "utf8");
    await rename(temporaryPath, filePath);
  }
  function mutate(operation) {
    const run = queue.catch(() => undefined).then(async () => {
      const store = await load();
      const result = await operation(store);
      await persist();
      return result;
    });
    queue = run.catch(() => undefined);
    return run;
  }
  async function read(operation) {
    await queue.catch(() => undefined);
    return operation(await load());
  }
  return {
    async initialize() { await load(); },
    insert: (photo) => mutate((store) => store.insert(photo)),
    get: (accountId, id) => read((store) => store.get(accountId, id)),
    list: (query) => read((store) => store.list(query)),
    counts: (query) => read((store) => store.counts(query)),
    delete: (accountId, id) => mutate((store) => store.delete(accountId, id)),
    listAccount: (accountId) => read((store) => store.listAccount(accountId)),
    deleteAccount: (accountId) => mutate((store) => store.deleteAccount(accountId)),
    listBaby: (accountId, babyId) => read((store) => store.listBaby(accountId, babyId)),
    deleteBaby: (accountId, babyId) => mutate((store) => store.deleteBaby(accountId, babyId)),
    reassignBaby: (accountId, source, target) => mutate((store) => store.reassignBaby(accountId, source, target)),
  };
}

const PHOTO_COLUMNS = [
  "id", "account_id", "baby_id", "local_date", "taken_at", "created_at",
  "width", "height", "size_bytes", "thumbnail_width", "thumbnail_height",
  "thumbnail_size_bytes", "original_key", "thumbnail_key",
];

function rowToPhoto(row) {
  return {
    id: row.id,
    accountId: row.account_id,
    babyId: row.baby_id,
    localDate: row.local_date,
    takenAt: Number(row.taken_at),
    createdAt: Number(row.created_at),
    width: Number(row.width),
    height: Number(row.height),
    sizeBytes: Number(row.size_bytes),
    thumbnailWidth: Number(row.thumbnail_width),
    thumbnailHeight: Number(row.thumbnail_height),
    thumbnailSizeBytes: Number(row.thumbnail_size_bytes),
    originalKey: row.original_key,
    thumbnailKey: row.thumbnail_key,
  };
}

/** Production metadata store: a dedicated table in the existing D1 database. */
export function createD1PhotoMetadataStore(d1Store) {
  const query = (sql, params) => d1Store.query(sql, params);
  const select = `SELECT ${PHOTO_COLUMNS.join(", ")} FROM baby_care_photos`;
  return {
    async initialize() {
      await query(`CREATE TABLE IF NOT EXISTS baby_care_photos (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        baby_id TEXT NOT NULL,
        local_date TEXT NOT NULL,
        taken_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        thumbnail_width INTEGER NOT NULL,
        thumbnail_height INTEGER NOT NULL,
        thumbnail_size_bytes INTEGER NOT NULL,
        original_key TEXT NOT NULL,
        thumbnail_key TEXT NOT NULL
      )`);
      await query(`CREATE INDEX IF NOT EXISTS baby_care_photos_account_baby_date
        ON baby_care_photos (account_id, baby_id, local_date, taken_at)`);
    },
    async insert(photo) {
      await query(
        `INSERT INTO baby_care_photos (${PHOTO_COLUMNS.join(", ")}) VALUES (${PHOTO_COLUMNS.map(() => "?").join(", ")})`,
        [photo.id, photo.accountId, photo.babyId, photo.localDate, photo.takenAt, photo.createdAt,
          photo.width, photo.height, photo.sizeBytes, photo.thumbnailWidth, photo.thumbnailHeight,
          photo.thumbnailSizeBytes, photo.originalKey, photo.thumbnailKey],
      );
    },
    async get(accountId, id) {
      const rows = await query(`${select} WHERE account_id = ? AND id = ?`, [accountId, id]);
      return rows.length ? rowToPhoto(rows[0]) : null;
    },
    async list({ accountId, babyId, date }) {
      const rows = await query(
        `${select} WHERE account_id = ? AND baby_id = ? AND local_date = ? ORDER BY taken_at, created_at, id`,
        [accountId, babyId, date],
      );
      return rows.map(rowToPhoto);
    },
    async counts({ accountId, babyId, from, to }) {
      const rows = await query(
        `SELECT local_date AS date, COUNT(*) AS count FROM baby_care_photos
         WHERE account_id = ? AND baby_id = ? AND local_date >= ? AND local_date <= ?
         GROUP BY local_date ORDER BY local_date`,
        [accountId, babyId, from, to],
      );
      return rows.map((row) => ({ date: row.date, count: Number(row.count) }));
    },
    async delete(accountId, id) {
      const existing = await this.get(accountId, id);
      if (!existing) return false;
      await query("DELETE FROM baby_care_photos WHERE account_id = ? AND id = ?", [accountId, id]);
      return true;
    },
    async listAccount(accountId) {
      const rows = await query(`${select} WHERE account_id = ?`, [accountId]);
      return rows.map(rowToPhoto);
    },
    async deleteAccount(accountId) {
      const existing = await this.listAccount(accountId);
      await query("DELETE FROM baby_care_photos WHERE account_id = ?", [accountId]);
      return existing.length;
    },
    async listBaby(accountId, babyId) {
      const rows = await query(`${select} WHERE account_id = ? AND baby_id = ?`, [accountId, babyId]);
      return rows.map(rowToPhoto);
    },
    async deleteBaby(accountId, babyId) {
      const existing = await this.listBaby(accountId, babyId);
      await query("DELETE FROM baby_care_photos WHERE account_id = ? AND baby_id = ?", [accountId, babyId]);
      return existing.length;
    },
    async reassignBaby(accountId, sourceBabyId, targetBabyId) {
      const existing = await this.listBaby(accountId, sourceBabyId);
      if (existing.length) {
        await query(
          "UPDATE baby_care_photos SET baby_id = ? WHERE account_id = ? AND baby_id = ?",
          [targetBabyId, accountId, sourceBabyId],
        );
      }
      return existing.length;
    },
  };
}

function assertBabyBelongs(account, babyId) {
  if (!validId(babyId)) throw photoError(400, "宝宝标识无效");
  const babies = account?.snapshot?.babies;
  if (!Array.isArray(babies) || !babies.some((baby) => baby.id === babyId)) {
    throw photoError(404, "找不到这个宝宝");
  }
}

export function createPhotoService({ objectStore, metadataStore, idFactory = randomUUID, clock = Date.now }) {
  async function deleteObjects(photos) {
    const keys = photos.flatMap((photo) => [photo.originalKey, photo.thumbnailKey]);
    // Bounded concurrency: deleting a whole baby/account may mean many keys.
    for (let index = 0; index < keys.length; index += 10) {
      const results = await Promise.allSettled(keys.slice(index, index + 10).map((key) => objectStore.delete(key)));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  }

  return {
    async upload(account, input) {
      const validated = validatePhotoUpload(input, account, clock());
      const id = idFactory();
      if (!validId(id)) throw photoError(500, "照片保存失败，请稍后重试");
      const prefix = `accounts/${account.id}/babies/${validated.babyId}/${id}`;
      const photo = {
        id,
        accountId: account.id,
        babyId: validated.babyId,
        localDate: validated.localDate,
        takenAt: validated.takenAt,
        createdAt: clock(),
        width: validated.width,
        height: validated.height,
        sizeBytes: validated.originalBuffer.length,
        thumbnailWidth: validated.thumbnailWidth,
        thumbnailHeight: validated.thumbnailHeight,
        thumbnailSizeBytes: validated.thumbnailBuffer.length,
        originalKey: `${prefix}/original.jpg`,
        thumbnailKey: `${prefix}/thumbnail.jpg`,
      };
      const storedKeys = [];
      try {
        await objectStore.put(photo.originalKey, validated.originalBuffer, "image/jpeg");
        storedKeys.push(photo.originalKey);
        await objectStore.put(photo.thumbnailKey, validated.thumbnailBuffer, "image/jpeg");
        storedKeys.push(photo.thumbnailKey);
        await metadataStore.insert(photo);
      } catch (error) {
        // Never leave orphaned binaries behind a failed upload.
        await Promise.allSettled(storedKeys.map((key) => objectStore.delete(key)));
        throw error;
      }
      return publicPhoto(photo);
    },

    async list(account, { babyId, date }) {
      assertBabyBelongs(account, babyId);
      if (!validLocalDate(date)) throw photoError(400, "日期无效");
      const photos = await metadataStore.list({ accountId: account.id, babyId, date });
      return photos.map(publicPhoto);
    },

    async counts(account, { babyId, from, to }) {
      assertBabyBelongs(account, babyId);
      if (!validLocalDate(from) || !validLocalDate(to) || from > to) throw photoError(400, "日期范围无效");
      const rangeDays = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
      if (rangeDays > PHOTO_LIMITS.maxCountRangeDays) throw photoError(400, "日期范围过大");
      const rows = await metadataStore.counts({ accountId: account.id, babyId, from, to });
      return Object.fromEntries(rows.map((row) => [row.date, row.count]));
    },

    async getImage(account, id, variant) {
      if (!validId(id) || !["original", "thumbnail"].includes(variant)) throw photoError(404, "照片不存在");
      const photo = await metadataStore.get(account.id, id);
      if (!photo) throw photoError(404, "照片不存在");
      const key = variant === "original" ? photo.originalKey : photo.thumbnailKey;
      const object = await objectStore.get(key);
      if (!object) throw photoError(404, "照片文件不存在");
      return { photo: publicPhoto(photo), body: object.body, contentType: "image/jpeg" };
    },

    async deletePhoto(account, id) {
      if (!validId(id)) throw photoError(404, "照片不存在");
      const photo = await metadataStore.get(account.id, id);
      if (!photo) throw photoError(404, "照片不存在");
      // Objects first: if this fails the metadata row stays, so the user can
      // retry instead of being left with unreachable binaries.
      await deleteObjects([photo]);
      await metadataStore.delete(account.id, id);
      return { ok: true, id };
    },

    async deleteBabyPhotos(account, babyId) {
      if (!validId(babyId)) throw photoError(400, "宝宝标识无效");
      const photos = await metadataStore.listBaby(account.id, babyId);
      await deleteObjects(photos);
      const deleted = await metadataStore.deleteBaby(account.id, babyId);
      return { ok: true, deleted };
    },

    async mergeBabyPhotos(account, sourceBabyId, targetBabyId) {
      if (!validId(sourceBabyId)) throw photoError(400, "宝宝标识无效");
      assertBabyBelongs(account, targetBabyId);
      if (sourceBabyId === targetBabyId) return { ok: true, moved: 0 };
      const moved = await metadataStore.reassignBaby(account.id, sourceBabyId, targetBabyId);
      return { ok: true, moved };
    },

    /** Used before account deletion so no binaries outlive the account. */
    async deleteAccountPhotos(account) {
      const photos = await metadataStore.listAccount(account.id);
      await deleteObjects(photos);
      const deleted = await metadataStore.deleteAccount(account.id);
      return { ok: true, deleted };
    },
  };
}
