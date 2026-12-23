import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * Account store kept inside the single persisted JSON document.
 *
 * Shape (version 2):
 * {
 *   version: 2,
 *   accounts: [{ id, username, passwordSalt, passwordHash, createdAt, snapshot,
 *                viewerPasswordSalt?, viewerPasswordHash? }],
 *   sessions: [{ tokenHash, accountId, expiresAt, role? }],
 *
 * An account may carry an optional viewer password: logging in with the
 * same username but the viewer password yields a read-only "viewer"
 * session instead of the full "owner" session. Sessions written before
 * viewer mode existed have no role and count as owner.
 *   legacySnapshot: <pre-auth shared snapshot awaiting adoption> | null,
 * }
 *
 * Data written before authentication existed is a bare snapshot. It is
 * wrapped as `legacySnapshot` and adopted by the first account that
 * registers, so existing family data is preserved instead of orphaned.
 */

export const SESSION_COOKIE = "baby_care_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

export function emptyDb() {
  return { version: 2, accounts: [], sessions: [], legacySnapshot: null };
}

/** Normalize whatever was persisted into a version-2 db, or null if invalid. */
export function normalizeDb(raw, migrateSnapshot) {
  if (raw === null || raw === undefined) return emptyDb();
  if (typeof raw !== "object") return null;
  if (raw.version === 2) {
    if (!Array.isArray(raw.accounts) || !Array.isArray(raw.sessions)) return null;
    const accounts = [];
    for (const account of raw.accounts) {
      if (!account || typeof account.id !== "string" || typeof account.username !== "string" ||
          typeof account.passwordSalt !== "string" || typeof account.passwordHash !== "string") return null;
      const snapshot = account.snapshot === null || account.snapshot === undefined
        ? null
        : migrateSnapshot(account.snapshot);
      if (snapshot === null && account.snapshot !== null && account.snapshot !== undefined) return null;
      const normalized = { ...account, snapshot };
      if (typeof normalized.viewerPasswordSalt !== "string" || typeof normalized.viewerPasswordHash !== "string") {
        delete normalized.viewerPasswordSalt;
        delete normalized.viewerPasswordHash;
      }
      accounts.push(normalized);
    }
    const sessions = raw.sessions.filter(
      (session) => session && typeof session.tokenHash === "string" &&
        typeof session.accountId === "string" && Number.isFinite(session.expiresAt),
    );
    const legacySnapshot = raw.legacySnapshot ? migrateSnapshot(raw.legacySnapshot) : null;
    if (raw.legacySnapshot && legacySnapshot === null) return null;
    return { version: 2, accounts, sessions, legacySnapshot };
  }
  const legacy = migrateSnapshot(raw);
  if (legacy === null) return null;
  return { version: 2, accounts: [], sessions: [], legacySnapshot: legacy };
}

export function validateCredentials(username, password) {
  if (typeof username !== "string" || !/^[\p{L}\p{N}_.-]{3,32}$/u.test(username.trim())) {
    return "用户名需为 3–32 位字母、数字或 _.-";
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    return "密码至少 8 位";
  }
  return null;
}

function hashPassword(password, saltHex) {
  return scryptSync(password, Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1 }).toString("hex");
}

const DUMMY_SALT = "00".repeat(16);
const DUMMY_HASH = hashPassword("dummy-password-for-timing", DUMMY_SALT);

function authError(status, message) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}

export function createAccount(db, username, password, now = Date.now()) {
  const problem = validateCredentials(username, password);
  if (problem) throw authError(400, problem);
  const name = username.trim();
  if (db.accounts.some((account) => account.username.toLowerCase() === name.toLowerCase())) {
    throw authError(409, "该用户名已被注册");
  }
  const passwordSalt = randomBytes(16).toString("hex");
  const adoptedLegacyData = db.legacySnapshot !== null;
  const account = {
    id: randomBytes(16).toString("hex"),
    username: name,
    passwordSalt,
    passwordHash: hashPassword(password, passwordSalt),
    createdAt: now,
    snapshot: db.legacySnapshot,
  };
  db.legacySnapshot = null;
  db.accounts.push(account);
  return { account, adoptedLegacyData };
}

function passwordMatches(password, salt, expectedHash) {
  const candidate = hashPassword(typeof password === "string" ? password : "", salt);
  return timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(expectedHash, "hex"));
}

/**
 * Verify credentials. The main password yields role "owner"; if it does
 * not match and a viewer password is set, that yields role "viewer".
 * Returns { account, role } or null.
 */
export function authenticate(db, username, password) {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  const account = db.accounts.find((item) => item.username.toLowerCase() === name) ?? null;
  if (!account) {
    passwordMatches(password, DUMMY_SALT, DUMMY_HASH);
    return null;
  }
  if (passwordMatches(password, account.passwordSalt, account.passwordHash)) {
    return { account, role: "owner" };
  }
  if (account.viewerPasswordSalt && account.viewerPasswordHash &&
      passwordMatches(password, account.viewerPasswordSalt, account.viewerPasswordHash)) {
    return { account, role: "viewer" };
  }
  return null;
}

export function hasViewerPassword(account) {
  return Boolean(account?.viewerPasswordSalt && account?.viewerPasswordHash);
}

/** Set/replace the viewer password; existing viewer sessions are revoked. */
export function setViewerPassword(db, account, password) {
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    throw authError(400, "观看密码至少 8 位");
  }
  if (authenticate(db, account.username, password)?.role === "owner") {
    throw authError(400, "观看密码不能与登录密码相同");
  }
  account.viewerPasswordSalt = randomBytes(16).toString("hex");
  account.viewerPasswordHash = hashPassword(password, account.viewerPasswordSalt);
  db.sessions = db.sessions.filter(
    (session) => !(session.accountId === account.id && session.role === "viewer"),
  );
}

/** Remove the viewer password and revoke any live viewer sessions. */
export function clearViewerPassword(db, account) {
  delete account.viewerPasswordSalt;
  delete account.viewerPasswordHash;
  db.sessions = db.sessions.filter(
    (session) => !(session.accountId === account.id && session.role === "viewer"),
  );
}

function tokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function createSession(db, accountId, now = Date.now(), role = "owner") {
  const token = randomBytes(32).toString("base64url");
  db.sessions = db.sessions.filter((session) => session.expiresAt > now);
  db.sessions.push({ tokenHash: tokenHash(token), accountId, expiresAt: now + SESSION_TTL_MS, role });
  return token;
}

/** Resolve a session token to { account, role }; legacy sessions are owner. */
export function findSession(db, token, now = Date.now()) {
  if (!token) return null;
  const hash = tokenHash(token);
  const session = db.sessions.find((item) => item.tokenHash === hash && item.expiresAt > now);
  if (!session) return null;
  const account = db.accounts.find((item) => item.id === session.accountId) ?? null;
  if (!account) return null;
  return { account, role: session.role === "viewer" ? "viewer" : "owner" };
}

export function findSessionAccount(db, token, now = Date.now()) {
  return findSession(db, token, now)?.account ?? null;
}

export function deleteSession(db, token) {
  if (!token) return;
  const hash = tokenHash(token);
  db.sessions = db.sessions.filter((session) => session.tokenHash !== hash);
}

export function sessionCookie(token, secure, sameSite = "Lax") {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "Path=/",
    `SameSite=${sameSite}`,
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(secure, sameSite = "Lax") {
  const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "Path=/", `SameSite=${sameSite}`, "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function parseSessionCookie(header) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return rest.join("=") || null;
  }
  return null;
}

/** Permanently remove an account, its snapshot and all its sessions. */
export function deleteAccount(db, accountId) {
  const before = db.accounts.length;
  db.accounts = db.accounts.filter((account) => account.id !== accountId);
  db.sessions = db.sessions.filter((session) => session.accountId !== accountId);
  return db.accounts.length < before;
}
