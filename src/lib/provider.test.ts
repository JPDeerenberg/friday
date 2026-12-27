import test from "node:test";
import assert from "node:assert/strict";
import { get } from "svelte/store";

import {
  MAGISTER_CAPABILITIES,
  SOMTODAY_CAPABILITIES,
  activeProvider,
  can,
  capabilities,
  capabilitiesFor,
  currentCapabilities,
  isSomtodayActive,
  isSomtodaySession,
  normalizeProvider,
  sessionProvider,
  setActiveProvider,
  type CapabilityFeature,
} from "./provider.ts";

const FEATURES: CapabilityFeature[] = [
  "writes",
  "aiChat",
  "aiSchedule",
  "mcp",
  "crossDeviceSync",
  "notifications",
  "desktopNotifier",
  "offlineSave",
  "exportData",
  "friends",
  "activities",
  "bronnen",
  "leermiddelen",
  "studiewijzers",
  "assignments",
  "profile",
  "todos",
  "games",
  "widgetSnapshots",
];

test("provider defaults to magister for legacy sessions and unknown values", () => {
  assert.equal(normalizeProvider(undefined), "magister");
  assert.equal(normalizeProvider(null), "magister");
  assert.equal(normalizeProvider(""), "magister");
  assert.equal(normalizeProvider("magister"), "magister");
  assert.equal(normalizeProvider("Somtoday"), "magister");
  assert.equal(normalizeProvider("somtoday"), "somtoday");

  assert.equal(sessionProvider(null), "magister");
  assert.equal(sessionProvider(undefined), "magister");
  assert.equal(sessionProvider({}), "magister");
  assert.equal(sessionProvider({ provider: undefined }), "magister");
  assert.equal(sessionProvider({ provider: "magister" }), "magister");
  assert.equal(sessionProvider({ provider: "somtoday" }), "somtoday");
  assert.equal(isSomtodaySession({}), false);
  assert.equal(isSomtodaySession({ provider: "somtoday" }), true);
});

test("magister capability map allows every page, widget, setting and feature", () => {
  assert.equal(capabilitiesFor(undefined), MAGISTER_CAPABILITIES);
  assert.equal(capabilitiesFor("magister"), MAGISTER_CAPABILITIES);
  assert.equal(MAGISTER_CAPABILITIES.provider, "magister");
  assert.deepEqual(
    [...MAGISTER_CAPABILITIES.pages].sort(),
    [
      "afwezigheid",
      "ai-schedule",
      "assignments",
      "bronnen",
      "calendar",
      "dashboard",
      "friends",
      "grades",
      "leermiddelen",
      "messages",
      "profile",
      "settings",
      "spellen",
      "studiewijzers",
      "todos",
      "activiteiten",
    ].sort(),
  );
  assert.deepEqual(
    [...MAGISTER_CAPABILITIES.widgets].sort(),
    [
      "absenceStats",
      "blackjack",
      "friends",
      "gradesBanner",
      "level",
      "nextLesson",
      "quickGrades",
      "quests",
      "tomorrow",
      "weekStats",
      "wrapped",
    ].sort(),
  );
  assert.deepEqual(
    [...MAGISTER_CAPABILITIES.settingsSections].sort(),
    [
      "agenda",
      "ai",
      "aiSchedule",
      "algemeen",
      "cijfers",
      "dashboard",
      "data",
      "mcp",
      "meldingen",
      "sync",
      "thema",
      "widgets",
    ].sort(),
  );
  for (const feature of FEATURES) {
    assert.equal(MAGISTER_CAPABILITIES.features[feature], true, feature);
  }
});

test("somtoday capability map hides everything outside the v1 read-only scope", () => {
  assert.equal(capabilitiesFor("somtoday"), SOMTODAY_CAPABILITIES);
  assert.equal(SOMTODAY_CAPABILITIES.provider, "somtoday");
  assert.deepEqual(
    [...SOMTODAY_CAPABILITIES.pages],
    ["dashboard", "calendar", "grades", "messages", "afwezigheid", "settings"],
  );
  assert.deepEqual(
    [...SOMTODAY_CAPABILITIES.widgets],
    [
      "nextLesson",
      "gradesBanner",
      "weekStats",
      "level",
      "quickGrades",
      "quests",
      "wrapped",
      "absenceStats",
    ],
  );
  assert.deepEqual(
    [...SOMTODAY_CAPABILITIES.settingsSections],
    ["dashboard", "algemeen", "agenda", "cijfers", "thema"],
  );
  for (const feature of FEATURES) {
    assert.equal(SOMTODAY_CAPABILITIES.features[feature], false, feature);
  }
  // Out-of-scope pages/widgets/sections are really absent.
  for (const page of [
    "assignments",
    "leermiddelen",
    "bronnen",
    "studiewijzers",
    "activiteiten",
    "ai-schedule",
    "todos",
    "friends",
    "spellen",
    "profile",
  ]) {
    assert.equal(SOMTODAY_CAPABILITIES.pages.includes(page), false, page);
  }
  for (const widget of ["tomorrow", "friends", "blackjack"]) {
    assert.equal(SOMTODAY_CAPABILITIES.widgets.includes(widget), false, widget);
  }
  for (const section of [
    "ai",
    "aiSchedule",
    "sync",
    "mcp",
    "widgets",
    "meldingen",
    "data",
  ]) {
    assert.equal(
      SOMTODAY_CAPABILITIES.settingsSections.includes(section),
      false,
      section,
    );
  }
});

test("activeProvider store drives capabilities, can() and currentCapabilities()", () => {
  setActiveProvider("magister");
  assert.equal(get(activeProvider), "magister");
  assert.equal(currentCapabilities(), MAGISTER_CAPABILITIES);
  assert.equal(get(capabilities), MAGISTER_CAPABILITIES);
  assert.equal(can("writes"), true);
  assert.equal(isSomtodayActive(), false);

  setActiveProvider("somtoday");
  assert.equal(get(activeProvider), "somtoday");
  assert.equal(currentCapabilities(), SOMTODAY_CAPABILITIES);
  assert.equal(get(capabilities), SOMTODAY_CAPABILITIES);
  assert.equal(can("writes"), false);
  assert.equal(can("assignments"), false);
  assert.equal(isSomtodayActive(), true);

  // Unknown values reset to Magister.
  setActiveProvider("bogus");
  assert.equal(get(activeProvider), "magister");
  assert.equal(currentCapabilities(), MAGISTER_CAPABILITIES);
  assert.equal(isSomtodayActive(), false);
});
