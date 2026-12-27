/**
 * Router parity: shared cases must resolve to the same packs on TS and Rust.
 * Rust half: `src-tauri/src/ai/router.rs` tests.
 */
import test from "node:test";
import assert from "node:assert";

import CASES from "../../shared/ai-spec/router-cases.json" with { type: "json" };
import {
  ROUTER_PACKS,
  packForTool,
  routePacks,
  toolCountByPack,
} from "./ai-router.ts";

test("router cases select the expected packs", () => {
  for (const c of CASES.cases) {
    const packs = routePacks(c.message, c.page);
    for (const expected of c.expectedIncludes) {
      assert.ok(
        packs.includes(expected as never),
        `${c.message} -> ${packs.join(",")} mist ${expected}`,
      );
    }
    for (const excluded of c.expectedExcludes ?? []) {
      assert.ok(
        !packs.includes(excluded as never),
        `${c.message} -> ${packs.join(",")} bevat onverwachts ${excluded}`,
      );
    }
    assert.strictEqual(packs[0], "core");
  }
});

test("every pack has tools except the tests pack", () => {
  const counts = toolCountByPack();
  for (const pack of ROUTER_PACKS) {
    // Reminders arrive in Phase 6; tests has no dedicated tool by design.
    if (pack === "tests" || pack === "reminders") continue;
    assert.ok((counts[pack] ?? 0) > 0, `pack ${pack} has no tools`);
  }
});

test("tool pack lookup matches the spec", () => {
  assert.strictEqual(packForTool("get_calendar_events"), "calendar");
  assert.strictEqual(packForTool("get_assignments"), "homework");
  assert.strictEqual(packForTool("get_ai_schedule"), "plan");
  assert.strictEqual(packForTool("get_absences"), "info");
  assert.strictEqual(packForTool("search_everything"), "search");
});

test("lite tool cap trims whole packs, never core", () => {
  const packs = routePacks("Mijn cijfer en gemiddelde?", undefined, [], 8);
  assert.strictEqual(packs[0], "core");
  assert.ok(packs.includes("grades"));
  assert.ok(!packs.includes("calendar"), packs.join(","));
});

test("previous packs keep follow-ups working", () => {
  const packs = routePacks("En dan?", undefined, ["grades"], 999);
  assert.ok(packs.includes("grades"));
});
