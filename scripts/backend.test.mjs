import { describe, expect, it, vi } from "vitest";
import { createAuth, SESSION_COOKIE_NAME } from "./auth.mjs";
import { createD1Store } from "./d1-store.mjs";

const snapshot = { schemaVersion: 1, revision: 2, generation: 1, babies: [], events: [], notes: [], reminders: [], settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 1 } };
const d1Response = (results = [], success = true, status = 200) => ({ ok: status < 400, status, json: async () => ({ success, result: [{ results }] }) });

describe("Cloudflare D1 store", () => {
  it("creates schema, reads, writes and clears only the singleton snapshot row", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(d1Response())
      .mockResolvedValueOnce(d1Response([{ snapshot_json: JSON.stringify(snapshot) }]))
      .mockResolvedValueOnce(d1Response())
      .mockResolvedValueOnce(d1Response());
    const store = createD1Store({ accountId: "acct", databaseId: "db", apiToken: "secret", fetchImpl: request });
    await store.initialize();
    await expect(store.readState()).resolves.toEqual(snapshot);
    await store.writeState(snapshot);
    await store.clearState();
    expect(request.mock.calls[0][1].body).toContain("CREATE TABLE IF NOT EXISTS baby_care_state");
    expect(JSON.parse(request.mock.calls[2][1].body).params[0]).toBe(JSON.stringify(snapshot));
    expect(request.mock.calls[2][1].headers.Authorization).toBe("Bearer secret");
    expect(request.mock.calls[3][1].body).toContain("DELETE FROM baby_care_state");
  });

  it("does not treat D1 API failures as an empty database", async () => {
    const request = vi.fn().mockResolvedValue(d1Response([], false, 403));
    const store = createD1Store({ accountId: "acct", databaseId: "db", apiToken: "secret", fetchImpl: request });
    await expect(store.readState()).rejects.toThrow("HTTP 403");
  });
});

describe("password session auth", () => {
  it("issues a signed HttpOnly, Secure, SameSite cookie and expires it", () => {
    let now = 1000;
    const auth = createAuth({ password: "a-long-family-password", secret: "s".repeat(40), now: () => now });
    const result = auth.login("client", "a-long-family-password");
    expect(result.ok).toBe(true);
    expect(result.cookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(result.cookie).toContain("HttpOnly");
    expect(result.cookie).toContain("Secure");
    expect(result.cookie).toContain("SameSite=Strict");
    const request = { headers: { cookie: result.cookie.split(";")[0] } };
    expect(auth.isAuthorized(request)).toBe(true);
    expect(auth.isAuthorized({ headers: { cookie: `${SESSION_COOKIE_NAME}=forged` } })).toBe(false);
    now += 8 * 24 * 60 * 60 * 1000;
    expect(auth.isAuthorized(request)).toBe(false);
  });

  it("rate limits repeated wrong passwords and rejects partial configuration", () => {
    const auth = createAuth({ password: "a-long-family-password", secret: "s".repeat(40) });
    for (let attempt = 0; attempt < 8; attempt += 1) expect(auth.login("client", "wrong").limited).toBe(false);
    expect(auth.login("client", "wrong")).toMatchObject({ ok: false, limited: true });
    expect(() => createAuth({ password: "password", secret: "" })).toThrow("configured together");
  });
});
