import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DASHBOARD_LAYOUT_VERSION,
  DASHBOARD_WIDGETS,
  DASHBOARD_WIDGET_REGISTRY,
  DEFAULT_DASHBOARD_ORDER,
  isKnownWidgetId,
  resetLayout,
  sanitizeLayout,
  moveWidget,
  moveUp,
  moveDown,
  toggleHidden,
  isWidgetAvailable,
  visibleWidgets,
  visibleNeeds,
  type DashboardLayout,
  type DashboardWidgetId,
} from "./dashboard-layout.ts";

const ALL_IDS: DashboardWidgetId[] = [
  "nextLesson",
  "gradesBanner",
  "tomorrow",
  "weekStats",
  "level",
  "quickGrades",
  "quests",
  "blackjack",
  "friends",
  "wrapped",
  "absenceStats",
];

function hideAllExcept(...keep: DashboardWidgetId[]): DashboardLayout {
  let layout = resetLayout();
  for (const id of ALL_IDS) {
    if (!keep.includes(id)) layout = toggleHidden(layout, id);
  }
  return layout;
}

describe("dashboard widget registry", () => {
  it("has every dashboard block exactly once, in default order", () => {
    assert.deepEqual(
      DASHBOARD_WIDGETS.map((w) => w.id),
      ALL_IDS,
    );
    assert.deepEqual(DEFAULT_DASHBOARD_ORDER, ALL_IDS);
    assert.equal(new Set(ALL_IDS).size, ALL_IDS.length);
    assert.deepEqual(
      DASHBOARD_WIDGETS.map((w) => w.defaultOrder),
      ALL_IDS.map((_, i) => i),
    );
  });

  it("gives every widget a title, description, needs and availability", () => {
    for (const widget of DASHBOARD_WIDGETS) {
      assert.ok(widget.title.trim().length > 0, `${widget.id} title`);
      assert.ok(widget.description.trim().length > 0, `${widget.id} desc`);
      assert.ok(widget.needs.length > 0, `${widget.id} needs`);
      assert.ok(
        ["always", "games"].includes(widget.availability),
        `${widget.id} availability`,
      );
      assert.equal(DASHBOARD_WIDGET_REGISTRY[widget.id], widget);
    }
  });

  it("isKnownWidgetId rejects junk and unknown strings", () => {
    assert.equal(isKnownWidgetId("level"), true);
    assert.equal(isKnownWidgetId("ghost"), false);
    assert.equal(isKnownWidgetId(null), false);
    assert.equal(isKnownWidgetId(42), false);
    assert.equal(isKnownWidgetId("toString"), false);
  });
});

describe("resetLayout", () => {
  it("returns version 1 with all widgets visible in default order", () => {
    const layout = resetLayout();
    assert.equal(layout.version, DASHBOARD_LAYOUT_VERSION);
    assert.deepEqual(layout.order, ALL_IDS);
    assert.deepEqual(layout.hidden, []);
  });

  it("returns fresh arrays every call", () => {
    const a = resetLayout();
    a.order.pop();
    a.hidden.push("level");
    const b = resetLayout();
    assert.deepEqual(b.order, ALL_IDS);
    assert.deepEqual(b.hidden, []);
  });
});

describe("sanitizeLayout", () => {
  it("falls back to defaults for structurally invalid input", () => {
    for (const raw of [
      null,
      undefined,
      "layout",
      42,
      [],
      {},
      { order: "level" },
      { version: 1, hidden: ["level"] },
    ]) {
      assert.deepEqual(sanitizeLayout(raw), resetLayout());
    }
  });

  it("drops unknown ids and non-string junk from order and hidden", () => {
    const raw = {
      version: 1,
      order: [...ALL_IDS, "ghost", 42, null],
      hidden: ["ghost", "level", 7],
    };
    const clean = sanitizeLayout(raw);
    assert.deepEqual(clean.order, ALL_IDS);
    assert.deepEqual(clean.hidden, ["level"]);
  });

  it("dedupes order (first occurrence wins) and hidden", () => {
    const raw = {
      version: 1,
      order: ["wrapped", ...ALL_IDS, "wrapped", "nextLesson"],
      hidden: ["quests", "quests", "level"],
    };
    const clean = sanitizeLayout(raw);
    assert.deepEqual(clean.order, [
      "wrapped",
      ...ALL_IDS.filter((id) => id !== "wrapped"),
    ]);
    assert.deepEqual(clean.hidden, ["level", "quests"]);
  });

  it("preserves a valid custom order and hidden list", () => {
    const order: DashboardWidgetId[] = [
      "wrapped",
      "absenceStats",
      "nextLesson",
      "tomorrow",
      "weekStats",
      "level",
      "quickGrades",
      "quests",
      "blackjack",
      "friends",
      "gradesBanner",
    ];
    const raw = { version: 1, order, hidden: ["quests", "wrapped"] };
    const clean = sanitizeLayout(raw);
    assert.deepEqual(clean.order, order);
    assert.deepEqual(clean.hidden, ["wrapped", "quests"]);
  });

  it("forward-compat: a widget added later appears at its default spot", () => {
    // Old stored layout from before `quests` existed.
    const oldOrder = ALL_IDS.filter((id) => id !== "quests");
    const clean = sanitizeLayout({
      version: 1,
      order: oldOrder,
      hidden: ["level"],
    });
    assert.deepEqual(clean.order, ALL_IDS);
    assert.deepEqual(clean.hidden, ["level"]);
    // The new widget is visible by default.
    assert.ok(visibleWidgets(clean).includes("quests"));
  });

  it("forward-compat: keeps custom order while inserting missing widgets at default positions", () => {
    const clean = sanitizeLayout({
      version: 1,
      order: ["wrapped", "nextLesson", "tomorrow"],
      hidden: ["quests", "level"],
    });
    assert.deepEqual(clean.order, [
      "gradesBanner",
      "weekStats",
      "level",
      "quickGrades",
      "quests",
      "blackjack",
      "friends",
      "wrapped",
      "nextLesson",
      "tomorrow",
      "absenceStats",
    ]);
    assert.deepEqual(clean.hidden, ["level", "quests"]);
  });

  it("normalizes version and accepts an empty order as 'all missing'", () => {
    const clean = sanitizeLayout({
      version: 2,
      order: [],
      hidden: ["level", "ghost"],
    });
    assert.equal(clean.version, 1);
    assert.deepEqual(clean.order, ALL_IDS);
    assert.deepEqual(clean.hidden, ["level"]);
  });

  it("does not mutate the input", () => {
    const order = ["wrapped", "ghost", "wrapped"];
    const hidden = ["level", "level"];
    const raw = { version: 1, order, hidden };
    sanitizeLayout(raw);
    assert.deepEqual(order, ["wrapped", "ghost", "wrapped"]);
    assert.deepEqual(hidden, ["level", "level"]);
  });
});

describe("moveWidget / moveUp / moveDown", () => {
  it("moves a widget forward and keeps hidden state", () => {
    const before = toggleHidden(resetLayout(), "wrapped");
    const after = moveWidget(before, "nextLesson", 2);
    assert.deepEqual(after.order.slice(0, 4), [
      "gradesBanner",
      "tomorrow",
      "nextLesson",
      "weekStats",
    ]);
    assert.deepEqual(after.hidden, ["wrapped"]);
    assert.deepEqual(before.order, ALL_IDS);
  });

  it("moves a widget backward", () => {
    const after = moveWidget(resetLayout(), "absenceStats", 0);
    assert.equal(after.order[0], "absenceStats");
    assert.equal(after.order.length, ALL_IDS.length);
  });

  it("clamps out-of-range indexes and ignores non-finite indexes", () => {
    assert.equal(moveWidget(resetLayout(), "level", -10).order[0], "level");
    assert.equal(moveWidget(resetLayout(), "level", 999).order.at(-1), "level");
    assert.deepEqual(
      moveWidget(resetLayout(), "level", Number.NaN).order,
      ALL_IDS,
    );
    assert.deepEqual(
      moveWidget(resetLayout(), "level", Number.POSITIVE_INFINITY).order,
      ALL_IDS,
    );
  });

  it("truncates fractional target indexes", () => {
    const after = moveWidget(resetLayout(), "nextLesson", 2.9);
    assert.equal(after.order[2], "nextLesson");
  });

  it("is a no-op for unknown ids", () => {
    const layout = resetLayout();
    const after = moveWidget(layout, "ghost" as DashboardWidgetId, 0);
    assert.deepEqual(after, layout);
  });

  it("sanitizes a stale layout before moving", () => {
    const stale = {
      version: 1,
      order: ALL_IDS.filter((id) => id !== "quests"),
      hidden: [],
    } as DashboardLayout;
    const after = moveWidget(stale, "quests", 0);
    assert.equal(after.order[0], "quests");
    assert.equal(after.order.length, ALL_IDS.length);
  });

  it("moveUp swaps with the previous widget and stops at the top", () => {
    const layout = resetLayout();
    const moved = moveUp(layout, "tomorrow");
    assert.deepEqual(moved.order.slice(0, 3), [
      "nextLesson",
      "tomorrow",
      "gradesBanner",
    ]);
    assert.deepEqual(moveUp(layout, "nextLesson").order, ALL_IDS);
    assert.deepEqual(
      moveUp(layout, "ghost" as DashboardWidgetId).order,
      ALL_IDS,
    );
    assert.deepEqual(layout.order, ALL_IDS);
  });

  it("moveDown swaps with the next widget and stops at the bottom", () => {
    const layout = resetLayout();
    const moved = moveDown(layout, "nextLesson");
    assert.deepEqual(moved.order.slice(0, 3), [
      "gradesBanner",
      "nextLesson",
      "tomorrow",
    ]);
    assert.deepEqual(moveDown(layout, "absenceStats").order, ALL_IDS);
    assert.deepEqual(
      moveDown(layout, "ghost" as DashboardWidgetId).order,
      ALL_IDS,
    );
  });
});

describe("toggleHidden", () => {
  it("hides and shows a widget without moving it", () => {
    const layout = resetLayout();
    const hidden = toggleHidden(layout, "level");
    assert.deepEqual(hidden.hidden, ["level"]);
    assert.deepEqual(hidden.order, ALL_IDS);
    assert.deepEqual(layout.hidden, []);

    const shown = toggleHidden(hidden, "level");
    assert.deepEqual(shown.hidden, []);
    assert.deepEqual(shown.order, ALL_IDS);
  });

  it("keeps hidden canonical in layout order and ignores unknown ids", () => {
    let layout = toggleHidden(resetLayout(), "wrapped");
    layout = toggleHidden(layout, "level");
    assert.deepEqual(layout.hidden, ["level", "wrapped"]);
    assert.deepEqual(
      toggleHidden(layout, "ghost" as DashboardWidgetId),
      layout,
    );
  });

  it("can hide every widget", () => {
    const layout = hideAllExcept();
    assert.deepEqual(visibleWidgets(layout), []);
    assert.deepEqual(layout.hidden, ALL_IDS);
  });
});

describe("visibleWidgets and availability", () => {
  it("returns visible widgets in layout order", () => {
    let layout = resetLayout();
    layout = moveWidget(layout, "wrapped", 0);
    layout = toggleHidden(layout, "nextLesson");
    const visible = visibleWidgets(layout);
    assert.equal(visible[0], "wrapped");
    assert.ok(!visible.includes("nextLesson"));
    assert.equal(visible.length, ALL_IDS.length - 1);
  });

  it("shows a newly added widget in an old stored layout", () => {
    const oldOrder = ALL_IDS.filter((id) => id !== "wrapped");
    const visible = visibleWidgets({
      version: 1,
      order: oldOrder,
      hidden: ["level"],
    });
    assert.ok(visible.includes("wrapped"));
    assert.ok(!visible.includes("level"));
  });

  it("hides games widgets when games are disabled, but keeps demo working", () => {
    const layout = resetLayout();
    const withoutGames = visibleWidgets(layout, { gamesEnabled: false });
    assert.ok(!withoutGames.includes("blackjack"));
    assert.equal(withoutGames.length, ALL_IDS.length - 1);
    assert.ok(
      visibleWidgets(layout, { gamesEnabled: false, demo: true }).includes(
        "blackjack",
      ),
    );
    assert.ok(
      visibleWidgets(layout, { gamesEnabled: true }).includes("blackjack"),
    );
    assert.ok(visibleWidgets(layout).includes("blackjack"));
  });

  it("isWidgetAvailable treats unknown ids as unavailable", () => {
    assert.equal(isWidgetAvailable("level"), true);
    assert.equal(
      isWidgetAvailable("blackjack", { gamesEnabled: false }),
      false,
    );
    assert.equal(isWidgetAvailable("ghost" as DashboardWidgetId), false);
  });
});

describe("visibleNeeds", () => {
  it("dedupes shared needs across visible widgets", () => {
    assert.deepEqual(visibleNeeds(resetLayout()), [
      "events",
      "grades",
      "assignments",
      "quests",
      "friends",
      "absences",
    ]);
  });

  it("only includes needs of visible widgets", () => {
    assert.deepEqual(visibleNeeds(hideAllExcept("blackjack")), ["quests"]);
    assert.deepEqual(visibleNeeds(hideAllExcept("weekStats")), ["events"]);
    assert.deepEqual(visibleNeeds(hideAllExcept()), []);
  });

  it("drops needs of widgets hidden by availability", () => {
    const layout = hideAllExcept("blackjack");
    assert.deepEqual(visibleNeeds(layout, { gamesEnabled: false }), []);
    assert.deepEqual(
      visibleNeeds(layout, { gamesEnabled: false, demo: true }),
      ["quests"],
    );
  });

  it("still needs events for weekStats when hero and tomorrow are hidden", () => {
    let layout = resetLayout();
    layout = toggleHidden(layout, "nextLesson");
    layout = toggleHidden(layout, "tomorrow");
    layout = toggleHidden(layout, "friends");
    const needs = visibleNeeds(layout);
    assert.ok(needs.includes("events"));
    assert.ok(!needs.includes("friends"));
  });
});
