import type { BabyCareRepository, BabyCareSnapshot, OutboxEntry } from "./types";
import { migrateBabyCareSnapshot } from "./storage";
import { API_BASE } from "../../app/apiBase";

export interface RemoteBabyCareRepositoryOptions {
  fetch?: typeof globalThis.fetch;
  endpoint?: string;
}

export const BABY_CARE_API_PATH = `${API_BASE}/api/baby-care`;
export const BASE_REVISION_HEADER = "X-Baby-Care-Base-Revision";

/**
 * Thrown when the server snapshot moved on since this client loaded it
 * (another device wrote first). The service catches this, reloads, and
 * reapplies the change on top of the fresh snapshot.
 */
export class BabyCareRevisionConflictError extends Error {
  readonly code = "BABY_CARE_REVISION_CONFLICT";
  constructor(message = "数据已被其他设备更新") {
    super(message);
    this.name = "BabyCareRevisionConflictError";
  }
}

export function isRevisionConflict(error: unknown): boolean {
  return (
    error instanceof BabyCareRevisionConflictError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "BABY_CARE_REVISION_CONFLICT")
  );
}

/** Repository backed by the same-origin LAN data API. */
export class RemoteBabyCareRepository implements BabyCareRepository {
  private readonly request: typeof globalThis.fetch;
  private readonly endpoint: string;
  // Snapshot identity this client last saw on the server. `undefined`
  // means "never loaded", in which case writes go out without a base
  // revision and keep the legacy last-writer-wins behavior.
  private base: { generation: number; revision: number } | null | undefined;

  constructor(options: RemoteBabyCareRepositoryOptions = {}) {
    this.request = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.endpoint = options.endpoint ?? BABY_CARE_API_PATH;
  }

  private baseHeader(): Record<string, string> {
    if (this.base === undefined) return {};
    return {
      [BASE_REVISION_HEADER]: this.base === null ? "none" : `${this.base.generation}:${this.base.revision}`,
    };
  }

  async load(): Promise<BabyCareSnapshot | null> {
    const response = await this.request(this.endpoint, { credentials: "include", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`远程存储读取失败（HTTP ${response.status}）`);
    const payload: unknown = await response.json();
    const migrated = migrateBabyCareSnapshot(payload);
    if (migrated === null && payload !== null) throw new Error("远程存储数据无效");
    this.base = migrated ? { generation: migrated.generation, revision: migrated.revision } : null;
    return migrated;
  }

  async save(snapshot: BabyCareSnapshot, _outbox: OutboxEntry[] = []): Promise<void> {
    const response = await this.request(this.endpoint, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...this.baseHeader() },
      body: JSON.stringify(snapshot),
    });
    if (response.status === 409) throw new BabyCareRevisionConflictError();
    if (!response.ok) throw new Error(`远程存储写入失败（HTTP ${response.status}）`);
    this.base = { generation: snapshot.generation, revision: snapshot.revision };
  }

  async clear(): Promise<void> {
    const response = await this.request(this.endpoint, {
      method: "DELETE",
      credentials: "include",
      headers: { Accept: "application/json", ...this.baseHeader() },
    });
    if (response.status === 409) throw new BabyCareRevisionConflictError();
    if (!response.ok) throw new Error(`远程存储清除失败（HTTP ${response.status}）`);
    this.base = null;
  }

  async listOutbox(): Promise<OutboxEntry[]> { return []; }
  async acknowledgeOutbox(_ids: string[]): Promise<void> {}
}
