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
  insufficientThreshold: 5.5,
  // SE (schoolexamen) herkenning: "auto" | "magister" | "off". Alleen deze
  // twee sleutels horen bij Task E — andere settings blijven onaangeroerd.
  seDetection: "auto",
  grade_se_overrides: {} as Record<number, boolean>,
  zoomGraph: false,
  showWeekend: true,
  weekView: "auto",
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

function pickNotificationSettings(
  settings: typeof DEFAULT_SETTINGS,
): Record<(typeof NOTIFICATION_SETTING_KEYS)[number], boolean> {
  return {
    notifyMessages: settings.notifyMessages,
    notifyGrades: settings.notifyGrades,
    notifyDeadlines: settings.notifyDeadlines,
    notifyCalendar: settings.notifyCalendar,
    notifyAutoDnd: settings.notifyAutoDnd,
  };
}

if (typeof window !== "undefined") {
  let lastSyncedNotifPrefs: Record<
    (typeof NOTIFICATION_SETTING_KEYS)[number],
    boolean
  > | null = null;

  userSettings.subscribe((val) => {
    localStorage.setItem("user_settings", JSON.stringify(val));

    // Sync notification preferences to Android only when an actual
    // notification-related value changed (not on every settings write).
    const notifPrefs = pickNotificationSettings(val);
    const changed =
      lastSyncedNotifPrefs === null ||
      NOTIFICATION_SETTING_KEYS.some(
        (key) => notifPrefs[key] !== lastSyncedNotifPrefs![key],
      );
    if (changed) {
      lastSyncedNotifPrefs = notifPrefs;
      syncPreferencesToAndroid(val);
    }
  });
}

// Sync preferences to Android via Tauri bridge
function syncPreferencesToAndroid(settings: typeof DEFAULT_SETTINGS) {
  // Store in localStorage for Android to read
  localStorage.setItem(
    "friday_notification_prefs",
    JSON.stringify({
      notifyMessages: settings.notifyMessages ?? true,
      notifyGrades: settings.notifyGrades ?? true,
      notifyDeadlines: settings.notifyDeadlines ?? true,
      notifyCalendar: settings.notifyCalendar ?? true,
      notifyAutoDnd: settings.notifyAutoDnd ?? false,
    }),
  );

  // Also sync via Tauri command
  if (typeof window !== "undefined" && (window as any).__TAURI__) {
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
