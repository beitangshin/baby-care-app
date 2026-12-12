const API_BASE = "https://api.cloudflare.com/client/v4";

export function createD1Store({ accountId, databaseId, apiToken, fetchImpl = globalThis.fetch }) {
  if (!accountId || !databaseId || !apiToken) throw new Error("D1_ACCOUNT_ID, D1_DATABASE_ID and D1_API_TOKEN are required");
  const endpoint = `${API_BASE}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

  async function query(sql, params = []) {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(10000),
    });
    let payload;
    try { payload = await response.json(); } catch { throw new Error("Cloudflare D1 returned invalid JSON"); }
    if (!response.ok || payload?.success !== true || !Array.isArray(payload.result)) {
      throw new Error(`Cloudflare D1 request failed (HTTP ${response.status})`);
    }
    return payload.result[0]?.results ?? [];
  }

  return {
    async initialize() {
      await query("CREATE TABLE IF NOT EXISTS baby_care_state (id INTEGER PRIMARY KEY CHECK (id = 1), snapshot_json TEXT NOT NULL, updated_at TEXT NOT NULL)");
    },
    async readState() {
      const rows = await query("SELECT snapshot_json FROM baby_care_state WHERE id = 1");
      if (!rows.length) return null;
      try { return JSON.parse(rows[0].snapshot_json); }
      catch { throw new Error("Cloudflare D1 contains invalid baby-care JSON"); }
    },
    async writeState(snapshot) {
      await query(
        "INSERT INTO baby_care_state (id, snapshot_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at",
        [JSON.stringify(snapshot), new Date().toISOString()],
      );
    },
    async clearState() {
      await query("DELETE FROM baby_care_state WHERE id = 1");
    },
    query,
  };
}
