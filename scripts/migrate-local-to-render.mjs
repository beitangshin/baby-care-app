import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dataPath = fileURLToPath(new URL("../data/baby-care.json", import.meta.url));
const baseUrl = process.env.BABY_CARE_MIGRATION_URL?.replace(/\/$/, "");
const password = process.env.BABY_CARE_ACCESS_PASSWORD;
if (!baseUrl || !password) {
  console.error("Set BABY_CARE_MIGRATION_URL and BABY_CARE_ACCESS_PASSWORD before running this command.");
  process.exit(1);
}

const text = await readFile(dataPath, "utf8");
const snapshot = JSON.parse(text);
if (!snapshot || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.babies) || !Array.isArray(snapshot.events)) {
  throw new Error("Local JSON snapshot is missing or invalid; source file was not modified.");
}
const login = await fetch(`${baseUrl}/api/auth/login`, {
  method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
  body: JSON.stringify({ password }),
});
if (!login.ok) throw new Error(`Login failed (HTTP ${login.status}); local JSON snapshot was not modified.`);
const cookie = login.headers.get("set-cookie")?.split(";")[0];
if (!cookie) throw new Error("Server did not issue a session cookie; local JSON snapshot was not modified.");

const response = await fetch(`${baseUrl}/api/admin/import-local`, {
  method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", Accept: "application/json" },
  body: text,
});
if (response.status === 409) throw new Error("Remote data already exists. Import refused; local JSON snapshot was not modified.");
if (!response.ok) throw new Error(`Import failed (HTTP ${response.status}); local JSON snapshot was not modified.`);
console.log(`Imported the validated local snapshot to ${baseUrl}. The local JSON source was preserved.`);
