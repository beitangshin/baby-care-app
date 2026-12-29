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
  authenticate, clearViewerPassword, createAccount, createSession, deleteAccount, deleteSession,
  emptyDb, findSession, findSessionAccount, hasViewerPassword, normalizeDb, parseSessionCookie,
  sessionCookie, setViewerPassword,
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
    expect(authenticate(db, "MOM", "password-123")).toEqual({ account, role: "owner" });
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

describe("viewer (read-only) password", () => {
  it("logs in as viewer with the viewer password and owner with the main password", () => {
    const db = emptyDb();
    const { account } = createAccount(db, "mom", "password-123");
    expect(hasViewerPassword(account)).toBe(false);
    setViewerPassword(db, account, "viewer-pass-1");
    expect(hasViewerPassword(account)).toBe(true);
    expect(account.viewerPasswordHash).not.toContain("viewer-pass-1");
    expect(authenticate(db, "mom", "password-123")?.role).toBe("owner");
    expect(authenticate(db, "mom", "viewer-pass-1")).toEqual({ account, role: "viewer" });
    expect(authenticate(db, "mom", "wrong-password")).toBeNull();
    const token = createSession(db, account.id, 1_000, "viewer");
    expect(findSession(db, token, 2_000)).toEqual({ account, role: "viewer" });
  });

  it("rejects a viewer password equal to the main password or too short", () => {
    const db = emptyDb();
    const { account } = createAccount(db, "mom", "password-123");
    expect(() => setViewerPassword(db, account, "password-123")).toThrow("不能与登录密码相同");
    expect(() => setViewerPassword(db, account, "short")).toThrow("至少 8 位");
    expect(hasViewerPassword(account)).toBe(false);
  });

  it("clearing the viewer password blocks viewer login and revokes viewer sessions", () => {
    const db = emptyDb();
    const { account } = createAccount(db, "mom", "password-123");
    setViewerPassword(db, account, "viewer-pass-1");
    const viewerToken = createSession(db, account.id, 1_000, "viewer");
    const ownerToken = createSession(db, account.id, 1_000, "owner");
    clearViewerPassword(db, account);
    expect(hasViewerPassword(account)).toBe(false);
    expect(authenticate(db, "mom", "viewer-pass-1")).toBeNull();
    expect(findSession(db, viewerToken, 2_000)).toBeNull();
    expect(findSession(db, ownerToken, 2_000)?.role).toBe("owner");
  });

  it("treats legacy sessions without a role as owner and survives a db round-trip", () => {
    const db = emptyDb();
    const { account } = createAccount(db, "mom", "password-123");
    setViewerPassword(db, account, "viewer-pass-1");
    const token = createSession(db, account.id, 1_000);
    delete db.sessions[0].role;
    expect(findSession(db, token, 2_000)?.role).toBe("owner");
    const roundTripped = normalizeDb(JSON.parse(JSON.stringify(db)), migrate);
    expect(authenticate(roundTripped, "mom", "viewer-pass-1")?.role).toBe("viewer");
    expect(findSession(roundTripped, token, 2_000)?.role).toBe("owner");
  });
});

describe("viewer mode over HTTP", () => {
  it("viewer sees only baby profile and photos; records and every write are 403", async () => {
    const { spawn } = await import("node:child_process");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "baby-care-viewer-"));
    const child = spawn(process.execPath, ["scripts/baby-care-data-server.mjs"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: "0", HOST: "127.0.0.1", BABY_CARE_DATA_FILE: join(dir, "data.json"), BABY_CARE_PHOTO_METADATA_FILE: join(dir, "photos.json"), D1_ACCOUNT_ID: "", D1_DATABASE_ID: "", D1_API_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const base = await new Promise((resolveBase, rejectBase) => {
        let buffer = "";
        child.stdout.on("data", (chunk) => {
          buffer += chunk;
          const match = buffer.match(/127\.0\.0\.1:(\d+)/);
          if (match) resolveBase(`http://127.0.0.1:${match[1]}`);
        });
        child.on("exit", () => rejectBase(new Error("server exited early")));
        setTimeout(() => rejectBase(new Error("server start timeout")), 10_000);
      });
      const call = async (path, { method = "GET", cookie, body } = {}) => {
        const response = await fetch(`${base}${path}`, {
          method,
          headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, json: await response.json().catch(() => null), cookie: response.headers.get("set-cookie")?.split(";")[0] };
      };
      const registered = await call("/api/auth/register", { method: "POST", body: { username: "mom", password: "password-123" } });
      expect(registered.status).toBe(201);
      expect(registered.json).toMatchObject({ role: "owner", hasViewerPassword: false });
      const owner = registered.cookie;
      expect((await call("/api/auth/viewer-password", { method: "POST", cookie: owner, body: { password: "password-123" } })).status).toBe(400);
      const setViewer = await call("/api/auth/viewer-password", { method: "POST", cookie: owner, body: { password: "viewer-pass-1" } });
      expect(setViewer.json).toMatchObject({ ok: true, hasViewerPassword: true });

      const viewerLogin = await call("/api/auth/login", { method: "POST", body: { username: "mom", password: "viewer-pass-1" } });
      expect(viewerLogin.status).toBe(200);
      expect(viewerLogin.json).toMatchObject({ role: "viewer", hasViewerPassword: false });
      const viewer = viewerLogin.cookie;
      const status = await call("/api/auth/status", { cookie: viewer });
      expect(status.json).toMatchObject({ authenticated: true, role: "viewer", hasViewerPassword: false });

      // Owner stores a baby plus a care record first.
      const ownerSnapshot = { ...snapshot, babies: [{ id: "b1", displayName: "逍遥", birthDate: "2026-12-14", birthTime: null, timeZone: "UTC", archivedAt: null, createdAt: 1, updatedAt: 1 }], events: [{ id: "e0", babyId: "b1", category: "feeding", startsAt: 1, localDate: "2026-12-27", localTime: "08:00", timeZone: "UTC", durationMinutes: null, endedAt: null, feedingMethod: "bottle", side: null, amountMl: 60, diaperKind: null, waistCm: null, systolic: null, diastolic: null, pulse: null, note: null, completed: true, recurrence: null, occurrenceId: null, createdAt: 1, updatedAt: 1, deletedAt: null }] };
      expect((await call("/api/baby-care", { method: "PUT", cookie: owner, body: ownerSnapshot })).status).toBe(200);
      expect((await call("/api/baby-care", { cookie: owner })).status).toBe(200);

      // Records are owner-only now, even for reading.
      expect((await call("/api/baby-care", { cookie: viewer })).status).toBe(403);
      // Minimal baby profile stays available for photo browsing/switching,
      // with no record data attached.
      const viewerBabies = await call("/api/photos/babies", { cookie: viewer });
      expect(viewerBabies.status).toBe(200);
      expect(viewerBabies.json).toEqual({ babies: [{ id: "b1", displayName: "逍遥", birthDate: "2026-12-14" }] });
      expect((await call("/api/photos/status", { cookie: viewer })).status).toBe(200);
      // Photo list/counts stay available (503 only because photo storage
      // is unconfigured in this test, never 403).
      expect((await call("/api/photos?babyId=b1&date=2026-12-27", { cookie: viewer })).status).not.toBe(403);
      expect((await call("/api/photos/counts?babyId=b1&from=2026-12-01&to=2026-12-31", { cookie: viewer })).status).not.toBe(403);
      // Photo downloads stay available to viewers (503 here only because
      // photo storage is unconfigured in this test, never 403).
      expect((await call("/api/photos/archive?babyId=x&scope=all", { cookie: viewer })).status).not.toBe(403);
      const bpSnapshot = { ...snapshot, events: [{ id: "e1", babyId: "b1", category: "bloodPressure", startsAt: 1, localDate: "2026-12-27", localTime: "08:00", timeZone: "UTC", durationMinutes: null, endedAt: null, feedingMethod: null, side: null, amountMl: null, diaperKind: null, waistCm: null, systolic: 140, diastolic: 81, pulse: 73, note: null, completed: true, recurrence: null, occurrenceId: null, createdAt: 1, updatedAt: 1, deletedAt: null }] };
      expect((await call("/api/baby-care", { method: "PUT", cookie: viewer, body: bpSnapshot })).status).toBe(403);
      expect((await call("/api/baby-care", { method: "DELETE", cookie: viewer })).status).toBe(403);
      expect((await call("/api/admin/import-local", { method: "POST", cookie: viewer, body: snapshot })).status).toBe(403);
      expect((await call("/api/photos", { method: "POST", cookie: viewer, body: {} })).status).toBe(403);
      expect((await call("/api/photos/merge", { method: "POST", cookie: viewer, body: {} })).status).toBe(403);
      expect((await call("/api/photos/video/init", { method: "POST", cookie: viewer, body: {} })).status).toBe(403);
      expect((await call("/api/photos/video/some-id/complete", { method: "POST", cookie: viewer, body: {} })).status).toBe(403);
      expect((await call("/api/photos/video/some-id/abort", { method: "POST", cookie: viewer, body: {} })).status).toBe(403);
      expect((await call("/api/photos/some-id", { method: "DELETE", cookie: viewer })).status).toBe(403);
      expect((await call("/api/auth/viewer-password", { method: "POST", cookie: viewer, body: { password: "viewer-pass-2" } })).status).toBe(403);
      expect((await call("/api/auth/viewer-password", { method: "DELETE", cookie: viewer })).status).toBe(403);
      expect((await call("/api/auth/account", { method: "DELETE", cookie: viewer, body: { password: "viewer-pass-1" } })).status).toBe(403);
      expect((await call("/api/auth/logout", { method: "POST", cookie: viewer, body: {} })).status).toBe(200);

      expect((await call("/api/auth/viewer-password", { method: "DELETE", cookie: owner })).json).toMatchObject({ hasViewerPassword: false });
      expect((await call("/api/auth/login", { method: "POST", body: { username: "mom", password: "viewer-pass-1" } })).status).toBe(401);
    } finally {
      child.kill();
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
