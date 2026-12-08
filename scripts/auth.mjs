import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE_NAME = "baby_care_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function createAuth({ password = "", secret = "", secureCookies = true, now = () => Date.now() }) {
  if (Boolean(password) !== Boolean(secret)) throw new Error("BABY_CARE_ACCESS_PASSWORD and BABY_CARE_SESSION_SECRET must be configured together");
  const required = Boolean(password);
  const attempts = new Map();

  function sign(payload) {
    return createHmac("sha256", secret).update(payload).digest("base64url");
  }
  function cookieHeader(value, maxAge) {
    return `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureCookies ? "; Secure" : ""}`;
  }
  function equalText(left, right) {
    const a = createHash("sha256").update(String(left)).digest();
    const b = createHash("sha256").update(String(right)).digest();
    return timingSafeEqual(a, b);
  }
  function sessionCookie() {
    const cookie = (this?.headers?.cookie ?? "").split(";").map((item) => item.trim()).find((item) => item.startsWith(`${SESSION_COOKIE_NAME}=`));
    if (!cookie) return false;
    const value = cookie.slice(SESSION_COOKIE_NAME.length + 1);
    const separator = value.lastIndexOf(".");
    if (separator < 1) return false;
    const payload = value.slice(0, separator);
    const signature = value.slice(separator + 1);
    if (!equalText(signature, sign(payload))) return false;
    try {
      const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      return Number.isFinite(session.expiresAt) && session.expiresAt > now();
    } catch { return false; }
  }

  return {
    required,
    isAuthorized(request) { return !required || sessionCookie.call(request); },
    login(remoteAddress, candidate) {
      const key = remoteAddress || "unknown";
      const current = attempts.get(key) ?? { count: 0, resetAt: now() + 15 * 60 * 1000 };
      if (current.resetAt <= now()) { current.count = 0; current.resetAt = now() + 15 * 60 * 1000; }
      if (current.count >= 8) return { ok: false, limited: true };
      if (!equalText(candidate, password)) {
        current.count += 1;
        attempts.set(key, current);
        return { ok: false, limited: false };
      }
      attempts.delete(key);
      if (!required) return { ok: true, cookie: "" };
      const payload = Buffer.from(JSON.stringify({ expiresAt: now() + SESSION_TTL_SECONDS * 1000 })).toString("base64url");
      return { ok: true, cookie: cookieHeader(`${payload}.${sign(payload)}`, SESSION_TTL_SECONDS) };
    },
    logoutCookie() { return cookieHeader("", 0); },
  };
}
