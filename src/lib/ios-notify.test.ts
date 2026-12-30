import test from "node:test";
import assert from "node:assert/strict";

import {
  planIosNotifications,
  reminderTime,
  staleIosNotificationIds,
  IOS_MAX_SCHEDULED_NOTIFICATIONS,
} from "./ios-notify.ts";

function local(y: number, m: number, d: number, h = 0, mi = 0): number {
  return new Date(y, m - 1, d, h, mi, 0, 0).getTime();
}

test("plans deadline and test reminders one evening before", () => {
  const now = local(2026, 12, 30, 10);
  const planned = planIosNotifications(
    [
      {
        Id: 10,
        Titel: "Werkstuk",
        Vak: "Geschiedenis",
        InleverenVoor: "2026-12-31T23:59:00",
      },
      {
        Id: 11,
        Titel: "Al klaar",
        InleverenVoor: "2026-12-31T23:59:00",
        IngeleverdOp: "2026-12-29T12:00:00",
      },
      {
        Id: 12,
        Titel: "Afgesloten",
        InleverenVoor: "2026-12-31T23:59:00",
        Afgesloten: true,
      },
    ],
    [
      {
        Id: 20,
        Start: "2027-01-05T08:30:00",
        Omschrijving: "Toets hoofdstuk 3",
        Type: 2,
      },
      {
        Id: 21,
        Start: "2027-01-06T08:30:00",
        Omschrijving: "Toets geannuleerd",
        Status: 4,
      },
      {
        Id: 22,
        Start: "2027-01-07T08:30:00",
        Omschrijving: "Gewone les",
        Type: 2,
      },
    ],
    now,
  );

  assert.equal(planned.length, 2);
  const deadline = planned.find((p) => p.key === "deadline:10");
  assert.ok(deadline);
  assert.equal(deadline.at, local(2026, 12, 30, 18));
  assert.equal(deadline.title, "Deadline: Werkstuk");
  assert.match(deadline.body, /Geschiedenis/);

  const testItem = planned.find((p) => p.key === "test:20");
  assert.ok(testItem);
  assert.equal(testItem.at, local(2027, 1, 4, 18));
  assert.equal(testItem.title, "Toets: Toets hoofdstuk 3");
});

test("falls back to one hour before when the evening before has passed", () => {
  const target = local(2026, 12, 31, 9);
  const now = local(2026, 12, 30, 19);
  assert.equal(reminderTime(target, now), target - 60 * 60 * 1000);
  assert.equal(reminderTime(target, target - 30 * 60 * 1000), null);
  assert.equal(reminderTime(target, target), null);
});

test("date-only deadlines mean end of that day", () => {
  const now = local(2026, 12, 30, 10);
  const planned = planIosNotifications(
    [{ Id: 1, Titel: "Opdracht", InleverenVoor: "2026-12-31" }],
    [],
    now,
  );
  assert.equal(planned.length, 1);
  assert.equal(planned[0].at, local(2026, 12, 30, 18));
});

test("stale pending ids are those no longer planned", () => {
  const planned = planIosNotifications(
    [{ Id: 1, Titel: "Een", InleverenVoor: "2026-12-31T12:00:00" }],
    [],
    local(2026, 12, 30, 10),
  );
  assert.deepEqual(
    staleIosNotificationIds([planned[0].id, 999], planned),
    [999],
  );
});

test("keeps at most 64 soonest reminders with unique ids", () => {
  const now = local(2026, 12, 30, 10);
  const assignments = Array.from({ length: 80 }, (_, i) => ({
    Id: i + 1,
    Titel: `Taak ${i + 1}`,
    InleverenVoor: `2027-01-${String((i % 20) + 1).padStart(2, "0")}T23:59:00`,
  }));
  const planned = planIosNotifications(assignments, [], now);
  assert.equal(planned.length, IOS_MAX_SCHEDULED_NOTIFICATIONS);
  assert.equal(new Set(planned.map((p) => p.id)).size, planned.length);
  for (let i = 1; i < planned.length; i++) {
    assert.ok(planned[i - 1].at <= planned[i].at);
  }
});
