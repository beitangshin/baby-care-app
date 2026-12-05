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
function migrateBabyCareSnapshot(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || value.schemaVersion !== 1 ||
      !Number.isFinite(value.revision) || !Number.isFinite(value.generation) ||
      !Array.isArray(value.babies) || !Array.isArray(value.events) ||
      !Array.isArray(value.notes) || !Array.isArray(value.reminders) ||
      !value.settings || typeof value.settings !== "object" ||
      typeof value.settings.timeZone !== "string" ||
      ![0, 1].includes(value.settings.weekStartsOn) ||
      typeof value.settings.remindersEnabled !== "boolean" ||
      !Number.isFinite(value.settings.updatedAt)) return null;
  if (!value.babies.every((item) => item && typeof item.id === "string" && typeof item.displayName === "string" &&
      typeof item.birthDate === "string" && (item.birthTime === null || typeof item.birthTime === "string") &&
      typeof item.timeZone === "string" && (item.archivedAt === null || Number.isFinite(item.archivedAt)) &&
      Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt))) return null;
  if (!value.events.every((item) => item && typeof item.id === "string" && typeof item.babyId === "string" &&
      typeof item.category === "string" && Number.isFinite(item.startsAt) && typeof item.localDate === "string" &&
      typeof item.localTime === "string" && typeof item.timeZone === "string" &&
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
  if (request.url !== "/api/state") return sendJson(response, 404, { error: "Not found" });
  if (request.method === "GET") {
    try { return sendJson(response, 200, await readState()); }
    catch { return sendJson(response, 500, { error: "Unable to read state" }); }
  }
  if (request.method !== "PUT") return sendJson(response, 405, { error: "Method not allowed" });
  try {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
      if (Buffer.concat(chunks).length > 10 * 1024 * 1024) return sendJson(response, 413, { error: "Payload too large" });
    }
    const candidate = migrateBabyCareSnapshot(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (candidate === null && Buffer.concat(chunks).toString("utf8").trim() !== "null") return sendJson(response, 400, { error: "Invalid state" });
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

server.listen(port, "127.0.0.1", () => console.log(`Baby-care data server listening on http://127.0.0.1:${port}`));
