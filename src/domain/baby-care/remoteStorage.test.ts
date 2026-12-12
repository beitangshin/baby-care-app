import { describe, expect, it, vi } from "vitest";
import { BabyCareRevisionConflictError, RemoteBabyCareRepository } from "./remoteStorage";
import type { BabyCareSnapshot } from "./types";

const snapshot: BabyCareSnapshot = {
  schemaVersion: 1, revision: 2, generation: 1, babies: [], events: [], notes: [], reminders: [],
  settings: { timeZone: "UTC", weekStartsOn: 1, remindersEnabled: true, updatedAt: 10 },
};

const response = (body: unknown, ok = true, status = 200): Response => ({
  ok, status, json: async () => body,
} as Response);

describe("RemoteBabyCareRepository", () => {
  it("loads and migrates a snapshot from the API", async () => {
    const request = vi.fn().mockResolvedValue(response(snapshot));
    const repository = new RemoteBabyCareRepository({ fetch: request as typeof fetch });
    await expect(repository.load()).resolves.toEqual(snapshot);
    expect(request).toHaveBeenCalledWith("/api/baby-care", { credentials: "include", headers: { Accept: "application/json" } });
  });

  it("saves snapshots with PUT and rejects failed responses", async () => {
    const request = vi.fn().mockResolvedValue(response(snapshot));
    const repository = new RemoteBabyCareRepository({ fetch: request as typeof fetch });
    await repository.save(snapshot);
    expect(request).toHaveBeenCalledWith("/api/baby-care", expect.objectContaining({ method: "PUT", body: JSON.stringify(snapshot) }));

    request.mockResolvedValueOnce(response({ error: "offline" }, false, 503));
    await expect(repository.load()).rejects.toThrow("HTTP 503");
  });

  it("clears the shared state with DELETE", async () => {
    const request = vi.fn().mockResolvedValue(response(null));
    const repository = new RemoteBabyCareRepository({ fetch: request as typeof fetch });
    await repository.clear();
    expect(request).toHaveBeenCalledWith("/api/baby-care", { method: "DELETE", credentials: "include", headers: { Accept: "application/json" } });
  });

  it("returns null for an empty server state and rejects malformed data", async () => {
    const request = vi.fn().mockResolvedValueOnce(response(null)).mockResolvedValueOnce(response({ nope: true }));
    const repository = new RemoteBabyCareRepository({ fetch: request as typeof fetch });
    await expect(repository.load()).resolves.toBeNull();
    await expect(repository.load()).rejects.toThrow("远程存储数据无效");
  });

  it("sends the loaded revision as the write base and surfaces 409 as a conflict", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(response(snapshot))
      .mockResolvedValueOnce(response({ ...snapshot, revision: 3 }))
      .mockResolvedValueOnce(response({ error: "Revision conflict", current: "1:4" }, false, 409));
    const repository = new RemoteBabyCareRepository({ fetch: request as typeof fetch });

    await repository.load();
    await repository.save({ ...snapshot, revision: 3 });
    expect(request.mock.calls[1]?.[1]?.headers["X-Baby-Care-Base-Revision"]).toBe("1:2");

    // Next write is based on revision 3; the server has moved to 4.
    await expect(repository.save({ ...snapshot, revision: 4 })).rejects.toBeInstanceOf(BabyCareRevisionConflictError);
    expect(request.mock.calls[2]?.[1]?.headers["X-Baby-Care-Base-Revision"]).toBe("1:3");
  });

  it("sends base 'none' after loading an empty server", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(response(null))
      .mockResolvedValueOnce(response(snapshot));
    const repository = new RemoteBabyCareRepository({ fetch: request as typeof fetch });
    await repository.load();
    await repository.save(snapshot);
    expect(request.mock.calls[1]?.[1]?.headers["X-Baby-Care-Base-Revision"]).toBe("none");
  });
});
