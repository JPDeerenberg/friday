import { describe, it } from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import {
  loadScheduleItems,
  reconcileHomeworkItems,
  saveScheduleItems,
  validateScheduleItem,
} from "./web-ai-schedule-store.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

function item(patch: Partial<AiScheduleItem> = {}): AiScheduleItem {
  return {
    id: "hw-1",
    title: "Huiswerk Wiskunde",
    description: null,
    item_type: "assignment_work",
    start: "2026-12-15T16:00:00",
    end: "2026-12-15T16:30:00",
    status: "planned",
    urgency: 3,
    related_assignment_id: 42,
    related_calendar_event_id: null,
    related_subject: "Wiskunde",
    estimated_minutes: 30,
    duration_source: "user_entered",
    source: "user",
    created_at: "2026-12-15T09:00:00",
    updated_at: "2026-12-15T09:05:00",
    completed_at: null,
    ...patch,
  };
}

describe("S-7 homework sync fields + completion + cleanup", () => {
  it("web plan store round-trips duration, related_assignment_id and completion state", async () => {
    const placeholder = item();
    const completed = item({
      id: "hw-done",
      related_assignment_id: 7,
      related_calendar_event_id: 777,
      status: "completed",
      completed_at: "2026-12-15T16:25:00",
      updated_at: "2026-12-15T16:25:00",
    });
    validateScheduleItem(placeholder);
    validateScheduleItem(completed);
    await saveScheduleItems([placeholder, completed]);
    const loaded = await loadScheduleItems();
    const byId = new Map(loaded.map((i) => [i.id, i]));
    assert.equal(byId.get("hw-1")?.related_assignment_id, 42);
    assert.equal(byId.get("hw-1")?.estimated_minutes, 30);
    assert.equal(byId.get("hw-1")?.duration_source, "user_entered");
    assert.equal(byId.get("hw-1")?.start, "2026-12-15T16:00:00");
    assert.equal(byId.get("hw-1")?.end, "2026-12-15T16:30:00");
    assert.equal(byId.get("hw-done")?.status, "completed");
    assert.equal(byId.get("hw-done")?.completed_at, "2026-12-15T16:25:00");
    assert.equal(byId.get("hw-done")?.related_calendar_event_id, 777);
  });

  it("reconcile cleans dead auto homework but keeps user placeholders and completed items", () => {
    const deadAuto = item({
      id: "hw-auto-dead",
      source: "auto",
      related_assignment_id: 99,
      duration_source: "ai_estimated",
    });
    const userPlaceholder = item({
      id: "work-42-manual",
      source: "user",
      related_assignment_id: 42,
    });
    const completedAuto = item({
      id: "hw-auto-done",
      source: "auto",
      status: "completed",
      completed_at: "2026-12-15T16:25:00",
      related_assignment_id: 99,
    });
    const liveAuto = item({
      id: "hw-auto-live",
      source: "ai_chat",
      related_assignment_id: 7,
    });
    const res = reconcileHomeworkItems(
      [deadAuto, userPlaceholder, completedAuto, liveAuto],
      { liveAssignmentIds: new Set([42, 7]), liveHomeworkEventIds: null },
    );
    assert.deepEqual(res.removed, ["hw-auto-dead"]);
    assert.deepEqual(
      res.items.map((i) => i.id),
      ["work-42-manual", "hw-auto-done", "hw-auto-live"],
    );
    // Cleanup is deterministic and idempotent on the live list.
    const again = reconcileHomeworkItems(res.items, {
      liveAssignmentIds: new Set([42, 7]),
      liveHomeworkEventIds: null,
    });
    assert.deepEqual(again.removed, []);
  });
});
