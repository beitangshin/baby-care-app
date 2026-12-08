import { createServer } from "node:http";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createAuth } from "./auth.mjs";
import { createD1Store } from "./d1-store.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const statePath = process.env.BABY_CARE_DATA_FILE ? resolve(process.env.BABY_CARE_DATA_FILE) : join(root, "data", "baby-care.json");
const distPath = join(root, "dist");
const port = Number(process.env.PORT ?? process.env.BABY_CARE_DATA_PORT ?? 8787);
const host = process.env.HOST ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : process.env.BABY_CARE_DATA_HOST ?? "127.0.0.1");
let writeQueue = Promise.resolve();

// Keep the wire format aligned with migrateBabyCareSnapshot in src/domain/baby-care/storage.ts.
const categories = new Set(["feeding", "sleep", "diaper", "medicine", "note"]);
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
      categories.has(item.category) && Number.isFinite(item.startsAt) && typeof item.localDate === "string" &&
      typeof item.localTime === "string" && validTimeZone(item.timeZone) &&
      (item.durationMinutes === null || Number.isFinite(item.durationMinutes)) &&
      (item.note === null || typeof item.note === "string") && typeof item.completed === "boolean" &&
      (item.recurrence === null || typeof item.recurrence === "object") &&
      (item.occurrenceId === null || typeof item.occurrenceId === "string") && Number.isFinite(item.createdAt) &&
      Number.isFinite(item.updatedAt) && (item.deletedAt === null || Number.isFinite(item.deletedAt)))) return false;
  if (!value.notes.every((item) => item && typeof item.id === "string" && typeof item.babyId === "string" &&
      typeof item.body === "string" && item.body.trim() && Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt) &&
      (item.deletedAt === null || Number.isFinite(item.deletedAt)))) return false;
  if (!value.reminders.every((item) => item && typeof item.id === "string" && typeof item.eventId === "string" &&
      Number.isFinite(item.triggerAt) && typeof item.enabled === "boolean" &&
      (item.deliveredAt === null || Number.isFinite(item.deliveredAt)) && Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt))) return false;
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
  if (!process.env.BABY_CARE_ACCESS_PASSWORD || !process.env.BABY_CARE_SESSION_SECRET) throw new Error("D1 mode requires BABY_CARE_ACCESS_PASSWORD and BABY_CARE_SESSION_SECRET");
  if (process.env.BABY_CARE_ACCESS_PASSWORD.length < 12 || process.env.BABY_CARE_SESSION_SECRET.length < 32) throw new Error("Access password must be at least 12 characters and session secret at least 32 characters");
  store = createD1Store({ accountId: process.env.D1_ACCOUNT_ID, databaseId: process.env.D1_DATABASE_ID, apiToken: process.env.D1_API_TOKEN });
} else store = await createLocalStore();
await store.initialize();

const auth = createAuth({
  password: process.env.BABY_CARE_ACCESS_PASSWORD ?? "",
  secret: process.env.BABY_CARE_SESSION_SECRET ?? "",
  secureCookies: process.env.NODE_ENV === "production",
});
function sendJson(response, status, body, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
  response.end(JSON.stringify(body));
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
    response.writeHead(200, { "Content-Type": types[extname(filePath)] ?? "application/octet-stream", "Cache-Control": filePath.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch { sendJson(response, 503, { error: "Application assets unavailable" }); }
}

const server = createServer(async (request, response) => {
  let pathname;
  try { pathname = new URL(request.url ?? "/", "http://localhost").pathname; }
  catch { return sendJson(response, 400, { error: "Invalid URL" }); }
  if (pathname === "/healthz" && request.method === "GET") return sendJson(response, 200, { ok: true });
  if (pathname === "/api/auth/session" && request.method === "GET") return sendJson(response, 200, { required: auth.required, authenticated: auth.isAuthorized(request) });
  if (pathname === "/api/auth/login" && request.method === "POST") {
    try {
      const body = await readJson(request, 4096);
      const result = auth.login(request.socket.remoteAddress, body?.password);
      if (result.limited) return sendJson(response, 429, { error: "Too many attempts" });
      if (!result.ok) return sendJson(response, 401, { error: "密码不正确" });
      return sendJson(response, 200, { ok: true }, result.cookie ? { "Set-Cookie": result.cookie } : {});
    } catch (error) { return sendJson(response, error.status ?? 400, { error: error.status === 413 ? "Payload too large" : "Invalid request" }); }
  }
  if (pathname === "/api/auth/logout" && request.method === "POST") return sendJson(response, 200, { ok: true }, { "Set-Cookie": auth.logoutCookie() });
  if (pathname === "/api/baby-care" || pathname === "/api/admin/import-local") {
    if (!auth.isAuthorized(request)) return sendJson(response, 401, { error: "Authentication required" });
    if (pathname === "/api/admin/import-local" && request.method !== "POST") return sendJson(response, 405, { error: "Method not allowed" });
    if (pathname === "/api/baby-care" && request.method === "GET") {
      try { await writeQueue; return sendJson(response, 200, await store.readState()); }
      catch { return sendJson(response, 503, { error: "Unable to read state" }); }
    }
    if (pathname === "/api/baby-care" && request.method === "DELETE") {
      writeQueue = writeQueue.catch(() => undefined).then(() => store.clearState());
      try { await writeQueue; return sendJson(response, 200, null); }
      catch { return sendJson(response, 503, { error: "Unable to clear state" }); }
    }
    if ((pathname === "/api/baby-care" && request.method === "PUT") || pathname === "/api/admin/import-local") {
      try {
        const body = await readJson(request, maxPayloadBytes);
        const candidate = migrateBabyCareSnapshot(body);
        const importing = pathname === "/api/admin/import-local";
        if (candidate === null && (body !== null || importing)) return sendJson(response, 400, { error: "Invalid state" });
        writeQueue = writeQueue.catch(() => undefined).then(async () => {
          if (importing && await store.readState() !== null) throw Object.assign(new Error("Remote state already exists"), { status: 409 });
          await store.writeState(candidate);
        });
        await writeQueue;
        return sendJson(response, 200, importing ? { imported: true } : candidate);
      } catch (error) { return sendJson(response, error.status ?? 503, { error: error.status === 409 ? "Remote state already exists; import refused" : error.status === 413 ? "Payload too large" : error.status === 400 ? "Invalid JSON" : "Unable to write state" }); }
    }
    return sendJson(response, 405, { error: "Method not allowed" });
  }
  return serveStatic(request, response, pathname);
});
server.listen(port, host, () => {
  const address = server.address();
  const listeningPort = address && typeof address === "object" ? address.port : port;
  console.log(`Baby-care app server listening on http://${host}:${listeningPort} (${configuredD1.length ? "Cloudflare D1" : "local JSON"} storage)`);
});
