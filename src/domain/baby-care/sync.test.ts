import { describe, expect, it } from "vitest";
import { BabyCareService } from "./service";
import { BabyCareRevisionConflictError } from "./remoteStorage";
import type { BabyCareRepository, BabyCareSnapshot } from "./types";

/**
 * In-memory stand-in for the shared server: one stored snapshot, and each
 * client instance remembers the revision it last saw. Saving from a stale
 * base raises the same conflict the real API returns as HTTP 409.
 */
class SharedServer {
  snapshot: BabyCareSnapshot | null = null;

  client(): BabyCareRepository {
    let base: { generation: number; revision: number } | null | undefined;
    return {
      load: async () => {
        base = this.snapshot
          ? { generation: this.snapshot.generation, revision: this.snapshot.revision }
          : null;
        return this.snapshot ? structuredClone(this.snapshot) : null;
      },
      save: async (snapshot) => {
        const current = this.snapshot
          ? { generation: this.snapshot.generation, revision: this.snapshot.revision }
          : null;
        if (base !== undefined && JSON.stringify(base) !== JSON.stringify(current)) {
          throw new BabyCareRevisionConflictError();
        }
        this.snapshot = structuredClone(snapshot);
        base = { generation: snapshot.generation, revision: snapshot.revision };
      },
      clear: async () => {
        this.snapshot = null;
        base = null;
      },
    };
  }
}

function makeService(server: SharedServer, prefix: string) {
  let nextId = 0;
  return new BabyCareService(server.client(), {
    idFactory: () => `${prefix}-${++nextId}`,
    clock: () => 1_700_000_000_000,
  });
}

const babyInput = (displayName: string) => ({
  displayName,
  birthDate: "2026-01-02",
  birthTime: null,
  timeZone: "UTC",
});

describe("multi-device sync", () => {
  it("refresh picks up changes written by another device", async () => {
    const server = new SharedServer();
    const phone = makeService(server, "phone");
    const laptop = makeService(server, "laptop");
    await Promise.all([phone.ready(), laptop.ready()]);

    await expect(laptop.refresh()).resolves.toBe(false);
    await phone.addBaby(babyInput("小宝"));
    await expect(laptop.refresh()).resolves.toBe(true);
    expect(laptop.listBabies().map((baby) => baby.displayName)).toEqual(["小宝"]);
    await expect(laptop.refresh()).resolves.toBe(false);
  });

  it("reapplies a write on top of the fresh snapshot after a conflict", async () => {
    const server = new SharedServer();
    const phone = makeService(server, "phone");
    const laptop = makeService(server, "laptop");
    await Promise.all([phone.ready(), laptop.ready()]);

    // Both devices start from the empty snapshot; the phone writes first.
    await phone.addBaby(babyInput("小宝"));
    // The laptop's write is based on the stale empty snapshot. It must not
    // overwrite the phone's baby: the service reloads and retries.
    await laptop.addBaby(babyInput("二宝"));

    expect(laptop.listBabies().map((baby) => baby.displayName).sort()).toEqual(["二宝", "小宝"]);
    await phone.refresh();
    expect(phone.listBabies()).toHaveLength(2);
    expect(server.snapshot?.revision).toBe(2);
  });

  it("keeps both devices' events when they log at the same time", async () => {
    const server = new SharedServer();
    const phone = makeService(server, "phone");
    const laptop = makeService(server, "laptop");
    await Promise.all([phone.ready(), laptop.ready()]);
    const baby = await phone.addBaby(babyInput("小宝"));
    await laptop.refresh();

    await phone.addEvent({ babyId: baby.id, category: "feeding", localDate: "2026-01-02", localTime: "08:00" });
    // Laptop has not refreshed since the feeding was logged.
    await laptop.addEvent({ babyId: baby.id, category: "diaper", localDate: "2026-01-02", localTime: "08:05" });

    expect(laptop.listEvents(baby.id).map((event) => event.category).sort()).toEqual(["diaper", "feeding"]);
  });
});
