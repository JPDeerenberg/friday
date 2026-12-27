import test from "node:test";
import assert from "node:assert/strict";

import {
  attachmentsAvailable,
  calendarDetailFetchAvailable,
  featureAvailable,
  filterDashboardWidgets,
  filterSettingsSections,
  filterStartPageOptions,
  isWidgetAllowed,
  moveWidgetInVisibleOrder,
  pickDefaultSettingsSection,
} from "./capability-ui.ts";
import {
  DEFAULT_DASHBOARD_ORDER,
  moveDown,
  resetLayout,
  sanitizeLayout,
  visibleNeeds,
  visibleWidgets,
  type DashboardLayout,
  type DashboardWidgetId,
} from "./dashboard-layout.ts";

const allFeatures = {
  writes: true,
  aiChat: true,
  aiSchedule: true,
  mcp: true,
  crossDeviceSync: true,
  notifications: true,
  desktopNotifier: true,
  offlineSave: true,
  exportData: true,
  friends: true,
  activities: true,
  bronnen: true,
  leermiddelen: true,
  studiewijzers: true,
  assignments: true,
  profile: true,
  todos: true,
  games: true,
  widgetSnapshots: true,
} as const;

const somtodayCapabilities = {
  provider: "somtoday",
  pages: [
    "dashboard",
    "calendar",
    "grades",
    "messages",
    "afwezigheid",
    "settings",
  ],
  widgets: [
    "nextLesson",
    "gradesBanner",
    "weekStats",
    "level",
    "quickGrades",
    "quests",
    "wrapped",
    "absenceStats",
  ],
  settingsSections: ["dashboard", "algemeen", "agenda", "cijfers", "thema"],
  features: Object.fromEntries(
    Object.keys(allFeatures).map((key) => [key, false]),
  ) as Record<keyof typeof allFeatures, boolean>,
};

const magisterCapabilities = {
  provider: "magister",
  pages: [
    "dashboard",
    "calendar",
    "grades",
    "messages",
    "assignments",
    "leermiddelen",
    "studiewijzers",
    "afwezigheid",
    "activiteiten",
    "bronnen",
    "ai-schedule",
    "friends",
  ],
  widgets: [...DEFAULT_DASHBOARD_ORDER],
  settingsSections: [
    "ai",
    "aiSchedule",
    "sync",
    "mcp",
    "dashboard",
    "widgets",
    "algemeen",
    "agenda",
    "cijfers",
    "thema",
    "meldingen",
    "data",
  ],
  features: { ...allFeatures },
};

test("feature and provider checks", () => {
  assert.equal(featureAvailable(magisterCapabilities, "writes"), true);
  assert.equal(featureAvailable(somtodayCapabilities, "writes"), false);
  assert.equal(featureAvailable(somtodayCapabilities, "unknown"), false);
  assert.equal(featureAvailable(null, "writes"), false);
  assert.equal(attachmentsAvailable(magisterCapabilities), true);
  assert.equal(attachmentsAvailable(somtodayCapabilities), false);
  assert.equal(calendarDetailFetchAvailable(magisterCapabilities), true);
  assert.equal(calendarDetailFetchAvailable(somtodayCapabilities), false);
});

test("settings sections filter and default selection", () => {
  const sections = [
    { id: "ai" },
    { id: "agenda" },
    { id: "dashboard" },
    { id: "data" },
  ];
  assert.deepEqual(
    filterSettingsSections(sections, somtodayCapabilities.settingsSections).map(
      (s) => s.id,
    ),
    ["agenda", "dashboard"],
  );
  assert.deepEqual(
    filterSettingsSections(sections, magisterCapabilities.settingsSections).map(
      (s) => s.id,
    ),
    sections.map((s) => s.id),
  );
  assert.deepEqual(
    filterSettingsSections(sections, ["thema"]).map((s) => s.id),
    [],
  );

  assert.equal(
    pickDefaultSettingsSection(false, magisterCapabilities.settingsSections),
    "ai",
  );
  assert.equal(
    pickDefaultSettingsSection(true, magisterCapabilities.settingsSections),
    "agenda",
  );
  assert.equal(
    pickDefaultSettingsSection(false, somtodayCapabilities.settingsSections),
    "agenda",
  );
  assert.equal(
    pickDefaultSettingsSection(false, ["thema", "dashboard"]),
    "dashboard",
  );
  assert.equal(pickDefaultSettingsSection(true, ["thema"]), "thema");
});

test("start page options filter by capabilities pages", () => {
  const options = [
    { value: "dashboard" },
    { value: "assignments" },
    { value: "grades" },
    { value: "friends" },
  ];
  assert.deepEqual(
    filterStartPageOptions(options, somtodayCapabilities.pages).map(
      (o) => o.value,
    ),
    ["dashboard", "grades"],
  );
  assert.equal(
    filterStartPageOptions(options, magisterCapabilities.pages).length,
    options.length,
  );
});

test("dashboard widgets filter by capabilities and hide needs", () => {
  const widgets = DEFAULT_DASHBOARD_ORDER.map((id) => ({ id }));
  assert.deepEqual(
    filterDashboardWidgets(widgets, somtodayCapabilities.widgets).map(
      (w) => w.id,
    ),
    somtodayCapabilities.widgets,
  );
  assert.equal(
    isWidgetAllowed("tomorrow", somtodayCapabilities.widgets),
    false,
  );
  assert.equal(
    isWidgetAllowed("nextLesson", somtodayCapabilities.widgets),
    true,
  );
  assert.equal(isWidgetAllowed("tomorrow", magisterCapabilities.widgets), true);

  const layout = resetLayout();
  const ctx = {
    demo: false,
    gamesEnabled: false,
    allowedWidgets: somtodayCapabilities.widgets,
  };
  const visible = visibleWidgets(layout, ctx);
  assert.deepEqual(visible, somtodayCapabilities.widgets);
  assert.equal(visible.includes("tomorrow" as DashboardWidgetId), false);
  assert.equal(visible.includes("friends" as DashboardWidgetId), false);
  assert.equal(visible.includes("blackjack" as DashboardWidgetId), false);
  // Assignments/friends/quests? quests widget is allowed, but assignments and
  // friends must never be requested when those widgets are unsupported.
  const needs = visibleNeeds(layout, ctx);
  assert.equal(needs.includes("assignments"), false);
  assert.equal(needs.includes("friends"), false);
  assert.equal(needs.includes("events"), true);
  assert.equal(needs.includes("grades"), true);
  assert.equal(needs.includes("absences"), true);
  // Without the allow-list, Magister keeps every existing widget/need.
  assert.equal(
    visibleNeeds(layout, { demo: false, gamesEnabled: true }).includes(
      "assignments",
    ),
    true,
  );
});

test("dashboard editor reorder keeps unsupported widgets out and preserves their storage", () => {
  const allowed = somtodayCapabilities.widgets;
  const layout = resetLayout();
  assert.deepEqual(layout.order, [...DEFAULT_DASHBOARD_ORDER]);

  // Move wrapped to the front: unsupported ids keep their stored order.
  const moved = moveWidgetInVisibleOrder(layout.order, "wrapped", 0, allowed);
  assert.equal(moved[0], "wrapped");
  const visibleAfter = moved.filter((id) => allowed.includes(id));
  assert.equal(visibleAfter[0], "wrapped");
  assert.equal(visibleAfter.length, allowed.length);
  assert.deepEqual(
    moveWidgetInVisibleOrder(layout.order, "tomorrow", 0, allowed),
    [...layout.order],
  );

  // Up/down relative to allowed order, with unsupported widgets interspersed.
  const mixedOrder: DashboardWidgetId[] = [
    "nextLesson",
    "tomorrow",
    "gradesBanner",
    "friends",
    "weekStats",
    "level",
    "quickGrades",
    "quests",
    "wrapped",
    "absenceStats",
    "blackjack",
  ];
  const mixed: DashboardLayout = sanitizeLayout({
    order: mixedOrder,
    hidden: [],
  });
  const mixedAllowed = allowed;
  const beforeVisible = mixed.order.filter((id) => mixedAllowed.includes(id));
  const targetIndex = beforeVisible.indexOf("weekStats") - 1;
  const nextOrder = moveWidgetInVisibleOrder(
    mixed.order,
    "weekStats",
    targetIndex,
    mixedAllowed,
  );
  const afterVisible = nextOrder.filter((id) => mixedAllowed.includes(id));
  const expectedVisible: DashboardWidgetId[] = beforeVisible.filter(
    (id) => id !== "weekStats",
  );
  expectedVisible.splice(targetIndex, 0, "weekStats");
  assert.deepEqual(afterVisible, expectedVisible);
  assert.deepEqual(
    nextOrder.filter((id) => !mixedAllowed.includes(id)),
    ["tomorrow", "friends", "blackjack"],
  );
});

test("existing dashboard moveDown still works for Magister full capability", () => {
  const layout = resetLayout();
  const after = moveDown(layout, "nextLesson");
  assert.equal(after.order[1], "nextLesson");
});
