import { describe, expect, it, vi } from "vitest";
import { createD1Store } from "./d1-store.mjs";
import { checkBaseRevision, formatBaseRevision } from "./sync-protocol.mjs";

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

describe("sync base-revision check", () => {
  it("accepts legacy clients without a header", () => {
    expect(checkBaseRevision(undefined, snapshot)).toEqual({ ok: true });
    expect(checkBaseRevision(undefined, null)).toEqual({ ok: true });
  });

  it("accepts a matching base and rejects a stale one", () => {
    expect(formatBaseRevision(snapshot)).toBe("1:2");
    expect(checkBaseRevision("1:2", snapshot)).toEqual({ ok: true });
    expect(checkBaseRevision("1:1", snapshot)).toEqual({ ok: false, conflict: true, current: "1:2" });
    expect(checkBaseRevision("none", null)).toEqual({ ok: true });
    expect(checkBaseRevision("none", snapshot)).toEqual({ ok: false, conflict: true, current: "1:2" });
    expect(checkBaseRevision("1:2", null)).toEqual({ ok: false, conflict: true, current: "none" });
  });

  it("rejects malformed headers", () => {
    expect(checkBaseRevision("abc", snapshot)).toEqual({ ok: false, malformed: true });
    expect(checkBaseRevision("1", snapshot)).toEqual({ ok: false, malformed: true });
    expect(checkBaseRevision("-1:2", snapshot)).toEqual({ ok: false, malformed: true });
  });
});

import {
  authenticate, createAccount, createSession, deleteAccount, deleteSession, emptyDb,
  findSessionAccount, normalizeDb, parseSessionCookie, sessionCookie,
} from "./auth.mjs";

const migrate = (value) => (value && value.schemaVersion === 1 ? value : null);

describe("accounts and sessions", () => {
  it("adopts legacy shared data into the first registered account", () => {
    const db = normalizeDb(snapshot, migrate);
    expect(db.accounts).toHaveLength(0);
    expect(db.legacySnapshot).toEqual(snapshot);
    const { account, adoptedLegacyData } = createAccount(db, "mom", "password-123");
    expect(adoptedLegacyData).toBe(true);
    expect(account.snapshot).toEqual(snapshot);
    expect(db.legacySnapshot).toBeNull();
    const second = createAccount(db, "dad", "password-456");
    expect(second.adoptedLegacyData).toBe(false);
    expect(second.account.snapshot).toBeNull();
  });

  it("rejects duplicate usernames and weak credentials", () => {
    const db = emptyDb();
    createAccount(db, "Mom", "password-123");
    expect(() => createAccount(db, "mom", "password-456")).toThrow("已被注册");
    expect(() => createAccount(db, "ab", "password-123")).toThrow("用户名");
    expect(() => createAccount(db, "valid_name", "short")).toThrow("密码至少 8 位");
  });

  it("authenticates only with the correct password", () => {
    const db = emptyDb();
    const { account } = createAccount(db, "mom", "password-123");
    expect(authenticate(db, "MOM", "password-123")?.id).toBe(account.id);
    expect(authenticate(db, "mom", "wrong-password")).toBeNull();
    expect(authenticate(db, "nobody", "password-123")).toBeNull();
    expect(account.passwordHash).not.toContain("password-123");
  });

  it("creates, resolves, expires and deletes sessions", () => {
    const db = emptyDb();
    const { account } = createAccount(db, "mom", "password-123");
    const token = createSession(db, account.id, 1_000);
    expect(findSessionAccount(db, token, 2_000)?.id).toBe(account.id);
    expect(findSessionAccount(db, token, 1_000 + 31 * 24 * 60 * 60_000)).toBeNull();
    expect(findSessionAccount(db, "bogus", 2_000)).toBeNull();
    deleteSession(db, token);
    expect(findSessionAccount(db, token, 2_000)).toBeNull();
    expect(parseSessionCookie(sessionCookie(token, true))).toBe(token);
    expect(sessionCookie(token, true)).toContain("HttpOnly");
    expect(sessionCookie(token, true)).toContain("Secure");
  });

  it("keeps account snapshots isolated in a normalized db", () => {
    const db = emptyDb();
    const a = createAccount(db, "mom", "password-123").account;
    const b = createAccount(db, "dad", "password-456").account;
    a.snapshot = snapshot;
    const roundTripped = normalizeDb(JSON.parse(JSON.stringify(db)), migrate);
    expect(roundTripped.accounts.find((item) => item.id === a.id).snapshot).toEqual(snapshot);
    expect(roundTripped.accounts.find((item) => item.id === b.id).snapshot).toBeNull();
    expect(normalizeDb({ nonsense: true }, migrate)).toBeNull();
  });
});

describe("delete account", () => {
  it("removes the account, its data and sessions only", () => {
    const db = emptyDb();
    const mom = createAccount(db, "mom", "password-123").account;
    const dad = createAccount(db, "dad", "password-456").account;
    mom.snapshot = snapshot;
    const token = createSession(db, mom.id);
    expect(deleteAccount(db, mom.id)).toBe(true);
    expect(db.accounts.map((item) => item.id)).toEqual([dad.id]);
    expect(findSessionAccount(db, token)).toBeNull();
    expect(authenticate(db, "mom", "password-123")).toBeNull();
    expect(deleteAccount(db, mom.id)).toBe(false);
  });
});
