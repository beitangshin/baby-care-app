import { API_BASE } from "./apiBase";

export interface AuthStatus {
  authenticated: boolean;
  username: string | null;
  needsSetup: boolean;
  hasLegacyData: boolean;
}

async function authRequest(path: string, body?: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    method: body === undefined ? "GET" : "POST",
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
    needsSetup: payload.needsSetup === true,
    hasLegacyData: payload.hasLegacyData === true,
  };
}

export async function login(username: string, password: string): Promise<string> {
  const payload = await authRequest("/api/auth/login", { username, password });
  return String(payload.username ?? username);
}

export async function register(username: string, password: string): Promise<{ username: string; adoptedLegacyData: boolean }> {
  const payload = await authRequest("/api/auth/register", { username, password });
  return {
    username: String(payload.username ?? username),
    adoptedLegacyData: payload.adoptedLegacyData === true,
  };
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
