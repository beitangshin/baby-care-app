import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createD1Store } from "./d1-store.mjs";
import { BASE_REVISION_HEADER, checkBaseRevision } from "./sync-protocol.mjs";
import {
  authenticate, clearSessionCookie, clearViewerPassword, createAccount, createSession,
  deleteAccount, deleteSession, findSession, hasViewerPassword, normalizeDb,
  parseSessionCookie, sessionCookie, setViewerPassword,
} from "./auth.mjs";
import {
  createD1PhotoMetadataStore, createLocalPhotoMetadataStore, createPhotoService,
  createR2Client, photoConfigFromEnv, photoDownloadFilename,
} from "./photos.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const statePath = process.env.BABY_CARE_DATA_FILE ? resolve(process.env.BABY_CARE_DATA_FILE) : join(root, "data", "baby-care.json");
const distPath = join(root, "dist");
const port = Number(process.env.PORT ?? process.env.BABY_CARE_DATA_PORT ?? 8787);
const host = process.env.HOST ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : process.env.BABY_CARE_DATA_HOST ?? "127.0.0.1");
let writeQueue = Promise.resolve();

// Keep the wire format aligned with migrateBabyCareSnapshot in src/domain/baby-care/storage.ts.
const categories = new Set(["feeding", "pumping", "sleep", "diaper", "medicine", "vitaminD", "probiotic", "waist", "bloodPressure", "note"]);
const optionalRange = (value, min, max, integer = false) => value === undefined || value === null ||
  (Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value)));
const feedingMethods = new Set(["breast", "bottle", "solid"]);
const feedSides = new Set(["left", "right", "both"]);
const diaperKinds = new Set(["wet", "dirty", "both"]);
const optionalEnum = (value, allowed) => value === undefined || value === null || allowed.has(value);
function validTimeZone(value) {
  if (typeof value !== "string") return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }).format(); return true; } catch { return false; }
}
function migrateBabyCareSnapshot(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || value.schemaVersion !== 1 ||
      !Number.isFinite(value.revision) || !Number.isFinite(value.generation) ||
      !Array.isArray(value.babies) || !Array.isArray(value.events) || !Array.isArray(value.notes) ||
      !Array.isArray(value.reminders) || !value.settings || typeof value.settings !== "object" ||
      !validTimeZone(value.settings.timeZone) || ![0, 1].includes(value.settings.weekStartsOn) ||
      typeof value.settings.remindersEnabled !== "boolean" || !Number.isFinite(value.settings.updatedAt)) return null;
  if (!value.babies.every((item) => item && typeof item.id === "string" && typeof item.displayName === "string" &&
      typeof item.birthDate === "string" && (item.birthTime === null || typeof item.birthTime === "string") &&
      validTimeZone(item.timeZone) && (item.archivedAt === null || Number.isFinite(item.archivedAt)) &&
      Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt))) return null;
  if (!value.events.every((item) => item && typeof item.id === "string" && typeof item.babyId === "string" &&
      (categories.has(item.category) || (typeof item.category === "string" && item.category.length > 0 && item.category.length <= 40)) && Number.isFinite(item.startsAt) && typeof item.localDate === "string" &&
      typeof item.localTime === "string" && validTimeZone(item.timeZone) &&
      (item.durationMinutes === null || Number.isFinite(item.durationMinutes)) &&
      (item.endedAt === undefined || item.endedAt === null ||
        (Number.isFinite(item.endedAt) && item.endedAt > item.startsAt && item.endedAt - item.startsAt <= 24 * 60 * 60_000)) &&
      optionalEnum(item.feedingMethod, feedingMethods) && optionalEnum(item.side, feedSides) &&
      optionalEnum(item.diaperKind, diaperKinds) &&
      (item.amountMl === undefined || item.amountMl === null ||
        (Number.isFinite(item.amountMl) && item.amountMl > 0 && item.amountMl <= 2000)) &&
      optionalRange(item.waistCm, 40, 200) && optionalRange(item.systolic, 60, 260, true) &&
      optionalRange(item.diastolic, 30, 160, true) && optionalRange(item.pulse, 30, 220, true) &&
      (item.category !== "waist" || item.waistCm != null) &&
      (item.category !== "bloodPressure" ||
        (item.systolic != null && item.diastolic != null && item.diastolic < item.systolic)) &&
      (item.waistCm == null || item.category === "waist") &&
      ((item.systolic == null && item.diastolic == null && item.pulse == null) || item.category === "bloodPressure") &&
      (item.note === null || typeof item.note === "string") && typeof item.completed === "boolean" &&
      (item.recurrence === null || typeof item.recurrence === "object") &&
      (item.occurrenceId === null || typeof item.occurrenceId === "string") && Number.isFinite(item.createdAt) &&
      Number.isFinite(item.updatedAt) && (item.deletedAt === null || Number.isFinite(item.deletedAt)))) return null;
  if (!value.notes.every((item) => item && typeof item.id === "string" && typeof item.babyId === "string" &&
      typeof item.body === "string" && item.body.trim() && Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt) &&
      (item.deletedAt === null || Number.isFinite(item.deletedAt)))) return null;
  if (!value.reminders.every((item) => item && typeof item.id === "string" && typeof item.eventId === "string" &&
      Number.isFinite(item.triggerAt) && typeof item.enabled === "boolean" &&
      (item.deliveredAt === null || Number.isFinite(item.deliveredAt)) && Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt))) return null;
  return value;
}

async function createLocalStore() {
  async function readState() {
    try { return JSON.parse(await readFile(statePath, "utf8")); }
    catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  }
  async function writeState(value) {
    await mkdir(dirname(statePath), { recursive: true });
    const temporaryPath = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(value, null, 2) + "\n", "utf8");
    await rename(temporaryPath, statePath);
  }
  return { initialize: async () => {}, readState, writeState, clearState: () => writeState(null) };
}

const d1Names = ["D1_ACCOUNT_ID", "D1_DATABASE_ID", "D1_API_TOKEN"];
const configuredD1 = d1Names.filter((key) => process.env[key]);
const maxPayloadBytes = configuredD1.length === d1Names.length ? 1_900_000 : 10 * 1024 * 1024;
let store;
if (configuredD1.length > 0 && configuredD1.length !== d1Names.length) throw new Error("All D1_ACCOUNT_ID, D1_DATABASE_ID and D1_API_TOKEN variables are required");
if (process.env.NODE_ENV === "production" && configuredD1.length !== d1Names.length) throw new Error("Production requires Cloudflare D1 credentials; refusing ephemeral local storage");
if (configuredD1.length === d1Names.length) {
  store = createD1Store({ accountId: process.env.D1_ACCOUNT_ID, databaseId: process.env.D1_DATABASE_ID, apiToken: process.env.D1_API_TOKEN });
} else store = await createLocalStore();
await store.initialize();

// Calendar photos are optional: missing/partial R2 configuration or a photo
// metadata initialization failure disables only photos, never care records.
// Metadata lives in a dedicated D1 table (local JSON in development), not in
// the synced snapshot, so uploads cannot conflict with record sync.
const photoConfig = photoConfigFromEnv();
let photoMetadataStore = null;
try {
  photoMetadataStore = configuredD1.length === d1Names.length
    ? createD1PhotoMetadataStore(store)
    : createLocalPhotoMetadataStore(
        process.env.BABY_CARE_PHOTO_METADATA_FILE
          ? resolve(process.env.BABY_CARE_PHOTO_METADATA_FILE)
          : join(dirname(statePath), "baby-care-photos.json"),
      );
  await photoMetadataStore.initialize();
} catch {
  console.error("Photo metadata initialization failed; calendar photos are disabled");
  photoMetadataStore = null;
}
let photoService = null;
let photoStatus = { enabled: false, reason: photoConfig.reason };
if (photoConfig.enabled && photoMetadataStore) {
  photoService = createPhotoService({
    objectStore: createR2Client(photoConfig.config),
    metadataStore: photoMetadataStore,
  });
  photoStatus = { enabled: true, reason: null };
} else if (photoConfig.enabled) {
  photoStatus = { enabled: false, reason: "照片元数据存储初始化失败，照片功能已禁用" };
}

async function loadDb() {
  const db = normalizeDb(await store.readState(), migrateBabyCareSnapshot);
  if (db === null) throw Object.assign(new Error("Stored state is invalid"), { status: 503 });
  return db;
}

/** Serialize read-modify-write cycles so concurrent requests cannot clobber accounts or snapshots. */
function withDb(mutator) {
  const run = writeQueue.catch(() => undefined).then(async () => {
    const db = await loadDb();
    const result = await mutator(db);
    await store.writeState(db);
    return result;
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

const loginFailures = new Map();
function loginRateLimited(key) {
  const now = Date.now();
  const entry = loginFailures.get(key);
  if (!entry || now - entry.firstAt > 15 * 60_000) return false;
  return entry.count >= 10;
}
function recordLoginFailure(key) {
  const now = Date.now();
  const entry = loginFailures.get(key);
  if (!entry || now - entry.firstAt > 15 * 60_000) loginFailures.set(key, { count: 1, firstAt: now });
  else entry.count += 1;
}

function isSecureRequest(request) {
  return request.headers["x-forwarded-proto"] === "https";
}
function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === request.headers.host; } catch { return false; }
}

// Native shells (Capacitor) call the API cross-origin from a fixed local
// origin. Only those exact origins get CORS + cross-site session cookies.
const NATIVE_ORIGINS = new Set(["capacitor://localhost", "https://localhost", "http://localhost"]);
function nativeOrigin(request) {
  const origin = request.headers.origin;
  return origin && NATIVE_ORIGINS.has(origin) ? origin : null;
}
function corsHeaders(request) {
  const origin = nativeOrigin(request);
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Range, If-Range, X-Baby-Care-Base-Revision",
    "Access-Control-Expose-Headers": "Content-Disposition, X-Photo-Count, X-Archive-Total-Bytes, Content-Range, Accept-Ranges, Content-Length, ETag",
    Vary: "Origin",
  };
}
function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  response.end(JSON.stringify(body));
}
function assertBaseRevision(request, currentSnapshot) {
  const check = checkBaseRevision(request.headers[BASE_REVISION_HEADER], currentSnapshot);
  if (check.ok) return;
  if (check.malformed) throw Object.assign(new Error("Invalid base revision header"), { status: 400, publicMessage: "Invalid base revision header" });
  throw Object.assign(new Error("Revision conflict"), { status: 409, publicMessage: "Revision conflict", current: check.current });
}
async function readJson(request, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
}
async function serveStatic(request, response, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") return sendJson(response, 405, { error: "Method not allowed" });
  let requested = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  let filePath = resolve(distPath, requested);
  if (filePath !== distPath && !filePath.startsWith(`${distPath}${sep}`)) return sendJson(response, 400, { error: "Invalid path" });
  try { if (!(await stat(filePath)).isFile()) throw new Error("not a file"); }
  catch { filePath = join(distPath, "index.html"); }
  try {
    const body = await readFile(filePath);
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon", ".json": "application/json; charset=utf-8" };
    const mutableAsset = filePath.endsWith("index.html") || filePath.endsWith("sw.js") || filePath.endsWith("manifest.webmanifest");
    response.writeHead(200, { "Content-Type": types[extname(filePath)] ?? "application/octet-stream", "Cache-Control": mutableAsset ? "no-cache" : "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch { sendJson(response, 503, { error: "Application assets unavailable" }); }
}

const server = createServer(async (request, response) => {
  let pathname;
  try { pathname = new URL(request.url ?? "/", "http://localhost").pathname; }
  catch { return sendJson(response, 400, { error: "Invalid URL" }); }
  if (pathname === "/healthz" && request.method === "GET") {
    return sendJson(response, 200, { ok: true, photosEnabled: photoService !== null });
  }

  if (request.method === "OPTIONS" && pathname.startsWith("/api/")) {
    response.writeHead(204, corsHeaders(request));
    return response.end();
  }
  const crossSite = nativeOrigin(request) !== null;
  const secure = isSecureRequest(request) || crossSite;
  const sameSite = crossSite ? "None" : "Lax";
  const token = parseSessionCookie(request.headers.cookie);
  const cors = corsHeaders(request);
  if (Object.keys(cors).length) {
    const writeHead = response.writeHead.bind(response);
    response.writeHead = (status, headers = {}) => writeHead(status, { ...cors, ...headers });
  }
  const fail = (error, fallback) => sendJson(response, error.status ?? 503, {
    error: error.publicMessage ?? fallback,
    ...(error.current ? { current: error.current } : {}),
  });

  if (pathname.startsWith("/api/auth/")) {
    if (request.method !== "GET" && !sameOrigin(request) && !crossSite) return sendJson(response, 403, { error: "Forbidden" });
    try {
      if (pathname === "/api/auth/status" && request.method === "GET") {
        const db = await loadDb();
        const session = findSession(db, token);
        return sendJson(response, 200, {
          authenticated: session !== null,
          username: session?.account.username ?? null,
          role: session?.role ?? null,
          hasViewerPassword: session?.role === "owner" ? hasViewerPassword(session.account) : false,
          needsSetup: db.accounts.length === 0,
          hasLegacyData: db.legacySnapshot !== null,
        });
      }
      if (pathname === "/api/auth/register" && request.method === "POST") {
        const body = await readJson(request, 16_384);
        const result = await withDb((db) => {
          const { account, adoptedLegacyData } = createAccount(db, body?.username, body?.password);
          return { username: account.username, adoptedLegacyData, token: createSession(db, account.id) };
        });
        return sendJson(response, 201, { username: result.username, adoptedLegacyData: result.adoptedLegacyData, role: "owner", hasViewerPassword: false },
          { "Set-Cookie": sessionCookie(result.token, secure, sameSite) });
      }
      if (pathname === "/api/auth/login" && request.method === "POST") {
        const body = await readJson(request, 16_384);
        const key = `${request.socket.remoteAddress ?? "?"}:${String(body?.username ?? "").toLowerCase()}`;
        if (loginRateLimited(key)) return sendJson(response, 429, { error: "尝试次数过多，请 15 分钟后再试" });
        const result = await withDb((db) => {
          const auth = authenticate(db, body?.username, body?.password);
          if (!auth) return null;
          return {
            username: auth.account.username,
            role: auth.role,
            hasViewerPassword: auth.role === "owner" ? hasViewerPassword(auth.account) : false,
            token: createSession(db, auth.account.id, Date.now(), auth.role),
          };
        });
        if (!result) {
          recordLoginFailure(key);
          return sendJson(response, 401, { error: "用户名或密码不正确" });
        }
        loginFailures.delete(key);
        return sendJson(response, 200, { username: result.username, role: result.role, hasViewerPassword: result.hasViewerPassword },
          { "Set-Cookie": sessionCookie(result.token, secure, sameSite) });
      }
      if (pathname === "/api/auth/viewer-password" && ["POST", "DELETE"].includes(request.method)) {
        const body = request.method === "POST" ? await readJson(request, 16_384) : null;
        const result = await withDb((db) => {
          const session = findSession(db, token);
          if (!session) throw Object.assign(new Error("未登录"), { status: 401, publicMessage: "未登录" });
          if (session.role === "viewer") {
            throw Object.assign(new Error("观看模式不能修改设置"), { status: 403, publicMessage: "观看模式不能修改设置" });
          }
          if (request.method === "POST") setViewerPassword(db, session.account, body?.password);
          else clearViewerPassword(db, session.account);
          return { ok: true, hasViewerPassword: hasViewerPassword(session.account) };
        });
        return sendJson(response, 200, result);
      }
      if (pathname === "/api/auth/account" && request.method === "DELETE") {
        const body = await readJson(request, 16_384);
        const accountId = await withDb((db) => {
          const session = findSession(db, token);
          if (!session) throw Object.assign(new Error("未登录"), { status: 401, publicMessage: "未登录" });
          const account = session.account;
          if (session.role === "viewer") {
            throw Object.assign(new Error("观看模式不能注销账号"), { status: 403, publicMessage: "观看模式不能注销账号" });
          }
          if (authenticate(db, account.username, body?.password)?.role !== "owner") {
            throw Object.assign(new Error("密码不正确"), { status: 403, publicMessage: "密码不正确，账号未注销" });
          }
          return account.id;
        });
        // Remove photo binaries/metadata before the account row goes away;
        // if storage deletion fails, keep the account so it can be retried.
        if (photoService) await photoService.deleteAccountPhotos({ id: accountId });
        else if (photoMetadataStore) {
          const existingPhotos = await photoMetadataStore.listAccount(accountId);
          if (existingPhotos.length > 0) {
            throw Object.assign(new Error("照片存储未配置，无法删除已有照片，账号未注销"), {
              status: 503,
              publicMessage: "照片存储未配置，无法删除已有照片，账号未注销。请先恢复照片存储配置后重试",
            });
          }
        } else if (photoConfig.enabled) {
          throw Object.assign(new Error("照片元数据存储不可用，账号未注销"), {
            status: 503,
            publicMessage: "照片元数据存储不可用，无法确认照片已删除，账号未注销",
          });
        }
        const result = await withDb((db) => {
          deleteAccount(db, accountId);
          return { ok: true };
        });
        return sendJson(response, 200, result, { "Set-Cookie": clearSessionCookie(secure, sameSite) });
      }
      if (pathname === "/api/auth/logout" && request.method === "POST") {
        await withDb((db) => deleteSession(db, token));
        return sendJson(response, 200, { ok: true }, { "Set-Cookie": clearSessionCookie(secure, sameSite) });
      }
      return sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      return fail(error, "认证服务暂不可用");
    }
  }

  if (pathname === "/api/photos" || pathname.startsWith("/api/photos/")) {
    if (request.method !== "GET" && !sameOrigin(request) && !crossSite) {
      return sendJson(response, 403, { error: "Forbidden" });
    }
    try {
      await writeQueue;
      const db = await loadDb();
      const session = findSession(db, token);
      if (!session) return sendJson(response, 401, { error: "未登录" });
      const account = session.account;
      if (session.role === "viewer" && !["GET", "HEAD"].includes(request.method)) {
        return sendJson(response, 403, { error: "观看模式只能查看和下载照片/视频，不能修改" });
      }
      if (pathname === "/api/photos/status" && request.method === "GET") {
        return sendJson(response, 200, photoStatus);
      }
      if (pathname === "/api/photos/babies" && request.method === "GET") {
        // Minimal baby profile for photo browsing/switching. This is the
        // only snapshot-derived data a viewer may read: id, name and birth
        // date, never care records, notes or reminders.
        const babies = (account.snapshot?.babies ?? [])
          .filter((baby) => baby.archivedAt === null)
          .map((baby) => ({ id: baby.id, displayName: baby.displayName, birthDate: baby.birthDate }));
        return sendJson(response, 200, { babies });
      }
      if (!photoService) {
        return sendJson(response, 503, { error: photoStatus.reason ?? "照片功能尚未开启", ...photoStatus });
      }
      const url = new URL(request.url ?? "/", "http://localhost");
      if (pathname === "/api/photos/counts" && request.method === "GET") {
        const counts = await photoService.counts(account, {
          babyId: url.searchParams.get("babyId") ?? "",
          from: url.searchParams.get("from") ?? "",
          to: url.searchParams.get("to") ?? "",
        });
        return sendJson(response, 200, { counts });
      }

      if (pathname === "/api/photos/archive" && ["GET", "HEAD"].includes(request.method)) {
        // Bulk download of stored originals as a streamed ZIP. Same session
        // auth as every photo route, so the same account on another device
        // or in the Capacitor shell (native origin + cross-site cookie)
        // sees and downloads exactly its own photos.
        const prepared = await photoService.prepareArchive(account, {
          babyId: url.searchParams.get("babyId") ?? "",
          scope: url.searchParams.get("scope") ?? "all",
          month: url.searchParams.get("month") ?? undefined,
          date: url.searchParams.get("date") ?? undefined,
        });
        const headers = {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="${prepared.filename}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Photo-Count": String(prepared.count),
          // Streamed ZIP has no Content-Length; the summed originals size
          // lets the client pick blob-share vs large-file handling upfront.
          "X-Archive-Total-Bytes": String(prepared.totalBytes),
        };
        if (request.method === "HEAD") {
          response.writeHead(200, headers);
          return response.end();
        }
        response.writeHead(200, headers);
        const write = (chunk) => new Promise((resolveWrite, rejectWrite) => {
          if (response.destroyed || response.writableEnded) {
            rejectWrite(new Error("download aborted"));
            return;
          }
          if (response.write(chunk)) resolveWrite();
          else response.once("drain", resolveWrite);
        });
        try {
          await photoService.streamArchive(prepared, write);
        } catch {
          // Headers are already sent; the only honest signal left is to cut
          // the stream so the client sees an incomplete download.
          response.destroy();
          return undefined;
        }
        return response.end();
      }
      if (pathname === "/api/photos" && request.method === "GET") {
        const photos = await photoService.list(account, {
          babyId: url.searchParams.get("babyId") ?? "",
          date: url.searchParams.get("date") ?? "",
        });
        return sendJson(response, 200, { photos });
      }
      if (pathname === "/api/photos" && request.method === "POST") {
        // Base64 original (<=3 MB) + thumbnail (<=512 KB) plus JSON overhead.
        const body = await readJson(request, 5_000_000);
        const photo = await photoService.upload(account, body);
        return sendJson(response, 201, photo);
      }
      if (pathname === "/api/photos/video/init" && request.method === "POST") {
        // Declaration + JPEG thumbnail frame only (<=512 KB base64). The
        // reply carries presigned per-part PUT URLs; the browser uploads
        // the video bytes straight to R2, never through this service.
        const body = await readJson(request, 1_000_000);
        return sendJson(response, 201, await photoService.initVideoUpload(account, body));
      }
      const videoSegments = pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
      if (videoSegments.length === 5 && videoSegments[2] === "video" &&
          videoSegments[4] === "complete" && request.method === "POST") {
        const body = await readJson(request, 65_536);
        return sendJson(response, 201, await photoService.completeVideoUpload(account, videoSegments[3], body));
      }
      if (videoSegments.length === 5 && videoSegments[2] === "video" &&
          videoSegments[4] === "abort" && request.method === "POST") {
        return sendJson(response, 200, await photoService.abortVideoUpload(account, videoSegments[3]));
      }
      if (pathname === "/api/photos/merge" && request.method === "POST") {
        const body = await readJson(request, 16_384);
        return sendJson(response, 200, await photoService.mergeBabyPhotos(account, body?.sourceBabyId, body?.targetBabyId));
      }
      const segments = pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
      if (segments.length === 4 && segments[2] === "baby" && request.method === "DELETE") {
        return sendJson(response, 200, await photoService.deleteBabyPhotos(account, segments[3]));
      }
      if (segments.length === 4 && ["GET", "HEAD"].includes(request.method) && segments[3] === "thumbnail") {
        const image = await photoService.getImage(account, segments[2], "thumbnail");
        const etag = `"${image.photo.id}-thumbnail"`;
        const headers = {
          "Content-Type": "image/jpeg",
          "Content-Length": image.body.length,
          "Content-Disposition": `inline; filename="${image.photo.localDate}-thumbnail.jpg"`,
          "Cache-Control": "private, max-age=31536000, immutable",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
        };
        if (request.headers["if-none-match"] === etag) {
          response.writeHead(304, headers);
          return response.end();
        }
        response.writeHead(200, headers);
        return response.end(request.method === "HEAD" ? undefined : image.body);
      }
      if (segments.length === 4 && ["GET", "HEAD"].includes(request.method) && segments[3] === "original") {
        // Video originals redirect to a presigned R2 URL after the session
        // check, so playback, seeking (Range) and downloads run
        // browser-direct and never consume Render bandwidth. ?url=1 returns
        // that URL as JSON instead (the Capacitor shell and the download
        // flow fetch it with credentials, then talk to R2 directly).
        // Compressed photo originals (<=3 MB) keep streaming through here,
        // which keeps the viewer's credentialed blob fetch working.
        // ?download=1 signs an attachment disposition with the dated
        // filename (.jpg for photos, .mov/.mp4/... for videos).
        const download = url.searchParams.get("download") === "1";
        if (request.method === "GET" && url.searchParams.get("url") === "1") {
          const result = await photoService.getOriginalUrl(account, segments[2], { download });
          return sendJson(response, 200, {
            url: result.url,
            filename: result.filename,
            contentType: result.photo.contentType,
            sizeBytes: result.photo.sizeBytes,
            mediaType: result.photo.mediaType,
            expiresAt: result.expiresAt,
          });
        }
        if (request.method === "HEAD") {
          const photo = await photoService.getOriginal(account, segments[2]);
          response.writeHead(200, {
            "Content-Type": photo.contentType,
            "Content-Length": photo.sizeBytes,
            "Accept-Ranges": "bytes",
            "Content-Disposition": download
              ? `attachment; filename="${photoDownloadFilename(photo)}"`
              : `inline; filename="${photoDownloadFilename(photo)}"`,
            "Cache-Control": download ? "no-store" : "private, max-age=31536000, immutable",
            ETag: `"${photo.id}-original"`,
            "X-Content-Type-Options": "nosniff",
          });
          return response.end();
        }
        const original = await photoService.getOriginal(account, segments[2]);
        if (original.mediaType === "video") {
          const result = await photoService.getOriginalUrl(account, segments[2], { download });
          response.writeHead(302, {
            Location: result.url,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          return response.end();
        }
        const result = await photoService.getOriginalStream(account, segments[2], request.headers.range ?? null);
        if (result.status === 416) {
          response.writeHead(416, {
            "Content-Range": result.contentRange,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          return response.end();
        }
        const etag = `"${result.photo.id}-original"`;
        const headers = {
          "Content-Type": result.contentType,
          "Content-Length": result.contentLength,
          "Accept-Ranges": "bytes",
          "Content-Disposition": download
            ? `attachment; filename="${photoDownloadFilename(result.photo)}"`
            : `inline; filename="${photoDownloadFilename(result.photo)}"`,
          "Cache-Control": download ? "no-store" : "private, max-age=31536000, immutable",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
          ...(result.contentRange ? { "Content-Range": result.contentRange } : {}),
        };
        if (!download && !result.contentRange && request.headers["if-none-match"] === etag) {
          // Drain/cancel the upstream body we will not send.
          if (result.body && typeof result.body.cancel === "function") await result.body.cancel().catch(() => undefined);
          response.writeHead(304, headers);
          return response.end();
        }
        response.writeHead(result.status, headers);
        try {
          const source = Array.isArray(result.body) ? Readable.from(result.body) : Readable.fromWeb(result.body);
          await pipeline(source, response);
        } catch {
          response.destroy();
        }
        return undefined;
      }
      if (segments.length === 3 && request.method === "DELETE") {
        return sendJson(response, 200, await photoService.deletePhoto(account, segments[2]));
      }
      return sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      return fail(error, error.status === 413 ? "照片太大，请重新选择照片" : "照片服务暂不可用");
    }
  }

  if (pathname === "/api/baby-care" || pathname === "/api/admin/import-local") {
    if (request.method !== "GET" && !sameOrigin(request) && !crossSite) return sendJson(response, 403, { error: "Forbidden" });
    if (pathname === "/api/admin/import-local" && request.method !== "POST") return sendJson(response, 405, { error: "Method not allowed" });
    if (pathname === "/api/baby-care" && !["GET", "PUT", "DELETE"].includes(request.method)) {
      return sendJson(response, 405, { error: "Method not allowed" });
    }
    try {
      if (request.method === "GET") {
        await writeQueue;
        const db = await loadDb();
        const session = findSession(db, token);
        if (!session) return sendJson(response, 401, { error: "未登录" });
        if (session.role === "viewer") {
          return sendJson(response, 403, { error: "观看模式只能查看宝宝资料和照片/视频，不能查看护理记录" });
        }
        return sendJson(response, 200, session.account.snapshot);
      }
      {
        const session = findSession(await loadDb(), token);
        if (!session) return sendJson(response, 401, { error: "未登录" });
        if (session.role === "viewer") return sendJson(response, 403, { error: "观看模式只能查看宝宝资料和照片/视频，不能查看或修改护理记录" });
      }
      const body = request.method === "PUT" || pathname === "/api/admin/import-local"
        ? await readJson(request, maxPayloadBytes)
        : null;
      const importing = pathname === "/api/admin/import-local";
      const candidate = body === null ? null : migrateBabyCareSnapshot(body);
      if ((request.method === "PUT" || importing) && candidate === null && (body !== null || importing)) {
        return sendJson(response, 400, { error: "Invalid state" });
      }
      const result = await withDb((db) => {
        const session = findSession(db, token);
        if (!session) throw Object.assign(new Error("未登录"), { status: 401, publicMessage: "未登录" });
        if (session.role === "viewer") {
          throw Object.assign(new Error("观看模式只能查看宝宝资料和照片/视频，不能查看或修改护理记录"), { status: 403, publicMessage: "观看模式只能查看宝宝资料和照片/视频，不能查看或修改护理记录" });
        }
        const account = session.account;
        if (importing && account.snapshot !== null) {
          throw Object.assign(new Error("Remote state already exists"), { status: 409 });
        }
        if (!importing) assertBaseRevision(request, account.snapshot);
        account.snapshot = request.method === "DELETE" ? null : candidate;
        return account.snapshot;
      });
      return sendJson(response, 200, importing ? { imported: true } : result);
    } catch (error) {
      return fail(error, error.status === 409 ? "Remote state already exists; import refused"
        : error.status === 413 ? "Payload too large"
        : error.status === 400 ? "Invalid JSON" : "Unable to access state");
    }
  }
  if (pathname.startsWith("/api/")) return sendJson(response, 404, { error: "Not found" });
  return serveStatic(request, response, pathname);
});
server.listen(port, host, () => {
  const address = server.address();
  const listeningPort = address && typeof address === "object" ? address.port : port;
  console.log(`Baby-care app server listening on http://${host}:${listeningPort} (${configuredD1.length ? "Cloudflare D1" : "local JSON"} storage)`);
});
