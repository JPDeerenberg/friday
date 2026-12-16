import { writable } from "svelte/store";
import { isDemoMode } from "./demo-mode.ts";
import PACKAGE_JSON from "../../package.json" with { type: "json" };

// GitHub repo hosting the published releases (assets: .exe/.msi/.deb/.AppImage/.apk).
// NOTE: the local git remote still points at the old `agenda-tauri` name —
// GitHub redirects it to `friday`, and the release workflow publishes here.
export const UPDATE_REPO = "JPDeerenberg/friday";
export const UPDATE_CHECK_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
export const UPDATE_RELEASES_URL = `https://github.com/${UPDATE_REPO}/releases/latest`;

const CACHE_KEY = "friday-update-check";
/** Stored snooze/skip state: `{ version, until }` (`until === null` = skip). */
export const UPDATE_DISMISSED_KEY = "friday-update-dismissed";
/** `userSettings` key for the "Update-melding tonen" switch (default on). */
export const UPDATE_SETTING_KEY = "updateNotifications";
// 24h — keeps us far below the 60 req/h unauthenticated GitHub rate limit.
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
/** "Later" hides the dialog for 24 hours. */
export const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000;
/** Wait until the dashboard has been idle for this long before showing. */
export const UPDATE_IDLE_MS = 3_000;
/** Dev-only preview parameter: `?fake-update=9.9.9`. */
export const UPDATE_FAKE_PARAM = "fake-update";

export interface UpdateCheckResult {
  /** Running app version, e.g. "2.4.4" (no leading v). */
  current: string;
  /** Latest published release version, e.g. "2.4.3" (no leading v). */
  latest: string;
  /** Raw tag name, e.g. "v2.4.3". */
  tag: string;
  /** Release page URL to open in the browser. */
  htmlUrl: string;
  /** Release notes (may be empty). */
  notes: string;
  /** ISO publish date, may be empty. */
  publishedAt: string;
  updateAvailable: boolean;
  checkedAt: number;
  /** GitHub ETag for conditional `If-None-Match` requests (cheaper: 304). */
  etag?: string;
  /** True for the dev-only `?fake-update=` preview result. */
  devPreview?: boolean;
}

export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "up-to-date"; result: UpdateCheckResult }
  | { status: "available"; result: UpdateCheckResult }
  | { status: "error"; error: string };

/** Shared update state — written by ensureAutoUpdateCheck()/refreshUpdateStatus(). */
export const updateStatus = writable<UpdateState>({ status: "idle" });

export interface UpdateDismissal {
  version: string;
  /** Epoch-ms until which the version is hidden; null = skip this version. */
  until: number | null;
}

export interface UpdateSettingsLike {
  updateNotifications?: unknown;
}

export type UpdatePlatform =
  "android" | "windows" | "linux" | "macos" | "ios" | "web";

export interface UpdateShowContext {
  demo?: boolean;
  offline?: boolean;
  onboarding?: boolean;
  login?: boolean;
  gradeReveal?: boolean;
  packOpening?: boolean;
  gameActive?: boolean;
  /** How long the dashboard/app has been idle; must be >= UPDATE_IDLE_MS. */
  idleMs?: number;
  /** Current page id; when provided only the dashboard is eligible. */
  page?: string;
  whatsNewOpen?: boolean;
  platform?: UpdatePlatform;
  /** Web/PWA only: a newer service worker is waiting to activate. */
  waitingWorker?: boolean;
  /** Dev-only preview bypasses the waiting-worker requirement on web. */
  devPreview?: boolean;
  /** Optional actual running version to reject a stale cached result. */
  currentVersion?: string;
}

export interface UpdateShowInput {
  status: UpdateState;
  dismissed?: UpdateDismissal | null;
  settings?: unknown;
  context?: UpdateShowContext;
  now?: number;
}

export interface UpdateAction {
  kind: "open-release" | "reload-web";
  label: string;
  /** Release URL for native builds; always null for the web/PWA reload flow. */
  url: string | null;
  hint?: string;
}

/** Strip whitespace + leading "v"/"V" so " v2.4.3 " and "2.4.3" compare equal. */
export function normalizeVersion(v: string): string {
  return (v ?? "").trim().replace(/^[vV]/, "").trim();
}

/** Build version from package.json (synchronous, safe in web/Node/tests). */
export const APP_VERSION = normalizeVersion(
  typeof PACKAGE_JSON?.version === "string" ? PACKAGE_JSON.version : "",
);

/**
 * Compare two version strings numerically per dot-separated part.
 * Non-numeric suffixes (e.g. "-beta") are ignored for the numeric compare;
 * a version with more numeric parts only wins if the extra parts are > 0
 * (so "2.4" == "2.4.0").
 * @returns -1 if a < b, 0 if equal, 1 if a > b
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = normalizeVersion(a)
    .split(".")
    .map((p) => parseInt(p, 10));
  const pb = normalizeVersion(b)
    .split(".")
    .map((p) => parseInt(p, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = Number.isNaN(pa[i]) ? 0 : (pa[i] ?? 0);
    const nb = Number.isNaN(pb[i]) ? 0 : (pb[i] ?? 0);
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  return 0;
}

/** True when `latest` is strictly newer than `current`. */
export function isNewerVersion(latest: string, current: string): boolean {
  if (!normalizeVersion(latest) || !normalizeVersion(current)) return false;
  return compareVersions(current, latest) === -1;
}

export function parseRelease(
  json: {
    tag_name?: string;
    html_url?: string;
    body?: string | null;
    published_at?: string | null;
  },
  current: string,
): UpdateCheckResult {
  const tag = json.tag_name ?? "";
  const latest = normalizeVersion(tag);
  return {
    current: normalizeVersion(current),
    latest,
    tag,
    htmlUrl: json.html_url ?? UPDATE_RELEASES_URL,
    notes: typeof json.body === "string" ? json.body : "",
    publishedAt: typeof json.published_at === "string" ? json.published_at : "",
    updateAvailable: isNewerVersion(latest, current),
    checkedAt: Date.now(),
  };
}

/** Running app version from Tauri (reads tauri.conf.json version at build time). */
export async function getCurrentVersion(): Promise<string> {
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return normalizeVersion(await getVersion());
  } catch {
    return "0.0.0";
  }
}

// ---------------------------------------------------------------- dismissal

function defaultStorage(): Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
> | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage)
      return localStorage;
  } catch {
    // storage blocked
  }
  return null;
}

export function loadUpdateDismissal(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): UpdateDismissal | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(UPDATE_DISMISSED_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<UpdateDismissal>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.version !== "string" ||
      !parsed.version
    ) {
      return null;
    }
    if (parsed.until === null) {
      return { version: normalizeVersion(parsed.version), until: null };
    }
    if (typeof parsed.until !== "number" || !Number.isFinite(parsed.until)) {
      return null;
    }
    return {
      version: normalizeVersion(parsed.version),
      until: parsed.until,
    };
  } catch {
    return null;
  }
}

export function saveUpdateDismissal(
  dismissal: UpdateDismissal,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): UpdateDismissal {
  const normalized: UpdateDismissal = {
    version: normalizeVersion(dismissal.version),
    until: dismissal.until,
  };
  if (!storage) return normalized;
  try {
    storage.setItem(UPDATE_DISMISSED_KEY, JSON.stringify(normalized));
  } catch {
    // storage full/blocked — non-fatal
  }
  return normalized;
}

export function clearUpdateDismissal(
  storage: Pick<Storage, "removeItem"> | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(UPDATE_DISMISSED_KEY);
  } catch {
    // ignore
  }
}

/** "Later": hide this version for 24 hours. */
export function snoozeUpdate(
  version: string,
  now: number = Date.now(),
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): UpdateDismissal {
  return saveUpdateDismissal(
    { version, until: now + UPDATE_SNOOZE_MS },
    storage,
  );
}

/** "Deze versie overslaan": never show this version again (a newer one will). */
export function skipUpdateVersion(
  version: string,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): UpdateDismissal {
  return saveUpdateDismissal({ version, until: null }, storage);
}

export function isUpdateDismissed(
  version: string,
  dismissal: UpdateDismissal | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!dismissal) return false;
  if (normalizeVersion(dismissal.version) !== normalizeVersion(version)) {
    return false;
  }
  if (dismissal.until === null) return true;
  return (
    typeof dismissal.until === "number" &&
    Number.isFinite(dismissal.until) &&
    dismissal.until > now
  );
}

// ---------------------------------------------------------------- show logic

/** Missing setting means on; only an explicit `false` disables the popup. */
export function updateNotificationsEnabled(settings: unknown): boolean {
  if (!settings || typeof settings !== "object") return true;
  return (
    (settings as { updateNotifications?: unknown }).updateNotifications !==
    false
  );
}

/**
 * Pure gate for the update dialog. Requires an available update, notifications
 * enabled, not dismissed/snoozed for this version, no blocking context, and for
 * web/PWA a waiting service worker (or the dev-only preview flag).
 */
export function shouldShowUpdate(input: UpdateShowInput): boolean {
  const { status, dismissed, settings, context = {}, now = Date.now() } = input;
  if (status.status !== "available" || !status.result) return false;
  const result = status.result;
  if (!result.updateAvailable || !result.latest) return false;
  if (!updateNotificationsEnabled(settings)) return false;
  if (isUpdateDismissed(result.latest, dismissed, now)) return false;

  if (context.demo || context.offline || context.onboarding || context.login) {
    return false;
  }
  if (context.gradeReveal || context.packOpening || context.gameActive) {
    return false;
  }
  if (context.whatsNewOpen) return false;
  if (context.page !== undefined && context.page !== "dashboard") {
    return false;
  }
  if (context.idleMs !== undefined && context.idleMs < UPDATE_IDLE_MS) {
    return false;
  }
  if (
    context.currentVersion &&
    !isNewerVersion(result.latest, context.currentVersion)
  ) {
    return false;
  }
  if (
    context.platform === "web" &&
    !context.waitingWorker &&
    !context.devPreview
  ) {
    return false;
  }
  return true;
}

/** First ~10 lines of release notes, with an ellipsis when truncated. */
export function releaseNotesPreview(notes: string, maxLines = 10): string {
  if (!notes) return "";
  const lines = notes.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  if (lines.length <= maxLines) return lines.join("\n");
  return [...lines.slice(0, maxLines), "…"].join("\n");
}

/** Primary button per platform. Web/PWA never returns a GitHub URL. */
export function primaryUpdateAction(
  platform: UpdatePlatform,
  result: Pick<UpdateCheckResult, "htmlUrl" | "tag" | "devPreview"> | null,
  opts: { waitingWorker?: boolean } = {},
): UpdateAction | null {
  if (!result) return null;
  if (platform === "web") {
    if (!opts.waitingWorker && !result.devPreview) return null;
    return { kind: "reload-web", label: "Vernieuwen", url: null };
  }
  const url = result.htmlUrl || UPDATE_RELEASES_URL;
  if (platform === "android") {
    return {
      kind: "open-release",
      label: "Nu bijwerken",
      url,
      hint: "Download de nieuwste APK via GitHub Releases, of werk bij via F-Droid/Obtainium.",
    };
  }
  return { kind: "open-release", label: "Nu bijwerken", url };
}

/** Detect the current platform for the update dialog's primary action. */
export function detectUpdatePlatform(
  host: unknown = globalThis,
): UpdatePlatform {
  const w = host as {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: { metadata?: { currentPlatform?: unknown } };
    navigator?: {
      userAgent?: string;
      platform?: string;
      maxTouchPoints?: number;
    };
  };
  const tauri = !!w?.__TAURI__ || !!w?.__TAURI_INTERNALS__;
  if (!tauri) return "web";
  const meta = w?.__TAURI_INTERNALS__?.metadata?.currentPlatform;
  if (typeof meta === "string" && meta) {
    const m = meta.toLowerCase();
    if (m === "android") return "android";
    if (m === "ios") return "ios";
    if (m === "macos" || m === "darwin") return "macos";
    if (m === "windows") return "windows";
    if (m === "linux") return "linux";
  }
  const nav =
    w?.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined);
  const ua = `${nav?.userAgent ?? ""} ${nav?.platform ?? ""}`;
  if (/Android/i.test(ua)) return "android";
  if (
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && (nav?.maxTouchPoints ?? 0) > 1)
  ) {
    return "ios";
  }
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macos";
  if (/Linux/i.test(ua)) return "linux";
  return "linux";
}

// ------------------------------------------------------- dev-only preview

function isDevBuild(): boolean {
  try {
    return import.meta.env?.DEV === true;
  } catch {
    return false;
  }
}

/**
 * Dev-only preview result for `?fake-update=9.9.9`. Returns null outside
 * development builds or when the parameter is missing/invalid.
 */
export function devFakeUpdate(
  href: string | null | undefined,
  options: {
    isDev?: boolean;
    currentVersion?: string;
    now?: number;
  } = {},
): UpdateCheckResult | null {
  const isDev = options.isDev ?? isDevBuild();
  if (!isDev || !href) return null;
  try {
    const url = new URL(href, "http://localhost");
    const raw = url.searchParams.get(UPDATE_FAKE_PARAM);
    if (!raw) return null;
    const version = normalizeVersion(raw);
    if (!/^\d+(?:\.\d+){1,3}$/.test(version)) return null;
    return {
      current: normalizeVersion(options.currentVersion ?? "0.0.0"),
      latest: version,
      tag: `v${version}`,
      htmlUrl: `https://github.com/${UPDATE_REPO}/releases/tag/v${version}`,
      notes: `## Nieuw in ${version}\n\n- Voorbeeldrelease voor de ontwikkelaar.\n- Deze melding verschijnt alleen in de ontwikkelmodus.`,
      publishedAt: "",
      updateAvailable: true,
      checkedAt: options.now ?? Date.now(),
      devPreview: true,
    };
  } catch {
    return null;
  }
}

/** Read `?fake-update=` from the current browser URL (dev builds only). */
export function devFakeUpdateFromLocation(
  options: {
    isDev?: boolean;
    currentVersion?: string;
    now?: number;
  } = {},
): UpdateCheckResult | null {
  if (typeof location === "undefined") return null;
  return devFakeUpdate(location.href, options);
}

// --------------------------------------------------------------- caching

function readCache(): UpdateCheckResult | null {
  if (typeof window === "undefined" || !window.localStorage) return null;
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UpdateCheckResult;
    if (!parsed || typeof parsed !== "object" || !parsed.latest) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(result: UpdateCheckResult): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(result));
  } catch {
    // Storage full/blocked — non-fatal.
  }
}

function isCacheFresh(cached: UpdateCheckResult): boolean {
  return (
    typeof cached.checkedAt === "number" &&
    Date.now() - cached.checkedAt < UPDATE_CHECK_TTL_MS
  );
}

function responseHeader(res: Response, name: string): string | null {
  const headers = (
    res as { headers?: { get?: (key: string) => string | null } }
  ).headers;
  if (!headers || typeof headers.get !== "function") return null;
  return headers.get(name);
}

export interface CheckOptions {
  /** Bypass the 24h cache and hit the GitHub API. */
  force?: boolean;
  /** Override instead of reading the Tauri app version (used by tests). */
  currentVersion?: string;
  /** Override fetch (used by tests). */
  fetcher?: typeof fetch;
}

/**
 * Check GitHub for the latest published release.
 * Uses a 24h localStorage cache unless `force` is set.
 * Sends `If-None-Match` when a previous ETag is cached; a 304 reuses the
 * cached release and refreshes `checkedAt` (does not count against the limit).
 * Draft releases never appear here — the /latest endpoint only returns
 * published, non-draft, non-prerelease releases.
 */
export async function checkForUpdates(
  options: CheckOptions = {},
): Promise<UpdateCheckResult> {
  // Demo: never call GitHub. Present a quiet "up to date" state.
  if (isDemoMode()) {
    return {
      current: "demo",
      latest: "demo",
      tag: "demo",
      htmlUrl: "https://fridayapp.nl/",
      notes: "",
      publishedAt: "",
      updateAvailable: false,
      checkedAt: Date.now(),
    };
  }
  const cached = readCache();
  if (!options.force && cached && isCacheFresh(cached)) return cached;

  const current = options.currentVersion ?? (await getCurrentVersion());
  const doFetch = options.fetcher ?? fetch;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
  };
  if (cached?.etag) headers["If-None-Match"] = cached.etag;

  let res: Response;
  try {
    res = await doFetch(UPDATE_CHECK_URL, { headers });
  } catch {
    throw new Error(
      "Geen verbinding met GitHub. Controleer je internet en probeer opnieuw.",
    );
  }
  if (res.status === 403 || res.status === 429) {
    throw new Error("GitHub-limiet bereikt. Probeer het later opnieuw.");
  }
  if (res.status === 304) {
    if (!cached) {
      throw new Error(
        "GitHub gaf een onverwacht antwoord. Probeer het later opnieuw.",
      );
    }
    const refreshed: UpdateCheckResult = {
      ...cached,
      current: normalizeVersion(current),
      updateAvailable: isNewerVersion(cached.latest, current),
      checkedAt: Date.now(),
    };
    writeCache(refreshed);
    return refreshed;
  }
  if (!res.ok) {
    throw new Error(
      `GitHub gaf status ${res.status}. Probeer het later opnieuw.`,
    );
  }
  const json = (await res.json()) as {
    tag_name?: string;
    html_url?: string;
    body?: string | null;
    published_at?: string | null;
  };
  if (!json || typeof json.tag_name !== "string" || !json.tag_name) {
    throw new Error(
      "GitHub gaf een onverwacht antwoord. Probeer het later opnieuw.",
    );
  }
  const result = parseRelease(json, current);
  const etag = responseHeader(res, "etag") ?? responseHeader(res, "ETag");
  if (etag) result.etag = etag;
  writeCache(result);
  return result;
}

/**
 * Recompute update availability from a cached result against the actually
 * running version, so a dialog doesn't reappear after the user updated (the
 * 24h cache may still describe the previous version).
 */
async function refreshCachedAvailability(
  cached: UpdateCheckResult,
): Promise<UpdateCheckResult> {
  const running = normalizeVersion(await getCurrentVersion());
  const current =
    normalizeVersion(cached.current) && running && running !== "0.0.0"
      ? running
      : normalizeVersion(cached.current);
  const updateAvailable = isNewerVersion(cached.latest, current);
  if (
    current === cached.current &&
    updateAvailable === cached.updateAvailable
  ) {
    return cached;
  }
  const refreshed: UpdateCheckResult = {
    ...cached,
    current,
    updateAvailable,
  };
  writeCache(refreshed);
  return refreshed;
}

/** Silent startup check: only hits the network when the cache is stale. Never throws. */
export async function ensureAutoUpdateCheck(): Promise<void> {
  if (isDemoMode()) {
    updateStatus.set({
      status: "up-to-date",
      result: await checkForUpdates(),
    });
    return;
  }
  const fake = devFakeUpdateFromLocation();
  if (fake) {
    updateStatus.set({
      status: fake.updateAvailable ? "available" : "up-to-date",
      result: fake,
    });
    return;
  }
  const cached = readCache();
  if (cached && isCacheFresh(cached)) {
    const refreshed = await refreshCachedAvailability(cached);
    updateStatus.set(
      refreshed.updateAvailable
        ? { status: "available", result: refreshed }
        : { status: "up-to-date", result: refreshed },
    );
    return;
  }
  updateStatus.set({ status: "checking" });
  try {
    const result = await checkForUpdates();
    updateStatus.set(
      result.updateAvailable
        ? { status: "available", result }
        : { status: "up-to-date", result },
    );
  } catch (e) {
    updateStatus.set({
      status: "error",
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Manual check (button): always hits the network and surfaces errors via the store. */
export async function refreshUpdateStatus(): Promise<void> {
  const fake = devFakeUpdateFromLocation();
  if (fake) {
    updateStatus.set({
      status: fake.updateAvailable ? "available" : "up-to-date",
      result: fake,
    });
    return;
  }
  updateStatus.set({ status: "checking" });
  try {
    const result = await checkForUpdates({ force: true });
    updateStatus.set(
      result.updateAvailable
        ? { status: "available", result }
        : { status: "up-to-date", result },
    );
  } catch (e) {
    updateStatus.set({
      status: "error",
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
