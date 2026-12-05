import { createServer } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const port = Number(process.env.BABY_CARE_DATA_PORT ?? 8787);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const statePath = join(root, "data", "baby-care.json");
let writeQueue = Promise.resolve();

async function readState() {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// Keep the wire format aligned with migrateBabyCareSnapshot in src/domain/baby-care/storage.ts.
const categories = new Set(["feeding", "sleep", "diaper", "medicine", "note"]);

function validTimeZone(value) {
  if (typeof value !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function migrateBabyCareSnapshot(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || value.schemaVersion !== 1 ||
      !Number.isFinite(value.revision) || !Number.isFinite(value.generation) ||
      !Array.isArray(value.babies) || !Array.isArray(value.events) ||
      !Array.isArray(value.notes) || !Array.isArray(value.reminders) ||
      !value.settings || typeof value.settings !== "object" ||
      !validTimeZone(value.settings.timeZone) ||
      ![0, 1].includes(value.settings.weekStartsOn) ||
      typeof value.settings.remindersEnabled !== "boolean" ||
      !Number.isFinite(value.settings.updatedAt)) return null;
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
      (item.occurrenceId === null || typeof item.occurrenceId === "string") &&
      Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt) &&
      (item.deletedAt === null || Number.isFinite(item.deletedAt)))) return null;
  if (!value.notes.every((item) => item && typeof item.id === "string" && typeof item.babyId === "string" &&
      typeof item.body === "string" && item.body.trim() && Number.isFinite(item.createdAt) &&
      Number.isFinite(item.updatedAt) && (item.deletedAt === null || Number.isFinite(item.deletedAt)))) return null;
  if (!value.reminders.every((item) => item && typeof item.id === "string" && typeof item.eventId === "string" &&
      Number.isFinite(item.triggerAt) && typeof item.enabled === "boolean" &&
      (item.deliveredAt === null || Number.isFinite(item.deliveredAt)) && Number.isFinite(item.createdAt) &&
      Number.isFinite(item.updatedAt))) return null;
  return value;
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(payload);
}

const server = createServer(async (request, response) => {
  if (request.url !== "/api/baby-care") return sendJson(response, 404, { error: "Not found" });
  if (request.method === "GET") {
    try {
      await writeQueue;
      return sendJson(response, 200, await readState());
    }
    catch { return sendJson(response, 500, { error: "Unable to read state" }); }
  }
  if (request.method === "DELETE") {
    writeQueue = writeQueue.catch(() => undefined).then(async () => {
      await mkdir(dirname(statePath), { recursive: true });
      const temporaryPath = `${statePath}.${process.pid}.tmp`;
      await writeFile(temporaryPath, "null\n", "utf8");
      await rename(temporaryPath, statePath);
    });
    await writeQueue;
    return sendJson(response, 200, null);
  }
  if (request.method !== "PUT") return sendJson(response, 405, { error: "Method not allowed" });
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) return sendJson(response, 413, { error: "Payload too large" });
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const candidate = migrateBabyCareSnapshot(JSON.parse(text));
    if (candidate === null && text.trim() !== "null") return sendJson(response, 400, { error: "Invalid state" });
    writeQueue = writeQueue.catch(() => undefined).then(async () => {
      await mkdir(dirname(statePath), { recursive: true });
      const temporaryPath = `${statePath}.${process.pid}.tmp`;
      await writeFile(temporaryPath, JSON.stringify(candidate, null, 2) + "\n", "utf8");
      await rename(temporaryPath, statePath);
    });
    await writeQueue;
    return sendJson(response, 200, candidate);
  } catch { return sendJson(response, 400, { error: "Invalid JSON" }); }
});

// Bind locally: Vite proxies /api to this process, while Vite itself is the LAN entrypoint.
const host = process.env.BABY_CARE_DATA_HOST ?? "127.0.0.1";
server.listen(port, host, () => console.log(`Baby-care data server listening on http://${host}:${port}`));
