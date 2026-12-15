import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decodeSyncChunks,
  encodeSyncDoc,
  parseSyncChunk,
} from "./sync-codec.ts";
import {
  compactPlanItemsForSync,
  normalizeWallClockString,
  sanitizePlanSyncItem,
} from "./sync-merge.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";
import type { SyncDoc } from "./sync-types.ts";

const DAY = 24 * 60 * 60 * 1000;

function planItem(patch: Partial<AiScheduleItem> = {}): AiScheduleItem {
  return {
    id: "item-homework-1",
    title: "Huiswerk Wiskunde",
    description: "Opgaven 4 t/m 8",
    item_type: "assignment_work",
    start: "2026-12-15T16:00:00",
    end: "2026-12-15T16:45:00",
    status: "planned",
    urgency: 3,
    related_assignment_id: 12345,
    related_calendar_event_id: null,
    related_subject: "Wiskunde",
    estimated_minutes: 45,
    duration_source: "user_entered",
    source: "user",
    created_at: "2026-12-15T09:05:00",
    updated_at: "2026-12-15T09:10:00",
    completed_at: null,
    ...patch,
  };
}

function syncDoc(entries: SyncDoc["entries"]): SyncDoc {
  return {
    version: 2,
    docId: "friday-1-test",
    schoolYear: "2026",
    device: "device-a",
    updatedAt: 1_700_000_000_000,
    entries,
  };
}

describe("S-4 plan wall-clock strings are opaque and timezone-independent", () => {
  it("preserves naive wall-clock strings byte-for-byte through the sync codec", async () => {
    const item = planItem();
    const completed = planItem({
      id: "item-completed",
      status: "completed",
      completed_at: "2026-12-15T16:20:00",
      updated_at: "2026-12-15T16:20:00",
    });
    const doc = syncDoc([
      {
        key: `plan.${item.id}`,
        category: "plan",
        rev: 2,
        updatedAt: 123,
        device: "device-a",
        clock: 5,
        value: item,
      },
      {
        key: `plan.${completed.id}`,
        category: "plan",
        rev: 3,
        updatedAt: 456,
        device: "device-b",
        clock: 6,
        value: completed,
      },
    ]);
    const chunks = await encodeSyncDoc(doc);
    const decoded = await decodeSyncChunks(
      chunks
        .map(parseSyncChunk)
        .filter((c): c is NonNullable<typeof c> => c !== null),
    );
    assert.ok(decoded);
    if (!decoded) return;
    assert.deepEqual(decoded, doc);
    const first = decoded.entries[0].value as AiScheduleItem;
    assert.equal(first.start, "2026-12-15T16:00:00");
    assert.equal(first.end, "2026-12-15T16:45:00");
    assert.equal(first.created_at, "2026-12-15T09:05:00");
    assert.equal(first.updated_at, "2026-12-15T09:10:00");
    assert.equal(first.related_assignment_id, 12345);
    assert.equal(first.estimated_minutes, 45);
    assert.equal(first.duration_source, "user_entered");
    const second = decoded.entries[1].value as AiScheduleItem;
    assert.equal(second.status, "completed");
    assert.equal(second.completed_at, "2026-12-15T16:20:00");
  });

  it("strips offset/Z suffixes without Date conversion so all TZs agree", () => {
    const cases: Array<[string, string]> = [
      ["2026-12-15T08:30:00+02:00", "2026-12-15T08:30:00"],
      ["2026-12-15T08:30:00Z", "2026-12-15T08:30:00"],
      ["2026-12-31T23:30:00-10:00", "2026-12-31T23:30:00"],
      ["2027-01-01T00:15:00+14:00", "2027-01-01T00:15:00"],
      ["2026-12-15T08:30:00", "2026-12-15T08:30:00"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeWallClockString(input), expected);
    }
    assert.equal(normalizeWallClockString("2026-02-30T08:30:00"), null);
    assert.equal(normalizeWallClockString("morgen 9 uur"), null);
    assert.equal(normalizeWallClockString(undefined), null);

    const item = sanitizePlanSyncItem(
      planItem({
        start: "2026-12-31T23:30:00-10:00",
        end: "2027-01-01T00:15:00+14:00",
        created_at: "2026-12-15T09:05:00Z",
        updated_at: "2026-12-15T09:10:00+01:00",
      }),
    );
    assert.ok(item);
    if (!item) return;
    assert.equal(item.start, "2026-12-31T23:30:00");
    assert.equal(item.end, "2027-01-01T00:15:00");
    assert.equal(item.created_at, "2026-12-15T09:05:00");
    assert.equal(item.updated_at, "2026-12-15T09:10:00");
  });

  it("sanitizes plan items defensively while preserving homework fields", () => {
    const clean = sanitizePlanSyncItem(
      planItem({
        status: "completed",
        completed_at: "2026-12-15T16:20:00",
        related_calendar_event_id: 77,
      }),
    );
    assert.ok(clean);
    assert.equal(clean?.related_assignment_id, 12345);
    assert.equal(clean?.estimated_minutes, 45);
    assert.equal(clean?.duration_source, "user_entered");
    assert.equal(clean?.status, "completed");
    assert.equal(clean?.completed_at, "2026-12-15T16:20:00");
    assert.equal(clean?.related_calendar_event_id, 77);

    // Malformed remote values are rejected instead of blocking the whole plan.
    assert.equal(sanitizePlanSyncItem(null), null);
    assert.equal(sanitizePlanSyncItem(planItem({ title: "  " })), null);
    assert.equal(sanitizePlanSyncItem(planItem({ urgency: 9 })), null);
    assert.equal(
      sanitizePlanSyncItem(
        planItem({
          start: "2026-12-15T17:00:00",
          end: "2026-12-15T16:00:00",
        }),
      ),
      null,
    );
    assert.equal(
      sanitizePlanSyncItem(planItem({ item_type: "bogus" as never })),
      null,
    );
    assert.equal(
      sanitizePlanSyncItem(planItem({ related_assignment_id: "42" as never })),
      null,
    );
  });

  it("compacts old completed/dismissed plan items but keeps active items", () => {
    const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
    const items = [
      { id: "active-old", status: "planned", end: "2025-01-01T10:00:00" },
      { id: "done-recent", status: "completed", end: "2026-12-10T10:00:00" },
      {
        id: "done-old",
        status: "completed",
        end: "2026-11-05T10:00:00",
      },
      { id: "dismissed-old", status: "dismissed", end: "2026-09-01T10:00:00" },
      {
        id: "dismissed-recent",
        status: "dismissed",
        end: "2026-12-14T10:00:00",
      },
    ];
    const kept = compactPlanItemsForSync(items, now).map((i) => i.id);
    assert.deepEqual(kept.sort(), [
      "active-old",
      "dismissed-recent",
      "done-recent",
    ]);
  });
});
