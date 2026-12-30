import { writable, get, derived } from "svelte/store";
import type { Account } from "#lib/types.ts";
import {
  sanitizeRules,
  buildLetterTable,
  detectLetterTokens,
  normalizeToken,
  type LetterRule,
  type DetectedToken,
  type GradeLike,
} from "./grades/scale.ts";
import { RETAKE_RULES, type RetakeRule } from "./grades/retake.ts";
import {
  sanitizeAliases,
  setTeacherAliases,
  type TeacherAliases,
} from "./teachers.ts";
import type { RoundingMode } from "./grades/rounding.ts";
import {
  DEFAULT_COMPENSATION,
  sanitizeCompensation,
  type CompensationConfig,
} from "./grades/compensation.ts";
import { resetLayout, sanitizeLayout } from "./dashboard-layout.ts";
import { activeProvider } from "./provider.ts";
import { gradeRevealState } from "./grade-reveal.ts";
import {
  isDesktopTauriRuntime,
  syncDesktopNotifyPrefs,
} from "./notify-desktop.ts";
export const isLoggedIn = writable(false);
export const personId = writable<number | null>(null);
export const accountInfo = writable<Account | null>(null);
export const profilePicture = writable<string | null>(null);
export const navigationStack = writable<string[]>([]);
// Surfaces auth-callback/auth-success/auth-error failures from +layout.svelte
// (the sole owner of processing those events) to whatever screen wants to
// show them — currently Login.svelte.
export const loginError = writable<string>("");

// App resume signal — updated on hidden→visible transition (see
// +layout.svelte). Pages watch this to force-refresh stale cached data
// without requiring manual navigation. Initial value is now() so pages
// that mount after the first resume still have a sensible value.
export const resumedAt = writable<number>(Date.now());

// Restore status: helps +layout distinguish a transient network failure
// (offline at cold boot) from a genuine logout. When `unavailable`, the
// login screen is NOT shown; the app keeps an offline indicator and
// retries on the next resume.
export const restoreStatus = writable<
  "restored" | "logged_out" | "unavailable" | null
>(null);

// Sync status
export const lastSyncTime = writable<Date | null>(null);
export const syncInProgress = writable(false);

export function navigate(pageId: string) {
  currentPage.update((current) => {
    if (current !== pageId) {
      navigationStack.update((stack) => [...stack, current]);
    }
    return pageId;
  });
}

export function goBack() {
  let canExit = false;
  navigationStack.update((stack) => {
    if (stack.length > 0) {
      const prev = stack[stack.length - 1];
      currentPage.set(prev);
      return stack.slice(0, -1);
    }
    canExit = true;
    return stack;
  });
  return canExit;
}

// Persistent Settings
export const START_PAGE_OPTIONS = [
  { value: "dashboard", label: "Dashboard" },
  { value: "calendar", label: "Agenda" },
  { value: "grades", label: "Cijfers" },
  { value: "messages", label: "Berichten" },
  { value: "assignments", label: "Opdrachten" },
  { value: "leermiddelen", label: "Leermiddelen" },
  { value: "studiewijzers", label: "Studiewijzers" },
  { value: "afwezigheid", label: "Afwezigheid" },
  { value: "activiteiten", label: "Activiteiten" },
  { value: "bronnen", label: "Bronnen" },
  { value: "ai-schedule", label: "Friday's Plan" },
  { value: "friends", label: "Vrienden" },
];

const START_PAGE_VALUES = START_PAGE_OPTIONS.map((o) => o.value);

export type BackgroundMode = "normal" | "amoled" | "light" | "system";

export const BACKGROUND_MODES: BackgroundMode[] = [
  "normal",
  "amoled",
  "light",
  "system",
];

// Motion setting (Material 3 Expressive): "expressief" springs, "rustig" without
// bounce, "uit" instant. See #lib/motion.ts and the html.motion-* classes.
export const MOTION_STYLES = ["expressief", "rustig", "uit"] as const;
export type MotionStyle = (typeof MOTION_STYLES)[number];

/** Resolve "system" to a concrete mode using the OS colour-scheme preference. */
export function resolveBackgroundMode(
  mode: string,
  prefersLight: boolean,
): "normal" | "amoled" | "light" {
  if (mode === "system") return prefersLight ? "light" : "normal";
  if (mode === "amoled" || mode === "light") return mode;
  return "normal";
}

export const DEFAULT_SETTINGS = {
  startPage: "dashboard",
  dashboardLayout: resetLayout(),
  roundedGraphs: true,
  showSummary: true,
  decimalPoints: 1,
  // Grade maths. See #lib/grades/{scale,rounding,retake,compensation}.
  /** Table that tells the app what letter grades (V, O, A+ ...) mean. */
  letterGradeRules: [] as LetterRule[],
  /** How retakes count. "magister" = exactly as Magister sends them. */
  retakeRule: "magister" as RetakeRule,
  /** How averages are shown: decimals / whole grades / halves. */
  gradeRounding: "decimals" as RoundingMode,
  /** Judge voldoende on the rounded number you see (5.45 shown as 5.5 passes). */
  judgeRounded: false,
  /** Give letter grades (V, O, A+ ...) a collectible card too. */
  lettersGetCards: false,
  /** Show the compensation-points calculator (school promotion rules). */
  compensationEnabled: false,
  compensation: {
    ...DEFAULT_COMPENSATION,
    points: { ...DEFAULT_COMPENSATION.points },
  } as CompensationConfig,
  /** Subjects left out of the compensation calculator (LO, CKV ...). */
  compensationExcluded: [] as string[],
  highlightFailing: true,
  // Hide every grade until the user opens its card (pack reveal).
  gradeReveal: true,
  // How wild the card reveals get: "uit" | "normaal" | "vol".
  cardIntensity: "vol" as "uit" | "normaal" | "vol",
  // Synthesized sounds during card reveals.
  cardSound: false,
  compactView: false,
  // Automatisch alles offline bewaren (agenda, cijfers, berichten, ...) voor
  // als Magister of je internet er niet is. Geldt voor de hele app.
  offlineStorage: true,
  // Cijfers die de school tijdelijk verbergt blijven 10 dagen zichtbaar.
  restoreHiddenGrades: true,
  // Spelletjes-pagina (Blackjack en speelbeurs).
  gamesEnabled: true,
  // Widget sections shown in the snapshot (Android/iOS home-screen widgets).
  // Grades stay off until explicitly enabled (and then only opened grades).
  widgetLessons: true,
  widgetHomework: true,
  widgetTodos: true,
  widgetXp: true,
  widgetGrades: false,
  // Built-in MCP server (Instellingen → MCP). The token is Friday-local
  // config and never goes to Magister or the web-api. Off until enabled;
  // the server only binds 127.0.0.1 and is unavailable in the web build.
  mcpEnabled: false,
  mcpToken: "",
  mcpAllowWrite: false,
  mcpLanAccess: false,
  insufficientThreshold: 5.5,
  // SE (schoolexamen) herkenning: "auto" | "magister" | "off". Alleen deze
  // twee sleutels horen bij Task E — andere settings blijven onaangeroerd.
  seDetection: "auto",
  grade_se_overrides: {} as Record<number, boolean>,
  zoomGraph: false,
  showWeekend: true,
  weekView: "auto",
  weekViewStyle: "grid",
  themeColor: "violet",
  // "normal" | "amoled" | "light" | "system" (system follows the OS setting).
  backgroundMode: "normal" as BackgroundMode,
  // How much the app animates: "expressief" | "rustig" | "uit".
  motionStyle: "expressief" as MotionStyle,
  // Short vibration on menu taps and switches (Android only).
  uiHaptics: true,
  customThemeColor: "",
  // Notification toggles
  notifyMessages: true,
  notifyGrades: true,
  notifyDeadlines: true,
  notifyCalendar: true,
  notifyAutoDnd: false,
  // Android DND: start lead minutes before a lesson (0/2/5/10), and include
  // appointments without LesuurVan (tests/other events).
  notifyDndLeadMinutes: 2,
  notifyDndIncludeOther: false,
  // Desktop/web notification engine (Android keeps its native background sync;
  // these values are mirrored to it through the existing commands).
  notifyEnabled: true,
  notifyIntervalMinutes: 15,
  notifyNightSleep: false,
  notifyNightSleepStart: 22,
  notifyNightSleepEnd: 7,
  // Desktop lifecycle. Both off by default; autostart starts hidden in the tray.
  notifyCloseToTray: false,
  notifyStartAtLogin: false,
  // Update popup (Over de app): show when a new version is available.
  updateNotifications: true,
  hideCancelled: false,
  combineLessons: false,
  showBreakSeparator: false,
  breakThresholdMinutes: 20,
  downloadDir: "",
  // Small "minpunten" pill on the grades page (calm wording, see grades/minpunten.ts).
  showMinpunten: true,
  // Teachers the student renamed (key = lower-case name without code). See teachers.ts.
  teacherAliases: {} as TeacherAliases,
  // AI chat history (Phase 5): local only, never sent anywhere.
  saveAiChats: true,
  aiChatsRetentionDays: 90 as number | null, // 30 | 90 | null (forever)
  // AI Schedule
  aiSchedule: {
    enabled: true,
    bedtime: "23:00",
    wakeTime: "07:00",
    blockedTimes: [] as { day: string; start: string; end: string }[],
    // Minutes after the last lesson before homework may be planned
    // (travel home + eating). Prevents planning straight after school.
    afterSchoolBufferMin: 60,
    // When false, the whole school day counts as busy (plan at home only).
    // When true, gaps between lessons (tussenuren) are plannable too.
    planInSchoolGaps: false,
    // Plan automation (Phase 4): "handmatig" | "voorstel" | "automatisch".
    // See plan-automation.ts; unknown values normalize to "handmatig".
    planAutomationLevel: "handmatig" as
      "handmatig" | "voorstel" | "automatisch",
    // No auto block may end after this time ("HH:MM").
    cutoffTime: "21:00" as string,
    // Study blocks per upcoming test (auto level).
    blocksPerTest: 2 as number,
    // Minutes per auto block.
    blockMinutes: 45 as number,
    // Auto blocks land within this many days before the test.
    lookaheadDays: 7 as number,
  },
};

// Load settings from localStorage
export function loadSettings() {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;

  const savedSettings = localStorage.getItem("user_settings");
  if (savedSettings) {
    try {
      const parsed = JSON.parse(savedSettings);
      const merged: typeof DEFAULT_SETTINGS = {
        ...DEFAULT_SETTINGS,
        ...parsed,
      };
      merged.dashboardLayout = sanitizeLayout((parsed as any).dashboardLayout);
      // Task E: valideer SE-herkenning (alleen deze twee sleutels).
      if (!["auto", "magister", "off"].includes(merged.seDetection)) {
        merged.seDetection = DEFAULT_SETTINGS.seDetection;
      }
      if (
        typeof merged.grade_se_overrides !== "object" ||
        merged.grade_se_overrides === null ||
        Array.isArray(merged.grade_se_overrides)
      ) {
        merged.grade_se_overrides = {};
      }
      // Deep merge nested aiSchedule so partial stored objects don't lose defaults
      if (parsed.aiSchedule) {
        merged.aiSchedule = {
          ...DEFAULT_SETTINGS.aiSchedule,
          ...parsed.aiSchedule,
        };
        if (!Array.isArray(merged.aiSchedule.blockedTimes)) {
          merged.aiSchedule.blockedTimes = [];
        }
        if (typeof merged.aiSchedule.afterSchoolBufferMin !== "number") {
          merged.aiSchedule.afterSchoolBufferMin =
            DEFAULT_SETTINGS.aiSchedule.afterSchoolBufferMin;
        }
        if (typeof merged.aiSchedule.planInSchoolGaps !== "boolean") {
          merged.aiSchedule.planInSchoolGaps =
            DEFAULT_SETTINGS.aiSchedule.planInSchoolGaps;
        }
        // Plan automation (Phase 4): unknown level -> safest ("handmatig");
        // cutoff must be HH:MM; counts clamp to the ranges the UI offers.
        if (
          !["handmatig", "voorstel", "automatisch"].includes(
            merged.aiSchedule.planAutomationLevel,
          )
        ) {
          merged.aiSchedule.planAutomationLevel =
            DEFAULT_SETTINGS.aiSchedule.planAutomationLevel;
        }
        if (
          typeof merged.aiSchedule.cutoffTime !== "string" ||
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(merged.aiSchedule.cutoffTime)
        ) {
          merged.aiSchedule.cutoffTime = DEFAULT_SETTINGS.aiSchedule.cutoffTime;
        }
        const autoClamp = (
          value: unknown,
          fallback: number,
          min: number,
          max: number,
        ): number =>
          typeof value === "number" && Number.isFinite(value)
            ? Math.min(max, Math.max(min, Math.trunc(value)))
            : fallback;
        merged.aiSchedule.blocksPerTest = autoClamp(
          merged.aiSchedule.blocksPerTest,
          DEFAULT_SETTINGS.aiSchedule.blocksPerTest,
          0,
          10,
        );
        merged.aiSchedule.blockMinutes = autoClamp(
          merged.aiSchedule.blockMinutes,
          DEFAULT_SETTINGS.aiSchedule.blockMinutes,
          5,
          240,
        );
        merged.aiSchedule.lookaheadDays = autoClamp(
          merged.aiSchedule.lookaheadDays,
          DEFAULT_SETTINGS.aiSchedule.lookaheadDays,
          1,
          31,
        );
      }
      merged.letterGradeRules = sanitizeRules((parsed as any).letterGradeRules);
      if (!RETAKE_RULES.includes(merged.retakeRule)) {
        merged.retakeRule = DEFAULT_SETTINGS.retakeRule;
      }
      if (!["decimals", "whole", "half"].includes(merged.gradeRounding)) {
        merged.gradeRounding = DEFAULT_SETTINGS.gradeRounding;
      }
      merged.offlineStorage = (parsed as any).offlineStorage !== false;
      merged.restoreHiddenGrades =
        (parsed as any).restoreHiddenGrades !== false;
      merged.judgeRounded = merged.judgeRounded === true;
      merged.lettersGetCards = merged.lettersGetCards === true;
      merged.teacherAliases = sanitizeAliases((parsed as any).teacherAliases);
      merged.compensationEnabled = merged.compensationEnabled === true;
      merged.compensation = sanitizeCompensation((parsed as any).compensation);
      merged.compensationExcluded = Array.isArray(
        (parsed as any).compensationExcluded,
      )
        ? (parsed as any).compensationExcluded.filter(
            (x: unknown) => typeof x === "string",
          )
        : [];
      if (!BACKGROUND_MODES.includes(merged.backgroundMode)) {
        merged.backgroundMode = DEFAULT_SETTINGS.backgroundMode;
      }
      if (!MOTION_STYLES.includes(merged.motionStyle)) {
        merged.motionStyle = DEFAULT_SETTINGS.motionStyle;
      }
      // Missing stored value means "on"; only an explicit false disables it.
      merged.uiHaptics = (parsed as any).uiHaptics !== false;
      // Spelletjes staan standaard aan; alleen een expliciete false zet ze uit.
      merged.gamesEnabled = (parsed as any).gamesEnabled !== false;
      // Widgets: sections default on; grades are opt-in only (fail-closed,
      // matching the snapshot builder's hidden-grade gate).
      merged.widgetLessons = (parsed as any).widgetLessons !== false;
      merged.widgetHomework = (parsed as any).widgetHomework !== false;
      merged.widgetTodos = (parsed as any).widgetTodos !== false;
      merged.widgetXp = (parsed as any).widgetXp !== false;
      merged.widgetGrades = (parsed as any).widgetGrades === true;
      merged.mcpEnabled = (parsed as any).mcpEnabled === true;
      merged.mcpAllowWrite = (parsed as any).mcpAllowWrite === true;
      merged.mcpLanAccess = (parsed as any).mcpLanAccess === true;
      merged.mcpToken =
        typeof (parsed as any).mcpToken === "string"
          ? (parsed as any).mcpToken
          : "";
      // Desktop/web notifications. The interval choices match Settings;
      // anything else (old/corrupt storage) falls back to 15 minutes.
      merged.notifyEnabled = (parsed as any).notifyEnabled !== false;
      const notifyInterval = Number(
        (parsed as any).notifyIntervalMinutes ?? 15,
      );
      merged.notifyIntervalMinutes = [5, 10, 15, 30, 60].includes(
        notifyInterval,
      )
        ? notifyInterval
        : 15;
      const dndLead = Number((parsed as any).notifyDndLeadMinutes ?? 2);
      merged.notifyDndLeadMinutes = [0, 2, 5, 10].includes(dndLead)
        ? dndLead
        : 2;
      merged.notifyDndIncludeOther =
        (parsed as any).notifyDndIncludeOther === true;
      merged.notifyNightSleep = (parsed as any).notifyNightSleep === true;
      const nightStart = Number((parsed as any).notifyNightSleepStart ?? 22);
      const nightEnd = Number((parsed as any).notifyNightSleepEnd ?? 7);
      merged.notifyNightSleepStart = Number.isFinite(nightStart)
        ? Math.min(23, Math.max(0, Math.trunc(nightStart)))
        : 22;
      merged.notifyNightSleepEnd = Number.isFinite(nightEnd)
        ? Math.min(23, Math.max(0, Math.trunc(nightEnd)))
        : 7;
      merged.notifyCloseToTray = (parsed as any).notifyCloseToTray === true;
      merged.notifyStartAtLogin = (parsed as any).notifyStartAtLogin === true;
      merged.updateNotifications =
        (parsed as any).updateNotifications !== false;
      if (!START_PAGE_VALUES.includes((merged as any).startPage)) {
        (merged as any).startPage = "dashboard";
      }
      return merged;
    } catch (e) {
      return DEFAULT_SETTINGS;
    }
  }
  return DEFAULT_SETTINGS;
}

export const userSettings = writable(loadSettings());

// Teacher renames are applied in plain functions (formatTeacherName), which cannot
// read a store: keep that module's copy in step with the saved settings.
setTeacherAliases(get(userSettings).teacherAliases);
userSettings.subscribe((val) => setTeacherAliases(val.teacherAliases));

export const currentPage = writable<string>(loadSettings().startPage);

// --- Letter grades seen in the user's own grades --------------------------
// Grades.svelte / Dashboard feed this whenever grades load, so the settings
// table can list "what the app found" without fetching anything itself.
const LETTER_SCAN_KEY = "letter_grade_scan";

function loadLetterScan(): DetectedToken[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(LETTER_SCAN_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((d) => d && typeof d.token === "string")
      : [];
  } catch {
    return [];
  }
}

export const letterScan = writable<DetectedToken[]>(loadLetterScan());

/** Remember the non-numeric grades in `grades` (merged with earlier scans). */
export function recordLetterScan(grades: readonly GradeLike[]) {
  const fresh = detectLetterTokens(grades);
  letterScan.update((old) => {
    const map = new Map(old.map((d) => [normalizeToken(d.token), d]));
    for (const d of fresh) map.set(normalizeToken(d.token), d);
    const next = [...map.values()];
    try {
      localStorage.setItem(LETTER_SCAN_KEY, JSON.stringify(next));
    } catch {}
    return next;
  });
}

export function getStartPage(): string {
  try {
    if (typeof window === "undefined") return "dashboard";
    // PWA shortcuts / shared links: /?page=grades etc. Only known pages.
    const linked = new URLSearchParams(window.location?.search ?? "").get(
      "page",
    );
    if (linked && START_PAGE_VALUES.includes(linked)) return linked;
    const val = (get(userSettings) as any)?.startPage;
    return START_PAGE_VALUES.includes(val) ? val : "dashboard";
  } catch {
    return "dashboard";
  }
}

const NOTIFICATION_SETTING_KEYS = [
  "notifyMessages",
  "notifyGrades",
  "notifyDeadlines",
  "notifyCalendar",
  "notifyAutoDnd",
] as const;

// Android mirrors these through the existing commands. Interval is clamped to
// WorkManager's 15-minute floor by the Rust/Kotlin side.
const ANDROID_SYNC_KEYS = [
  ...NOTIFICATION_SETTING_KEYS,
  "notifyDndLeadMinutes",
  "notifyDndIncludeOther",
  "gradeReveal",
  "notifyEnabled",
  "notifyIntervalMinutes",
  "notifyNightSleep",
  "notifyNightSleepStart",
  "notifyNightSleepEnd",
] as const;

const ANDROID_ENGINE_KEYS = [
  "notifyEnabled",
  "notifyIntervalMinutes",
  "notifyNightSleep",
  "notifyNightSleepStart",
  "notifyNightSleepEnd",
  "notifyDndLeadMinutes",
  "notifyDndIncludeOther",
] as const;

type AndroidSyncValue = boolean | number;

function pickNotificationSettings(
  settings: typeof DEFAULT_SETTINGS,
): Record<(typeof ANDROID_SYNC_KEYS)[number], AndroidSyncValue> {
  return {
    notifyMessages: settings.notifyMessages,
    notifyGrades: settings.notifyGrades,
    notifyDeadlines: settings.notifyDeadlines,
    notifyCalendar: settings.notifyCalendar,
    notifyAutoDnd: settings.notifyAutoDnd,
    notifyDndLeadMinutes: settings.notifyDndLeadMinutes,
    notifyDndIncludeOther: settings.notifyDndIncludeOther,
    gradeReveal: settings.gradeReveal !== false,
    notifyEnabled: settings.notifyEnabled,
    notifyIntervalMinutes: settings.notifyIntervalMinutes,
    notifyNightSleep: settings.notifyNightSleep,
    notifyNightSleepStart: settings.notifyNightSleepStart,
    notifyNightSleepEnd: settings.notifyNightSleepEnd,
  };
}

function isAndroidTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    !!(window as any).__TAURI__ &&
    /Android/i.test(navigator.userAgent)
  );
}

if (typeof window !== "undefined") {
  let lastSyncedNotifPrefs: Record<
    (typeof ANDROID_SYNC_KEYS)[number],
    AndroidSyncValue
  > | null = null;

  userSettings.subscribe((val) => {
    localStorage.setItem("user_settings", JSON.stringify(val));

    // Sync notification preferences to Android only when an actual
    // notification-related value changed (not on every settings write).
    const notifPrefs = pickNotificationSettings(val);
    const firstSync = lastSyncedNotifPrefs === null;
    const changed =
      firstSync ||
      ANDROID_SYNC_KEYS.some(
        (key) => notifPrefs[key] !== lastSyncedNotifPrefs![key],
      );
    if (changed) {
      const engineChanged =
        !firstSync &&
        ANDROID_ENGINE_KEYS.some(
          (key) => notifPrefs[key] !== lastSyncedNotifPrefs![key],
        );
      lastSyncedNotifPrefs = notifPrefs;
      // The first sync keeps the old behavior (only the five type toggles) so
      // a fresh install cannot overwrite Android's native night/master values
      // with local defaults before Settings has read them. The engine keys are
      // only sent when one of them actually changed.
      syncPreferencesToAndroid(val, engineChanged);
    }
  });

  // Desktop notifier service reads notify_prefs.json every tick. Write it
  // whenever a notification setting or the opened-grade reveal state changes
  // (fail-closed reveal boolean + opened ids travel with the prefs). Somtoday
  // has no desktop notifier (capability map), so never write prefs for it.
  if (isDesktopTauriRuntime()) {
    const syncDesktopPrefs = () => {
      if (get(activeProvider) === "somtoday") return;
      const val = get(userSettings);
      void syncDesktopNotifyPrefs(
        val,
        val.gradeReveal !== false,
        get(gradeRevealState).opened,
      );
    };
    userSettings.subscribe(syncDesktopPrefs);
    gradeRevealState.subscribe(syncDesktopPrefs);
  }
}

// Sync preferences to Android via Tauri bridge
function syncPreferencesToAndroid(
  settings: typeof DEFAULT_SETTINGS,
  includeEngineSettings: boolean,
) {
  // Store in localStorage for Android to read
  localStorage.setItem(
    "friday_notification_prefs",
    JSON.stringify({
      notifyMessages: settings.notifyMessages ?? true,
      notifyGrades: settings.notifyGrades ?? true,
      notifyDeadlines: settings.notifyDeadlines ?? true,
      notifyCalendar: settings.notifyCalendar ?? true,
      notifyAutoDnd: settings.notifyAutoDnd ?? false,
      notifyDndLeadMinutes: settings.notifyDndLeadMinutes ?? 2,
      notifyDndIncludeOther: settings.notifyDndIncludeOther === true,
      gradeReveal: settings.gradeReveal !== false,
      notifyEnabled: settings.notifyEnabled !== false,
      notifyIntervalMinutes: settings.notifyIntervalMinutes ?? 15,
      notifyNightSleep: settings.notifyNightSleep === true,
      notifyNightSleepStart: settings.notifyNightSleepStart ?? 22,
      notifyNightSleepEnd: settings.notifyNightSleepEnd ?? 7,
    }),
  );

  // The native commands only exist on Android; desktop/web keep these settings
  // in the shared engine (desktop) or skip polling (web).
  if (!isAndroidTauriRuntime()) return;

  import("./api")
    .then(async (api) => {
      const params = {
        notifyMessages: settings.notifyMessages ?? true,
        notifyGrades: settings.notifyGrades ?? true,
        notifyDeadlines: settings.notifyDeadlines ?? true,
        notifyCalendar: settings.notifyCalendar ?? true,
        notifyAutoDnd: settings.notifyAutoDnd ?? false,
      };

      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          await api.syncNotificationPreferences(
            params.notifyMessages,
            params.notifyGrades,
            params.notifyDeadlines,
            params.notifyCalendar,
            params.notifyAutoDnd,
          );
          // Always mirror the fail-closed grade reveal flag and DND settings.
          try {
            await api.setGradeReveal(settings.gradeReveal !== false);
            await api.setDndConfig(
              settings.notifyDndLeadMinutes ?? 2,
              settings.notifyDndIncludeOther === true,
            );
          } catch (e) {
            console.warn(
              "Could not mirror Android DND/grade reveal settings",
              e,
            );
          }

          if (includeEngineSettings) {
            try {
              await api.setDisableAllNotifications(
                settings.notifyEnabled === false,
              );
              await api.setNightSleepConfig(
                settings.notifyNightSleep === true,
                settings.notifyNightSleepStart ?? 22,
                settings.notifyNightSleepEnd ?? 7,
              );
              await api.setSyncInterval(
                Math.max(900, (settings.notifyIntervalMinutes ?? 15) * 60),
              );
            } catch (e) {
              console.warn("Could not mirror notification engine settings", e);
            }
          }

          // After successfully syncing preferences, trigger an immediate background sync
          // so the Android background worker can re-evaluate DND scheduling.
          try {
            await api.triggerSync();
          } catch (e) {
            console.warn("triggerSync failed", e);
          }
          return;
        } catch (e) {
          console.warn(
            `syncNotificationPreferences attempt ${attempt} failed`,
            e,
          );
          if (attempt < maxAttempts) {
            // exponential-ish backoff
            await new Promise((res) => setTimeout(res, attempt * 300));
            continue;
          }
          console.error(
            "Failed to sync notification preferences after retries",
            e,
          );
        }
      }
    })
    .catch((e) => {
      console.error("Failed to import api for notification sync", e);
    });
}

/**
 * The letter table the app actually calculates with: the user's saved rows,
 * plus automatic suggestions for letters found in their grades that have no
 * row yet. Saved rows always win, so the table in settings only needs touching
 * when the automatic guess is wrong.
 */
export const effectiveLetterRules = derived(
  [userSettings, letterScan],
  ([$s, $scan]): LetterRule[] =>
    buildLetterTable($s.letterGradeRules ?? [], $scan).map((r) => ({
      token: r.token,
      status: r.status,
      value: r.value,
    })),
);
