/**
 * Provider seam and capability map (Stage 6): Magister (default/legacy) vs
 * Somtoday.
 *
 * The provider travels with the stored web session (`SessionTokens.provider`)
 * and with the desktop Somtoday session (keyring). Old Magister sessions have
 * no `provider` field, so any missing/unknown value defaults to `"magister"` —
 * existing behavior is unchanged.
 *
 * `MAGISTER_CAPABILITIES` allows everything; `SOMTODAY_CAPABILITIES` is the
 * read-only v1 scope from fixes/SOMTODAY_INTEGRATION_PLAN_v5.md §2: timetable,
 * grades, messages and absences. Pages/widgets/settings sections and features
 * outside that scope are hidden/gated by the capability map.
 */

import {
  derived,
  get,
  writable,
  type Readable,
  type Writable,
} from "svelte/store";

export type Provider = "magister" | "somtoday";

export type CapabilityFeature =
  | "writes"
  | "aiChat"
  | "aiSchedule"
  | "mcp"
  | "crossDeviceSync"
  | "notifications"
  | "desktopNotifier"
  | "offlineSave"
  | "exportData"
  | "friends"
  | "activities"
  | "bronnen"
  | "leermiddelen"
  | "studiewijzers"
  | "assignments"
  | "profile"
  | "todos"
  | "games"
  | "widgetSnapshots";

export interface ProviderCapabilities {
  readonly provider: Provider;
  /** currentPage ids reachable for this provider. */
  readonly pages: readonly string[];
  /** DashboardWidgetId values shown for this provider. */
  readonly widgets: readonly string[];
  /** Settings.svelte section ids shown for this provider. */
  readonly settingsSections: readonly string[];
  readonly features: Readonly<Record<CapabilityFeature, boolean>>;
}

const ALL_PAGES = Object.freeze([
  "dashboard",
  "calendar",
  "grades",
  "messages",
  "assignments",
  "leermiddelen",
  "afwezigheid",
  "bronnen",
  "studiewijzers",
  "activiteiten",
  "ai-schedule",
  "todos",
  "friends",
  "spellen",
  "profile",
  "settings",
]);

const ALL_WIDGETS = Object.freeze([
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
]);

const ALL_SETTINGS_SECTIONS = Object.freeze([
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
]);

const FEATURE_KEYS: readonly CapabilityFeature[] = Object.freeze([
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
]);

function featureMap(
  value: boolean,
): Readonly<Record<CapabilityFeature, boolean>> {
  const map = {} as Record<CapabilityFeature, boolean>;
  for (const key of FEATURE_KEYS) map[key] = value;
  return Object.freeze(map);
}

export const MAGISTER_CAPABILITIES: ProviderCapabilities = Object.freeze({
  provider: "magister",
  pages: ALL_PAGES,
  widgets: ALL_WIDGETS,
  settingsSections: ALL_SETTINGS_SECTIONS,
  features: featureMap(true),
});

export const SOMTODAY_CAPABILITIES: ProviderCapabilities = Object.freeze({
  provider: "somtoday",
  pages: Object.freeze([
    "dashboard",
    "calendar",
    "grades",
    "messages",
    "afwezigheid",
    "settings",
  ]),
  // `tomorrow` needs assignments, `friends` needs friends, `blackjack` needs
  // the games page — all out of v1 scope.
  widgets: Object.freeze([
    "nextLesson",
    "gradesBanner",
    "weekStats",
    "level",
    "quickGrades",
    "quests",
    "wrapped",
    "absenceStats",
  ]),
  // Keep local appearance/agenda/grades/dashboard settings; hide AI, plan,
  // sync, MCP, widgets, notifications and data/export/offline controls.
  settingsSections: Object.freeze([
    "dashboard",
    "algemeen",
    "agenda",
    "cijfers",
    "thema",
  ]),
  features: featureMap(false),
});

/** Normalize any stored/imported value; unknown/missing means Magister. */
export function normalizeProvider(value: unknown): Provider {
  return value === "somtoday" ? "somtoday" : "magister";
}

/** Provider for a session object; a missing provider defaults to Magister. */
export function sessionProvider(
  session: { provider?: unknown } | null | undefined,
): Provider {
  return normalizeProvider(session?.provider);
}

/** True only for a session explicitly tagged as Somtoday. */
export function isSomtodaySession(
  session: { provider?: unknown } | null | undefined,
): boolean {
  return sessionProvider(session) === "somtoday";
}

/** Capability map for any provider value (unknown/missing -> Magister). */
export function capabilitiesFor(provider: unknown): ProviderCapabilities {
  return normalizeProvider(provider) === "somtoday"
    ? SOMTODAY_CAPABILITIES
    : MAGISTER_CAPABILITIES;
}

/** Current active provider (reactive; default Magister). */
export const activeProvider: Writable<Provider> =
  writable<Provider>("magister");

/** Capability map for the active provider (reactive). */
export const capabilities: Readable<ProviderCapabilities> = derived(
  activeProvider,
  (provider) => capabilitiesFor(provider),
);

/** Switch the active provider; unknown/missing resets to Magister. */
export function setActiveProvider(provider: unknown): void {
  activeProvider.set(normalizeProvider(provider));
}

/** Current capability map (imperative read for plain functions). */
export function currentCapabilities(): ProviderCapabilities {
  return capabilitiesFor(get(activeProvider));
}

/** Feature check for the current active provider. */
export function can(feature: CapabilityFeature): boolean {
  return currentCapabilities().features[feature] === true;
}

/** True when the active provider is Somtoday. */
export function isSomtodayActive(): boolean {
  return get(activeProvider) === "somtoday";
}
