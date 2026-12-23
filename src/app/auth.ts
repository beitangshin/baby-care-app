import { API_BASE } from "./apiBase";

export type AuthRole = "owner" | "viewer";

export interface AuthStatus {
  authenticated: boolean;
  username: string | null;
  role: AuthRole | null;
  hasViewerPassword: boolean;
  needsSetup: boolean;
  hasLegacyData: boolean;
}

export interface AuthResult {
  username: string;
  role: AuthRole;
  hasViewerPassword: boolean;
}

function parseRole(value: unknown): AuthRole {
  return value === "viewer" ? "viewer" : "owner";
}

async function authRequest(path: string, body?: unknown, method?: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: body === undefined ? { Accept: "application/json" } : { "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof payload.error === "string" ? payload.error : `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

export async function fetchAuthStatus(): Promise<AuthStatus> {
  const payload = await authRequest("/api/auth/status");
  return {
    authenticated: payload.authenticated === true,
    username: typeof payload.username === "string" ? payload.username : null,
    role: payload.authenticated === true ? parseRole(payload.role) : null,
    hasViewerPassword: payload.hasViewerPassword === true,
    needsSetup: payload.needsSetup === true,
    hasLegacyData: payload.hasLegacyData === true,
  };
}

export async function login(username: string, password: string): Promise<AuthResult> {
  const payload = await authRequest("/api/auth/login", { username, password });
  return {
    username: String(payload.username ?? username),
    role: parseRole(payload.role),
    hasViewerPassword: payload.hasViewerPassword === true,
  };
}

export async function register(username: string, password: string): Promise<AuthResult & { adoptedLegacyData: boolean }> {
  const payload = await authRequest("/api/auth/register", { username, password });
  return {
    username: String(payload.username ?? username),
    role: parseRole(payload.role),
    hasViewerPassword: payload.hasViewerPassword === true,
    adoptedLegacyData: payload.adoptedLegacyData === true,
  };
}

/** Owner-only: set/replace the read-only viewer password. */
export async function setViewerPassword(password: string): Promise<void> {
  await authRequest("/api/auth/viewer-password", { password });
}

/** Owner-only: remove the viewer password (revokes viewer sessions). */
export async function clearViewerPassword(): Promise<void> {
  await authRequest("/api/auth/viewer-password", undefined, "DELETE");
}

export async function logout(): Promise<void> {
  await authRequest("/api/auth/logout", {});
}

export async function deleteAccount(password: string): Promise<void> {
  const response = await fetch(`${API_BASE}/api/auth/account`, {
    credentials: "include",
    method: "DELETE",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ password }),
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof payload.error === "string" ? payload.error : `注销失败（HTTP ${response.status}）`);
  }
}
