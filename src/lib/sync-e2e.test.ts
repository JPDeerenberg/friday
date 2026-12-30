import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SyncHarness } from "./sync-e2e-harness.ts";

describe("sync e2e harness (Phase 0)", () => {
  it("runs a device step per process and finds the pushed remote document", async () => {
    const sim = new SyncHarness();
    try {
      sim.createDevice({
        id: "alpha",
        syncDeviceId: "ffff-alpha",
        xpDeviceId: "ffff-alpha",
        settings: { startPage: "calendar", compactView: true },
      });
      const run = sim.sync("alpha");
      assert.equal(run.ok, true, run.error);
      assert.ok((run.result?.pushed ?? 0) > 0);
      const remote = await sim.readRemoteDoc();
      assert.ok(remote);
      const startPage = remote.entries.find(
        (e) => e.key === "settings.startPage",
      );
      assert.equal(startPage?.value, "calendar");
      assert.ok(sim.readCalendar().length > 0);
      const snap = sim.snapshot("alpha", ["startPage", "compactView"]);
      assert.equal(snap.settings.startPage, "calendar");
      assert.equal(snap.settings.compactView, true);
      assert.equal(snap.syncSettings?.deviceId, "ffff-alpha");
    } finally {
      sim.cleanup();
    }
  });
});
