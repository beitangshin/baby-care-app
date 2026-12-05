import type { BabyCareRepository, BabyCareSnapshot, OutboxEntry } from "./types";
import { migrateBabyCareSnapshot } from "./storage";

export interface RemoteBabyCareRepositoryOptions {
  fetch?: typeof globalThis.fetch;
  endpoint?: string;
}

export const BABY_CARE_API_PATH = "/api/baby-care";

/** Repository backed by the same-origin LAN data API. */
export class RemoteBabyCareRepository implements BabyCareRepository {
  private readonly request: typeof globalThis.fetch;
  private readonly endpoint: string;

  constructor(options: RemoteBabyCareRepositoryOptions = {}) {
    this.request = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.endpoint = options.endpoint ?? BABY_CARE_API_PATH;
  }

  async load(): Promise<BabyCareSnapshot | null> {
    const response = await this.request(this.endpoint, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`远程存储读取失败（HTTP ${response.status}）`);
    const payload: unknown = await response.json();
    const migrated = migrateBabyCareSnapshot(payload);
    if (migrated === null && payload !== null) throw new Error("远程存储数据无效");
    return migrated;
  }

  async save(snapshot: BabyCareSnapshot, _outbox: OutboxEntry[] = []): Promise<void> {
    const response = await this.request(this.endpoint, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(snapshot),
    });
    if (!response.ok) throw new Error(`远程存储写入失败（HTTP ${response.status}）`);
  }

  async clear(): Promise<void> {
    const response = await this.request(this.endpoint, { method: "DELETE", headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`远程存储清除失败（HTTP ${response.status}）`);
  }

  async listOutbox(): Promise<OutboxEntry[]> { return []; }
  async acknowledgeOutbox(_ids: string[]): Promise<void> {}
}
