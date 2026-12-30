<script lang="ts">
  import { onMount } from "svelte";
  import {
    isLoggedIn,
    loginError,
    accountInfo,
    personId,
    profilePicture,
  } from "#lib/stores.ts";
  import {
    startLoginFlow,
    getAccount,
    getPersonId,
    getProfilePicture,
    handleAuthCallback,
  } from "#lib/api.ts";
  import Button from "#lib/components/Button.svelte";
  import ErrorLogButton from "#lib/components/ErrorLogButton.svelte";
  import InstallPrompt from "#lib/components/InstallPrompt.svelte";
  import Logo from "#lib/components/Logo.svelte";
  import {
    isSomtodayEnabled,
    isSomtodayDesktopHost,
  } from "#lib/somtoday-flag.ts";
  import {
    startSomtodayLogin,
    startSomtodayPasteLogin,
    completeSomtodayPasteLogin,
    formatSomtodayError,
    normalizeSomtodaySummary,
    type SomtodaySummary,
  } from "#lib/somtoday-api.ts";
  import {
    clearSomtodaySsoAttempt,
    createSomtodaySsoStart,
    filterSomtodaySchools,
    formatSomtodayWebError,
    loadSomtodaySsoAttempt,
    parseSomtodaySsoCallback,
    saveSomtodaySsoAttempt,
    type SomtodaySchool,
  } from "#lib/somtoday-web.ts";
  import { sessionProvider, setActiveProvider } from "#lib/provider.ts";
  import {
    MAGISTER_SCHOOL_QUERY_MIN,
    formatMagisterLoginError,
    formatMagisterSchoolError,
    magisterSchoolQueryReady,
    type MagisterSchool,
  } from "#lib/magister-web.ts";
  import {
    MAGISTER_SSO_HELPER_FILENAMES,
    buildMagisterSsoHelperScript,
    clearMagisterSsoAttempt,
    createMagisterSsoStart,
    loadMagisterSsoAttempt,
    parseMagisterSsoPaste,
    saveMagisterSsoAttempt,
    type MagisterSsoHelperKind,
  } from "#lib/magister-sso.ts";
  import { probeWebServerHealth, type SessionTokens } from "#lib/backend.ts";
  import SomtodayProbe from "#lib/components/SomtodayProbe.svelte";
  import type { SomtodayProbeAuthEvent } from "#lib/somtoday-probe.ts";
  import {
    extractWebProbeFailure,
    isSomtodayProbeAvailableDesktop,
    isSomtodayProbeAvailableWeb,
  } from "#lib/somtoday-probe-api.ts";

  import {
    webBackend,
    saveWebSession,
    loadWebSession,
    webRequest,
    webRequestBytes,
    bytesToBase64,
  } from "#lib/web-session.ts";
  import { enterDemo, isDemoMode } from "#lib/demo-mode.ts";

  let loading = $state(false);
  let error = $state("");
  // Cold-start messaging: free Render sleeps after 15 min idle, so the first
  // login of the day can take 30–60 s. Timed messages keep that from looking
  // broken. Deliberately no hard timeout — it would kill legit slow logins.
  let loginStartedAt = $state(0);
  let loginElapsed = $state(0);
  let loginTimer: ReturnType<typeof setInterval> | null = null;

  function startLoginTimer() {
    stopLoginTimer();
    loginStartedAt = Date.now();
    loginElapsed = 0;
    loginTimer = setInterval(() => {
      loginElapsed = Date.now() - loginStartedAt;
    }, 1000);
  }

  function stopLoginTimer() {
    if (loginTimer) clearInterval(loginTimer);
    loginTimer = null;
  }

  // Web build (no Tauri runtime): password-form login against web-api.
  // Desktop/Android keep the OAuth system-browser flow below, untouched.
  const isTauri = typeof window !== "undefined" && !!(window as any).__TAURI__;

  // Somtoday login is an explicit build-time opt-in (VITE_SOMTODAY=1):
  // - desktop Tauri: embedded login window + paste fallback (Stage 2);
  // - web/PWA (non-Tauri, non-demo): password form through web-api (Stage 3).
  // With the flag unset nothing below changes the default Magister flow.
  const somtodayEnabled = isSomtodayEnabled();
  const somtodayDesktopAvailable = somtodayEnabled && isSomtodayDesktopHost();
  const somtodayWebAvailable = somtodayEnabled && !isTauri && !isDemoMode();
  const somtodayAvailable = somtodayDesktopAvailable || somtodayWebAvailable;
  let provider = $state<"magister" | "somtoday">("magister");
  let somtodayLoading = $state(false);
  let somtodayError = $state("");
  let somtodayStatus = $state("");
  let somtodaySummary = $state<SomtodaySummary | null>(null);
  let somtodayPasteLink = $state("");
  let somtodayPaste = $state("");
  let somtodayPasteCopied = $state(false);

  // Web Somtoday password login state (Stage 3; off unless flag + web host).
  let somtodaySchools = $state<SomtodaySchool[]>([]);
  let somtodaySchoolsLoaded = $state(false);
  let somtodaySchoolsLoading = $state(false);
  let somtodaySchoolsError = $state("");
  let somtodaySchoolQuery = $state("");
  let somtodaySchoolUuid = $state("");
  let somtodaySchoolName = $state("");
  let somtodaySchoolPlaats = $state("");
  let somtodayWebUsername = $state("");
  let somtodayWebPassword = $state("");
  let somtodayWebLoading = $state(false);
  let somtodayWebError = $state("");
  let somtodayWebStatus = $state("");
  let somtodayWebSummary = $state<SomtodaySummary | null>(null);
  let somtodayWebSsoOpen = $state(false);
  let somtodayWebSsoLoading = $state(false);
  let somtodayWebSsoExchanging = $state(false);
  let somtodayWebSsoUrl = $state("");
  let somtodayWebSsoPaste = $state("");
  let somtodayWebSsoError = $state("");
  let somtodayWebSsoStatus = $state("");
  let somtodayWebSsoNotice = $state("");
  // Somtoday test mode (Stage 4b): UI only when VITE_SOMTODAY=1 AND the
  // backend probe capability is available (desktop feature / web feature +
  // SOMTODAY_PROBE=1). Default off, so the existing UI is unchanged.
  let somtodayProbeAvailable = $state(false);
  let somtodayProbeConsent = $state(false);
  let somtodayProbeSeq = 0;
  let somtodayProbeAuthEvent = $state<SomtodayProbeAuthEvent | null>(null);

  function signalSomtodayProbeAuth(event: Omit<SomtodayProbeAuthEvent, "seq">) {
    somtodayProbeSeq += 1;
    somtodayProbeAuthEvent = { ...event, seq: somtodayProbeSeq };
  }

  function resetSomtodayAfterWipe() {
    setActiveProvider("magister");
    somtodaySummary = null;
    somtodayStatus = "";
    somtodayError = "";
    somtodayPaste = "";
    somtodayPasteLink = "";
    somtodayPasteCopied = false;
    somtodayWebSummary = null;
    somtodayWebStatus = "";
    somtodayWebError = "";
    somtodayWebUsername = "";
    somtodayWebPassword = "";
    somtodayWebSsoOpen = false;
    clearSomtodaySsoAttempt();
    somtodayWebSsoUrl = "";
    somtodayWebSsoPaste = "";
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
    somtodayWebSsoNotice = "";
    somtodayProbeAuthEvent = null;
  }

  function resetSomtodayAfterSessionLost() {
    setActiveProvider("magister");
    somtodaySummary = null;
    somtodayStatus = "";
    somtodayError = "";
    somtodayWebSummary = null;
    somtodayWebStatus = "";
    somtodayWebError = "";
    somtodayWebSsoOpen = false;
    clearSomtodaySsoAttempt();
    somtodayWebSsoUrl = "";
    somtodayWebSsoPaste = "";
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
    somtodayWebSsoNotice = "";
  }

  /**
   * Normal (non-probe) Somtoday login completed: load account + student id via
   * the provider-branched api.ts and enter the read-only app shell. Probe test
   * mode never calls this; it stays on the test screen so the report can be
   * shown/saved/refreshed/wiped.
   */
  async function enterSomtodayApp(): Promise<void> {
    setActiveProvider("somtoday");
    try {
      accountInfo.set(await getAccount());
    } catch (e) {
      console.warn("getAccount after Somtoday login failed", e);
    }
    const pid = await getPersonId();
    personId.set(pid);
    try {
      profilePicture.set(await getProfilePicture(pid));
    } catch {
      profilePicture.set(null);
    }
    isLoggedIn.set(true);
  }

  async function finishSomtodayDesktopLogin(): Promise<void> {
    try {
      await enterSomtodayApp();
    } catch (e) {
      somtodayError = formatSomtodayError(e);
    }
  }

  /** Testmodus is alleen actief als de gebruiker daarvoor toestemming gaf. */
  function somtodayProbeMode(): boolean {
    return somtodayProbeAvailable && somtodayProbeConsent;
  }

  async function checkSomtodayProbeAvailability() {
    if (!somtodayAvailable) return;
    let available = false;
    try {
      available = somtodayDesktopAvailable
        ? await isSomtodayProbeAvailableDesktop()
        : await isSomtodayProbeAvailableWeb();
    } catch {
      available = false;
    }
    somtodayProbeAvailable = available;
  }
  let filteredSomtodaySchools = $derived(
    filterSomtodaySchools(somtodaySchools, somtodaySchoolQuery),
  );
  let shownSomtodaySchools = $derived(filteredSomtodaySchools.slice(0, 60));

  // Listen only while the desktop login screen is mounted; clean up on destroy.
  $effect(() => {
    if (!somtodayDesktopAvailable) return;
    let cancelled = false;
    const cleanups: Array<() => void> = [];
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const offSuccess = await listen<SomtodaySummary>(
          "somtoday-auth-success",
          (event) => {
            if (cancelled) return;
            somtodaySummary = normalizeSomtodaySummary(event.payload);
            somtodayStatus = "Somtoday-login geslaagd";
            somtodayError = "";
            somtodayLoading = false;
            somtodayPaste = "";
            if (somtodayProbeMode()) {
              signalSomtodayProbeAuth({ kind: "success" });
              return;
            }
            void finishSomtodayDesktopLogin();
          },
        );
        if (cancelled) {
          offSuccess();
          return;
        }
        cleanups.push(offSuccess);
        const offError = await listen<string>(
          "somtoday-auth-error",
          (event) => {
            if (cancelled) return;
            somtodayError = formatSomtodayError(event.payload);
            somtodayLoading = false;
            if (somtodayProbeMode()) {
              signalSomtodayProbeAuth({
                kind: "error",
                message: somtodayError,
              });
            }
          },
        );
        if (cancelled) {
          offError();
          return;
        }
        cleanups.push(offError);
      } catch (e) {
        if (!cancelled) somtodayError = formatSomtodayError(e);
      }
    })();
    return () => {
      cancelled = true;
      for (const off of cleanups) off();
      cleanups.length = 0;
    };
  });

  async function beginSomtodayWindowLogin() {
    if (somtodayLoading) return;
    somtodayError = "";
    somtodayStatus = "";
    somtodaySummary = null;
    somtodayLoading = true;
    try {
      await startSomtodayLogin();
      somtodayStatus = "Rond het inloggen af in het Somtoday-venster.";
    } catch (e) {
      somtodayError = formatSomtodayError(e);
    } finally {
      somtodayLoading = false;
    }
  }

  async function beginSomtodayPasteLogin() {
    somtodayError = "";
    somtodayStatus = "";
    somtodaySummary = null;
    somtodayPaste = "";
    somtodayPasteCopied = false;
    if (somtodayLoading) return;
    somtodayLoading = true;
    try {
      somtodayPasteLink = await startSomtodayPasteLogin();
    } catch (e) {
      somtodayError = formatSomtodayError(e);
    } finally {
      somtodayLoading = false;
    }
  }

  async function copySomtodayPasteLink() {
    if (!somtodayPasteLink) return;
    try {
      await navigator.clipboard.writeText(somtodayPasteLink);
      somtodayPasteCopied = true;
    } catch {
      // Clipboard may be unavailable; the link stays visible and selectable.
    }
  }

  async function completeSomtodayPaste() {
    const pasted = somtodayPaste;
    if (!pasted.trim() || somtodayLoading) return;
    somtodayLoading = true;
    somtodayError = "";
    somtodayStatus = "";
    try {
      const summary = await completeSomtodayPasteLogin(pasted);
      somtodaySummary = normalizeSomtodaySummary(summary);
      somtodayStatus = "Somtoday-login geslaagd";
      somtodayPaste = "";
      if (somtodayProbeMode()) {
        signalSomtodayProbeAuth({ kind: "success" });
      } else {
        await enterSomtodayApp();
      }
    } catch (e) {
      somtodayError = formatSomtodayError(e);
      somtodayPaste = "";
      // The pending flow was consumed by the attempt; force a fresh link.
      somtodayPasteLink = "";
      somtodayPasteCopied = false;
      if (somtodayProbeMode()) {
        signalSomtodayProbeAuth({ kind: "error", message: somtodayError });
      }
    } finally {
      somtodayLoading = false;
    }
  }

  async function loadSomtodaySchools(force = false) {
    if (somtodaySchoolsLoading) return;
    if (somtodaySchoolsLoaded && !force) return;
    somtodaySchoolsLoading = true;
    somtodaySchoolsError = "";
    try {
      const list = await webBackend().somtodaySchools();
      somtodaySchools = list;
      somtodaySchoolsLoaded = true;
    } catch (e) {
      somtodaySchoolsError =
        e instanceof Error && e.message.trim()
          ? e.message.trim()
          : "Scholen ophalen mislukt. Probeer het opnieuw.";
    } finally {
      somtodaySchoolsLoading = false;
    }
  }

  $effect(() => {
    if (provider !== "somtoday" || !somtodayWebAvailable) return;
    if (somtodaySchoolsLoaded || somtodaySchoolsLoading || somtodaySchoolsError)
      return;
    void loadSomtodaySchools();
  });

  function selectSomtodaySchool(school: SomtodaySchool) {
    const changed = somtodaySchoolUuid !== school.uuid;
    somtodaySchoolUuid = school.uuid;
    somtodaySchoolName = school.naam;
    somtodaySchoolPlaats = school.plaats;
    somtodaySchoolQuery = "";
    somtodayWebError = "";
    if (changed) {
      clearSomtodaySsoAttempt();
      somtodayWebSsoUrl = "";
      somtodayWebSsoPaste = "";
      somtodayWebSsoError = "";
      somtodayWebSsoStatus = "";
      somtodayWebSsoNotice = "";
      if (somtodayWebSsoOpen) void prepareSomtodayWebSso();
    }
  }

  function clearSomtodaySchool() {
    somtodaySchoolUuid = "";
    somtodaySchoolName = "";
    somtodaySchoolPlaats = "";
    somtodayWebSsoOpen = false;
    clearSomtodaySsoAttempt();
    somtodayWebSsoUrl = "";
    somtodayWebSsoPaste = "";
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
    somtodayWebSsoNotice = "";
  }

  async function prepareSomtodayWebSso(): Promise<void> {
    if (!somtodaySchoolUuid) {
      somtodayWebSsoError = "Kies eerst je school.";
      return;
    }
    somtodayWebSsoLoading = true;
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
    somtodayWebSsoUrl = "";
    clearSomtodaySsoAttempt();
    try {
      const { attempt, url } = await createSomtodaySsoStart(
        somtodaySchoolUuid,
        somtodaySchoolName,
      );
      saveSomtodaySsoAttempt(attempt);
      somtodayWebSsoUrl = url;
    } catch (e) {
      somtodayWebSsoError =
        e instanceof Error && e.message.trim()
          ? e.message.trim()
          : "Somtoday-login voorbereiden is mislukt.";
    } finally {
      somtodayWebSsoLoading = false;
    }
  }

  function openSomtodayWebSsoPanel(): void {
    if (!somtodaySchoolUuid) {
      somtodayWebError = "Kies eerst je school.";
      return;
    }
    somtodayWebError = "";
    somtodayWebSsoOpen = true;
    somtodayWebSsoNotice = "";
    somtodayWebSsoPaste = "";
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
    void prepareSomtodayWebSso();
  }

  function closeSomtodayWebSsoPanel(): void {
    somtodayWebSsoOpen = false;
    somtodayWebSsoNotice = "";
    clearSomtodaySsoAttempt();
    somtodayWebSsoUrl = "";
    somtodayWebSsoPaste = "";
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
  }

  async function regenerateSomtodayWebSso(): Promise<void> {
    somtodayWebSsoPaste = "";
    await prepareSomtodayWebSso();
  }

  async function pasteSomtodayWebSsoClipboard(): Promise<void> {
    if (somtodayWebSsoExchanging) return;
    let text = "";
    try {
      if (!navigator.clipboard?.readText)
        throw new Error("clipboard unavailable");
      text = await navigator.clipboard.readText();
    } catch {
      somtodayWebSsoError =
        "Automatisch plakken lukte niet. Houd de link in het Somtoday-tabblad ingedrukt, kies Kopieer en plak hieronder.";
      return;
    }
    if (!text.trim()) {
      somtodayWebSsoError =
        "Het klembord is leeg. Kopieer eerst de link uit het Somtoday-tabblad.";
      return;
    }
    somtodayWebSsoPaste = text.trim();
    await completeSomtodayWebSso(text.trim());
  }

  function onSomtodayWebSsoPaste(e: ClipboardEvent): void {
    const text = e.clipboardData?.getData("text") ?? "";
    if (!text.trim()) return;
    e.preventDefault();
    somtodayWebSsoPaste = text.trim();
    void completeSomtodayWebSso(text.trim());
  }

  async function completeSomtodayWebSso(inputOverride?: string): Promise<void> {
    if (somtodayWebSsoExchanging) return;
    const input = inputOverride ?? somtodayWebSsoPaste;
    somtodayWebSsoError = "";
    somtodayWebSsoStatus = "";
    if (!input.trim()) {
      somtodayWebSsoError = "Plak eerst de link uit het Somtoday-tabblad.";
      return;
    }
    const attempt = loadSomtodaySsoAttempt();
    if (!attempt) {
      somtodayWebSsoPaste = "";
      somtodayWebSsoError =
        "Deze inlogpoging is verlopen. Klik op 'Nieuwe loginlink' en probeer het opnieuw.";
      return;
    }
    let parsed: { code: string; state: string };
    try {
      parsed = parseSomtodaySsoCallback(input, attempt.state);
    } catch (e) {
      somtodayWebSsoError =
        e instanceof Error && e.message.trim()
          ? e.message.trim()
          : "Ongeldige Somtoday-link.";
      return;
    }
    somtodayWebSsoExchanging = true;
    try {
      const result = await webBackend().somtodaySsoExchange(
        parsed.code,
        attempt.verifier,
      );
      await saveWebSession(result.tokens);
      clearSomtodaySsoAttempt();
      somtodayWebSsoPaste = "";
      somtodayWebSsoUrl = "";
      somtodayWebSummary = {
        schoolName: result.tokens.schoolName ?? (somtodaySchoolName || null),
        studentId: result.tokens.studentId ?? null,
        tenantUuid: result.tokens.tenantUuid ?? null,
        authenticated: true,
      };
      somtodayWebStatus = "Somtoday-login geslaagd";
      somtodayWebSsoStatus = "Somtoday-login geslaagd";
      somtodayWebError = "";
      somtodayWebPassword = "";
      if (somtodayProbeMode()) {
        signalSomtodayProbeAuth({ kind: "success" });
      } else {
        await enterSomtodayApp();
      }
    } catch (e) {
      somtodayWebSsoError = formatSomtodayWebError(e);
      if (somtodayProbeMode()) {
        const failure = extractWebProbeFailure(e);
        signalSomtodayProbeAuth({
          kind: "error",
          message: somtodayWebSsoError,
          failureReport: failure.report ?? undefined,
          loginTrace: failure.loginTrace,
        });
      }
    } finally {
      somtodayWebSsoExchanging = false;
    }
  }

  async function startSomtodayWebLogin() {
    if (somtodayWebLoading) return;
    somtodayWebError = "";
    somtodayWebStatus = "";
    if (!somtodaySchoolUuid) {
      somtodayWebError = "Kies eerst je school.";
      return;
    }
    if (!somtodayWebUsername.trim() || !somtodayWebPassword) {
      somtodayWebError = "Vul je gebruikersnaam en wachtwoord in.";
      return;
    }
    somtodayWebLoading = true;
    const schoolUuid = somtodaySchoolUuid;
    const username = somtodayWebUsername.trim();
    const password = somtodayWebPassword;
    try {
      if (somtodayProbeMode()) {
        // Test mode: same single password POST, probe flag asks the server
        // for the redacted login trace + failure report. Never retried.
        const result = await webBackend().somtodayLoginProbe(
          schoolUuid,
          username,
          password,
        );
        await saveWebSession(result.tokens);
        somtodayWebPassword = "";
        somtodayWebSummary = {
          schoolName: result.tokens.schoolName ?? (somtodaySchoolName || null),
          studentId: result.tokens.studentId ?? null,
          tenantUuid: result.tokens.tenantUuid ?? null,
          authenticated: true,
        };
        somtodayWebStatus = "Somtoday-login geslaagd";
        signalSomtodayProbeAuth({
          kind: "success",
          loginTrace: result.loginTrace,
        });
      } else {
        // Exactly one password POST: no automatic retry/backoff (WebBackend).
        const result = await webBackend().somtodayLogin(
          schoolUuid,
          username,
          password,
        );
        await saveWebSession(result.tokens);
        somtodayWebPassword = "";
        somtodayWebSummary = {
          schoolName: result.tokens.schoolName ?? (somtodaySchoolName || null),
          studentId: result.tokens.studentId ?? null,
          tenantUuid: result.tokens.tenantUuid ?? null,
          authenticated: true,
        };
        somtodayWebStatus = "Somtoday-login geslaagd";
        // Normal login enters the read-only app; test mode stays on this
        // screen so the probe report can be shown/saved/refreshed/wiped.
        await enterSomtodayApp();
      }
    } catch (e) {
      const message = formatSomtodayWebError(e);
      if (message.toLocaleLowerCase("nl").includes("single sign-on")) {
        // The school/account uses SSO: switch directly to the guided browser
        // flow instead of showing a dead-end password error.
        somtodayWebError = "";
        somtodayWebSsoOpen = true;
        somtodayWebSsoNotice =
          "Deze school gebruikt single sign-on. Log hieronder in via je school.";
        somtodayWebSsoPaste = "";
        somtodayWebSsoError = "";
        somtodayWebSsoStatus = "";
        await prepareSomtodayWebSso();
      } else {
        // Server Dutch message mapped to a safe user-facing error.
        somtodayWebError = message;
        if (somtodayProbeMode()) {
          const failure = extractWebProbeFailure(e);
          signalSomtodayProbeAuth({
            kind: "error",
            message: somtodayWebError,
            failureReport: failure.report ?? undefined,
            loginTrace: failure.loginTrace,
          });
        }
      }
    } finally {
      somtodayWebLoading = false;
    }
  }

  async function detectExistingSomtodayWebSession() {
    try {
      const tokens = await loadWebSession();
      if (!tokens || sessionProvider(tokens) !== "somtoday") return;
      somtodayWebSummary = {
        schoolName: tokens.schoolName ?? null,
        studentId: tokens.studentId ?? null,
        tenantUuid: tokens.tenantUuid ?? null,
        authenticated: true,
      };
      somtodayWebStatus = "Je bent ingelogd met Somtoday.";
      somtodayWebError = "";
    } catch {
      // Reading IndexedDB may fail (private mode); the form still works.
    }
  }

  onMount(() => {
    if (somtodayWebAvailable) void detectExistingSomtodayWebSession();
    if (somtodayAvailable) void checkSomtodayProbeAvailability();
  });

  /** Turn provider/server errors into a Dutch next step. */
  function friendlyLoginError(e: any): string {
    return formatMagisterLoginError(e);
  }
  let magisterSchoolQuery = $state("");
  let magisterSchools = $state<MagisterSchool[]>([]);
  let magisterSchoolsLoading = $state(false);
  let magisterSchoolsSearched = $state(false);
  let magisterSchoolsError = $state("");
  let magisterSchoolId = $state("");
  let magisterSchoolName = $state("");
  let magisterManualSchool = $state("");
  let magisterManualMode = $state(false);
  let magisterSchoolSearchNonce = $state(0);
  let magisterSchoolRequestSeq = 0;
  let username = $state("");
  let password = $state("");
  let showPassword = $state(false);

  type MagisterSsoPlatform = "windows" | "mac" | "linux" | "mobile" | "other";

  function detectMagisterSsoPlatform(): MagisterSsoPlatform {
    if (typeof navigator === "undefined") return "other";
    const ua = navigator.userAgent ?? "";
    const platform =
      (navigator as any).userAgentData?.platform || navigator.platform || "";
    const both = `${platform} ${ua}`;
    if (
      /android|iphone|ipad|ipod|mobile/i.test(ua) ||
      (/mac/i.test(platform) && navigator.maxTouchPoints > 1)
    ) {
      return "mobile";
    }
    if (/win/i.test(both)) return "windows";
    if (/mac/i.test(both)) return "mac";
    if (/linux/i.test(both)) return "linux";
    return "other";
  }

  const magisterSsoPlatform = detectMagisterSsoPlatform();
  let magisterSsoOpen = $state(false);
  let magisterSsoPreparing = $state(false);
  let magisterSsoExchanging = $state(false);
  let magisterSsoPaste = $state("");
  let magisterSsoError = $state("");
  let magisterSsoStatus = $state("");
  let magisterSsoNotice = $state("");
  let magisterSsoLink = $state("");
  let magisterSsoLinkCopied = $state(false);

  $effect(() => {
    const seq = ++magisterSchoolRequestSeq;
    void magisterSchoolSearchNonce;
    if (isTauri || provider !== "magister") return;
    if (magisterSchoolId || magisterManualMode) return;
    const query = magisterSchoolQuery.trim();
    if (!magisterSchoolQueryReady(query)) {
      magisterSchools = [];
      magisterSchoolsLoading = false;
      magisterSchoolsSearched = false;
      magisterSchoolsError = "";
      return;
    }
    magisterSchoolsLoading = true;
    magisterSchoolsSearched = false;
    magisterSchoolsError = "";
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const list = await webBackend().magisterSchools(query);
          if (seq !== magisterSchoolRequestSeq) return;
          magisterSchools = list;
          magisterSchoolsSearched = true;
        } catch (e) {
          if (seq !== magisterSchoolRequestSeq) return;
          magisterSchools = [];
          magisterSchoolsSearched = true;
          magisterSchoolsError = formatMagisterSchoolError(e);
        } finally {
          if (seq === magisterSchoolRequestSeq) magisterSchoolsLoading = false;
        }
      })();
    }, 250);
    return () => clearTimeout(timer);
  });

  function selectMagisterSchool(school: MagisterSchool) {
    magisterSchoolId = school.id;
    magisterSchoolName = school.name;
    magisterSchoolQuery = "";
    magisterSchools = [];
    magisterSchoolsError = "";
    magisterSchoolsSearched = false;
    magisterManualMode = false;
    magisterManualSchool = "";
    error = "";
  }

  function clearMagisterSchool() {
    magisterSchoolId = "";
    magisterSchoolName = "";
    magisterSchoolQuery = "";
    magisterSchools = [];
    magisterSchoolsError = "";
    magisterSchoolsSearched = false;
  }

  function retryMagisterSchools() {
    magisterSchoolSearchNonce += 1;
  }

  function useManualMagisterSchool() {
    magisterManualMode = true;
    magisterSchoolId = "";
    magisterSchoolName = "";
    magisterSchoolQuery = "";
    magisterSchools = [];
    magisterSchoolsError = "";
    magisterSchoolsSearched = false;
  }

  function backToMagisterPicker() {
    magisterManualMode = false;
    magisterManualSchool = "";
  }

  async function finishMagisterWebLogin(tokens: SessionTokens): Promise<void> {
    clearMagisterSsoAttempt();
    await saveWebSession(tokens);
    password = "";
    accountInfo.set(await webRequest("GET", "account?noCache=0"));
    const pid = tokens.personId;
    if (pid == null) throw new Error("Geen leerling gevonden bij dit account.");
    personId.set(pid);
    isLoggedIn.set(true);
    try {
      const pic = await webRequestBytes(`leerlingen/${pid}/foto`);
      profilePicture.set(pic ? bytesToBase64(pic) : null);
    } catch (_) {}
  }

  async function startWebLogin() {
    const schoolName = magisterSchoolId
      ? magisterSchoolName
      : magisterManualSchool.trim();
    if (!schoolName) {
      error = "Kies eerst je school.";
      return;
    }
    if (!username.trim() || !password) {
      error = "Vul gebruikersnaam en wachtwoord in.";
      return;
    }
    loading = true;
    error = "";
    startLoginTimer();
    try {
      const result = await webBackend().login(
        schoolName,
        username.trim(),
        password,
        magisterSchoolId || undefined,
      );
      await finishMagisterWebLogin(result.tokens);
      // Stay loading until the isLoggedIn effect clears it.
    } catch (e: any) {
      const message = friendlyLoginError(e);
      loading = false;
      if (/single[\s-]*sign[\s-]*on/i.test(message)) {
        password = "";
        openMagisterSsoPanel(message);
      } else {
        error = message;
      }
    } finally {
      stopLoginTimer();
    }
  }

  function openMagisterSsoPanel(notice = ""): void {
    error = "";
    magisterSsoOpen = true;
    magisterSsoNotice = notice;
    magisterSsoPaste = "";
    magisterSsoError = "";
    magisterSsoStatus = "";
    magisterSsoLink = "";
    magisterSsoLinkCopied = false;
    clearMagisterSsoAttempt();
    void probeWebServerHealth().catch(() => {});
  }

  function closeMagisterSsoPanel(): void {
    magisterSsoOpen = false;
    magisterSsoNotice = "";
    magisterSsoPaste = "";
    magisterSsoError = "";
    magisterSsoStatus = "";
    magisterSsoLink = "";
    magisterSsoLinkCopied = false;
    clearMagisterSsoAttempt();
  }

  async function downloadMagisterSsoHelper(): Promise<void> {
    if (magisterSsoPlatform === "mobile") {
      magisterSsoError = "Dit werkt alleen op een computer.";
      return;
    }
    if (magisterSsoPreparing) return;
    magisterSsoPreparing = true;
    magisterSsoError = "";
    magisterSsoNotice = "";
    magisterSsoStatus = "";
    try {
      const kind: MagisterSsoHelperKind =
        magisterSsoPlatform === "windows"
          ? "cmd"
          : magisterSsoPlatform === "mac"
            ? "command"
            : "sh";
      const { attempt, url } = await createMagisterSsoStart();
      saveMagisterSsoAttempt(attempt);
      const filename = MAGISTER_SSO_HELPER_FILENAMES[kind];
      const script = buildMagisterSsoHelperScript(kind, url);
      const blob = new Blob([script], {
        type: "text/plain;charset=utf-8",
      });
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      magisterSsoStatus = `${filename} gedownload. Open het bestand om in te loggen.`;
    } catch (e) {
      magisterSsoError = formatMagisterLoginError(e);
    } finally {
      magisterSsoPreparing = false;
    }
  }

  async function copyMagisterSsoLink(): Promise<void> {
    if (magisterSsoPreparing) return;
    magisterSsoPreparing = true;
    magisterSsoError = "";
    magisterSsoNotice = "";
    magisterSsoStatus = "";
    magisterSsoLinkCopied = false;
    try {
      const { attempt, url } = await createMagisterSsoStart();
      saveMagisterSsoAttempt(attempt);
      magisterSsoLink = url;
      try {
        await navigator.clipboard.writeText(url);
        magisterSsoLinkCopied = true;
      } catch {
        // Clipboard may be unavailable; the link stays visible and selectable.
      }
    } catch (e) {
      magisterSsoError = formatMagisterLoginError(e);
    } finally {
      magisterSsoPreparing = false;
    }
  }

  function onMagisterSsoPaste(e: ClipboardEvent): void {
    const text = e.clipboardData?.getData("text") ?? "";
    if (!text.trim()) return;
    e.preventDefault();
    magisterSsoPaste = text.trim();
    void completeMagisterSso(text.trim());
  }

  async function completeMagisterSso(inputOverride?: string): Promise<void> {
    if (magisterSsoExchanging || magisterSsoPreparing) return;
    const input = inputOverride ?? magisterSsoPaste;
    magisterSsoError = "";
    magisterSsoStatus = "";
    if (!input.trim()) {
      magisterSsoError =
        "Plak eerst de code of link die het hulpprogramma toont.";
      return;
    }
    const attempt = loadMagisterSsoAttempt();
    if (!attempt) {
      magisterSsoPaste = "";
      magisterSsoError =
        "Deze inlogpoging is verlopen of ontbreekt. Download het hulpprogramma opnieuw.";
      return;
    }
    let parsed: { code: string; state: string };
    try {
      parsed = parseMagisterSsoPaste(input, attempt.state);
    } catch (e) {
      magisterSsoError =
        e instanceof Error && e.message.trim()
          ? e.message.trim()
          : "Ongeldige Magister-code of -link.";
      return;
    }
    magisterSsoExchanging = true;
    try {
      const result = await webBackend().magisterSsoExchange(
        parsed.code,
        attempt.verifier,
        attempt.nonce,
      );
      await finishMagisterWebLogin(result.tokens);
      magisterSsoPaste = "";
      magisterSsoLink = "";
      magisterSsoStatus = "Magister-login geslaagd";
    } catch (e) {
      magisterSsoError = formatMagisterLoginError(e);
    } finally {
      magisterSsoExchanging = false;
    }
  }

  // +layout.svelte is the sole owner of processing the deep-link callback
  // and the auth-success/auth-error events now (it's mounted for the
  // app's whole lifetime, unlike this screen) — this just reacts to the
  // shared stores it updates instead of listening for those events itself.
  // This component used to *also* listen for `auth-callback` and invoke
  // the token exchange itself, which meant every redirect back from
  // Magister fired the exchange twice with the same single-use OAuth code;
  // whichever call lost always failed with "No auth flow in progress",
  // which is what made login look stuck.
  $effect(() => {
    if ($isLoggedIn) {
      loading = false;
      stopLoginTimer();
    }
  });

  $effect(() => {
    if ($loginError) {
      error = $loginError;
      loading = false;
    }
  });

  async function startLogin() {
    setActiveProvider("magister");
    loading = true;
    error = "";
    loginError.set("");

    try {
      await startLoginFlow();
      // Stay in the loading state until +layout.svelte flips `isLoggedIn`
      // or `loginError` in response to the redirect.
    } catch (e: any) {
      error = friendlyLoginError(e);
      loading = false;
    }
  }

  let manualUrl = $state("");

  async function submitManualUrl() {
    if (!manualUrl.trim()) return;
    error = "";
    try {
      const account = await handleAuthCallback(manualUrl.trim());
      accountInfo.set(account);
      const pid = await getPersonId();
      personId.set(pid);
      isLoggedIn.set(true);
      try {
        const pic = await getProfilePicture(pid);
        profilePicture.set(pic);
      } catch (_) {}
    } catch (e: any) {
      error = friendlyLoginError(e);
    }
  }
</script>

<div class="flex items-center justify-center min-h-screen bg-surface-950 p-4">
  <div class="w-full max-w-md">
    <!-- Logo -->
    <div class="text-center mb-8">
      <div
        class="w-20 h-20 rounded-2xl bg-gradient-to-br from-primary-500 via-primary-600 to-accent-500 flex items-center justify-center mx-auto mb-4 shadow-lg shadow-primary-500/20 text-on-fill p-3"
      >
        <Logo class="w-full h-full" title="Friday logo" />
      </div>
      <h1 class="text-2xl font-bold text-gray-100">Friday</h1>
      <p class="text-sm text-gray-500 mt-1">
        {provider === "somtoday" && somtodayAvailable
          ? "Log in met je Somtoday-account"
          : "Log in met je Magister account"}
      </p>
    </div>

    <!-- Login card -->
    <div class="glass rounded-2xl p-6 space-y-5">
      {#if somtodayAvailable}
        <div
          class="flex gap-2 p-1 rounded-xl bg-surface-900 border border-surface-700/60"
          role="tablist"
          aria-label="Kies je schoolplatform"
        >
          <button
            type="button"
            role="tab"
            aria-selected={provider === "magister"}
            onclick={() => {
              provider = "magister";
              somtodayError = "";
            }}
            class="flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-colors {provider ===
            'magister'
              ? 'bg-primary-500/20 text-primary-200'
              : 'text-gray-400 hover:text-gray-200'}"
          >
            Magister
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={provider === "somtoday"}
            onclick={() => {
              provider = "somtoday";
              somtodayError = "";
            }}
            class="flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-colors {provider ===
            'somtoday'
              ? 'bg-primary-500/20 text-primary-200'
              : 'text-gray-400 hover:text-gray-200'}"
          >
            Somtoday
          </button>
        </div>
      {/if}

      {#if provider === "somtoday" && somtodayAvailable}
        <div class="space-y-4">
          <div
            class="rounded-xl border border-surface-700/60 bg-surface-900/60 p-4 space-y-2"
          >
            <p class="text-sm font-medium text-gray-200">
              Inloggen met Somtoday
            </p>
            {#if somtodayDesktopAvailable}
              <p class="text-xs text-gray-400 leading-relaxed">
                Je logt in op Somtoday's eigen pagina. Je wachtwoord komt nooit
                bij Friday terecht.
              </p>
            {:else}
              <p class="text-xs text-gray-400 leading-relaxed">
                Je wachtwoord gaat één keer via onze server naar Somtoday en
                wordt niet opgeslagen.
              </p>
            {/if}
            <div class="flex flex-wrap items-center gap-2 pt-1">
              <ErrorLogButton
                label="Foutlog kopiëren"
                variant="outlined"
                size="sm"
              />
              <span class="text-[11px] text-gray-500">
                Bij problemen; geen wachtwoorden of tokens.
              </span>
            </div>
          </div>

          <SomtodayProbe
            enabled={somtodayProbeAvailable}
            platform={somtodayDesktopAvailable ? "desktop" : "web"}
            bind:consent={somtodayProbeConsent}
            authEvent={somtodayProbeAuthEvent}
            onWiped={resetSomtodayAfterWipe}
            onSessionLost={resetSomtodayAfterSessionLost}
          >
            {#snippet children()}
              {#if somtodayDesktopAvailable}
                <Button
                  onclick={beginSomtodayWindowLogin}
                  disabled={somtodayLoading}
                  class="w-full"
                >
                  {somtodayLoading ? "Bezig..." : "Inloggen met Somtoday"}
                </Button>

                <div class="pt-4 border-t border-surface-700/50 space-y-3">
                  <p class="text-sm font-medium text-gray-200">
                    Lukt het venster niet? Log in via plakken
                  </p>
                  <p class="text-xs text-gray-400 leading-relaxed">
                    Open de Somtoday-loginlink in een privé- of incognitovenster
                    en log in bij je school. Somtoday stuurt je daarna naar een
                    adres dat begint met
                    <code class="bg-surface-950 px-1 rounded">
                      somtoday://
                    </code>. In Chrome gebeurt er dan niets. Open vóór het
                    inloggen DevTools (F12) → <strong>Network</strong>, zet
                    <strong>Preserve log</strong> aan en zoek na het inloggen op
                    <code class="bg-surface-950 px-1 rounded">
                      somtoday://
                    </code>. Open <strong>Headers → Response Headers</strong>
                    en kopieer de hele
                    <code class="bg-surface-950 px-1 rounded">
                      location:
                    </code>-regel.
                  </p>
                  {#if !somtodayPasteLink}
                    <Button
                      variant="tonal"
                      onclick={beginSomtodayPasteLogin}
                      disabled={somtodayLoading}
                      class="w-full"
                    >
                      Maak inloglink voor plakken
                    </Button>
                  {:else}
                    <div class="space-y-1">
                      <label
                        for="somtoday-paste-link"
                        class="block text-xs text-gray-400"
                      >
                        Inloglink (open in een privévenster)
                      </label>
                      <div class="flex gap-2">
                        <input
                          id="somtoday-paste-link"
                          type="text"
                          readonly
                          value={somtodayPasteLink}
                          class="flex-1 min-w-0 px-3 py-2 rounded-lg bg-surface-900 border border-surface-600 text-gray-300 text-xs"
                        />
                        <Button
                          variant="tonal"
                          onclick={copySomtodayPasteLink}
                          class="px-3"
                        >
                          {somtodayPasteCopied ? "Gekopieerd" : "Kopieer"}
                        </Button>
                      </div>
                    </div>
                    <div class="space-y-1">
                      <label
                        for="somtoday-paste"
                        class="block text-xs text-gray-400"
                      >
                        Plak hier het <code class="bg-surface-950 px-1 rounded">
                          somtoday://...
                        </code>-adres of de hele
                        <code class="bg-surface-950 px-1 rounded">
                          location:
                        </code>-regel
                      </label>
                      <textarea
                        id="somtoday-paste"
                        bind:value={somtodayPaste}
                        rows="3"
                        placeholder="somtoday://nl.topicus.somtoday.leerling/oauth/callback?code=..."
                        class="w-full px-3 py-2 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-xs font-mono"
                        onkeydown={(e) => {
                          if (e.key === "Enter" && (e.ctrlKey || e.metaKey))
                            completeSomtodayPaste();
                        }}></textarea>
                      <p class="text-[11px] text-gray-500">
                        Je kunt de hele regel plakken; de code wordt maar één
                        keer gebruikt.
                      </p>
                    </div>
                    <Button
                      onclick={completeSomtodayPaste}
                      disabled={somtodayLoading || !somtodayPaste.trim()}
                      class="w-full"
                    >
                      {somtodayLoading ? "Bezig..." : "Inloggen voltooien"}
                    </Button>
                  {/if}
                </div>

                {#if somtodayStatus}
                  <div
                    class="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-sm space-y-1"
                  >
                    <p>{somtodayStatus}</p>
                    {#if somtodaySummary?.authenticated}
                      <p class="text-xs text-emerald-200/80">
                        {somtodaySummary.schoolName ?? "Somtoday-school"}
                        {#if somtodaySummary.studentId}
                          · leerling-id {somtodaySummary.studentId}
                        {/if}
                      </p>
                      <p class="text-[11px] text-emerald-200/60">
                        {somtodayProbeMode()
                          ? "Testmodus actief; de app blijft op dit scherm."
                          : "Je wordt doorgestuurd naar Friday."}
                      </p>
                    {/if}
                  </div>
                {/if}
                {#if somtodayError}
                  <div
                    class="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm"
                  >
                    {somtodayError}
                  </div>
                {/if}
              {:else if somtodayWebAvailable}
                {#if somtodayWebSummary?.authenticated}
                  <div
                    class="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-sm space-y-1"
                  >
                    <p>{somtodayWebStatus || "Somtoday-login geslaagd"}</p>
                    <p class="text-xs text-emerald-200/80">
                      {somtodayWebSummary.schoolName ?? "Somtoday-school"}
                      {#if somtodayWebSummary.studentId}
                        · leerling-id {somtodayWebSummary.studentId}
                      {/if}
                    </p>
                    <p class="text-[11px] text-emerald-200/60">
                      {somtodayProbeMode()
                        ? "Testmodus actief; de app blijft op dit scherm."
                        : "Je wordt doorgestuurd naar Friday."}
                    </p>
                  </div>
                  <p class="text-xs text-gray-500 text-center leading-relaxed">
                    Je sessie is lokaal in deze browser opgeslagen.
                  </p>
                {:else}
                  <div class="space-y-3">
                    <div>
                      <label
                        for="somtoday-school-search"
                        class="block text-xs text-gray-400 mb-1"
                      >
                        School
                      </label>
                      {#if somtodaySchoolUuid}
                        <div
                          class="flex items-center justify-between gap-2 rounded-lg bg-surface-900 border border-surface-600 px-3 py-2.5"
                        >
                          <div class="min-w-0">
                            <p class="text-sm text-gray-200 truncate">
                              {somtodaySchoolName}
                            </p>
                            {#if somtodaySchoolPlaats}
                              <p class="text-xs text-gray-500 truncate">
                                {somtodaySchoolPlaats}
                              </p>
                            {/if}
                          </div>
                          <button
                            type="button"
                            onclick={clearSomtodaySchool}
                            class="text-xs text-gray-400 hover:text-gray-200 shrink-0"
                          >
                            Andere school
                          </button>
                        </div>
                      {:else if somtodaySchoolsLoading}
                        <p class="text-xs text-gray-400 py-2">
                          Scholen laden...
                        </p>
                      {:else if somtodaySchoolsError}
                        <div class="space-y-2">
                          <p class="text-xs text-red-400">
                            {somtodaySchoolsError}
                          </p>
                          <Button
                            variant="tonal"
                            onclick={() => loadSomtodaySchools(true)}
                            class="w-full py-2 text-xs"
                          >
                            Opnieuw proberen
                          </Button>
                        </div>
                      {:else}
                        <input
                          id="somtoday-school-search"
                          type="search"
                          bind:value={somtodaySchoolQuery}
                          placeholder="Zoek op schoolnaam of plaats"
                          autocomplete="off"
                          class="w-full px-3 py-2.5 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                        />
                        {#if filteredSomtodaySchools.length === 0}
                          <p class="text-xs text-gray-500 py-1 mt-1">
                            Geen scholen gevonden.
                          </p>
                        {:else}
                          <div
                            class="mt-1 max-h-48 overflow-y-auto rounded-lg border border-surface-600 bg-surface-900 divide-y divide-surface-700/60"
                          >
                            {#each shownSomtodaySchools as school (school.uuid)}
                              <button
                                type="button"
                                onclick={() => selectSomtodaySchool(school)}
                                class="w-full text-left px-3 py-2 hover:bg-surface-800 focus:bg-surface-800 focus:outline-none"
                              >
                                <span class="block text-sm text-gray-200">
                                  {school.naam}
                                </span>
                                {#if school.plaats}
                                  <span class="block text-xs text-gray-500">
                                    {school.plaats}
                                  </span>
                                {/if}
                              </button>
                            {/each}
                          </div>
                          {#if filteredSomtodaySchools.length > shownSomtodaySchools.length}
                            <p class="text-[11px] text-gray-500 mt-1">
                              Meer dan {shownSomtodaySchools.length} scholen — typ
                              om verder te filteren.
                            </p>
                          {/if}
                        {/if}
                      {/if}
                    </div>
                    {#if somtodayWebSsoOpen}
                      <div
                        class="rounded-xl border border-surface-600 bg-surface-900/70 p-3 space-y-3"
                      >
                        <div class="space-y-0.5">
                          <p class="text-sm font-medium text-gray-200">
                            Inloggen via je school
                          </p>
                          <p class="text-xs text-gray-400">
                            Google, Microsoft of een andere school-login
                          </p>
                        </div>
                        {#if somtodayWebSsoNotice}
                          <p
                            class="rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2 text-xs text-amber-200"
                          >
                            {somtodayWebSsoNotice}
                          </p>
                        {/if}
                        <ol
                          class="text-xs text-gray-300 space-y-1.5 list-decimal pl-4 leading-relaxed"
                        >
                          <li>
                            Klik op <strong>Open Somtoday-login</strong> en log in
                            met je schoolaccount.
                          </li>
                          <li>
                            Somtoday toont daarna
                            <em>
                              “Tijdens het inloggen is er iets mis gegaan”
                            </em>. Dat hoort erbij; negeer de melding.
                          </li>
                          <li>
                            Kopieer de <strong>hele link</strong> uit de
                            adresbalk. Op iPhone: houd de adresbalk ingedrukt →
                            <strong>Kopieer</strong>, of gebruik
                            <strong>Deel → Kopieer link</strong>.
                          </li>
                        </ol>
                        <div class="space-y-1.5">
                          {#if somtodayWebSsoLoading}
                            <div
                              class="w-full h-10 rounded-m3-lg-inc flex items-center justify-center bg-surface-800 text-xs text-gray-400"
                            >
                              Loginlink maken...
                            </div>
                          {:else if somtodayWebSsoUrl}
                            <a
                              href={somtodayWebSsoUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              class="btn relative inline-flex items-center justify-center gap-2 motion-press h-10 px-6 rounded-m3-lg-inc text-label-large bg-[var(--m3-primary)] text-on-primary hover:brightness-110 active:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950 w-full"
                            >
                              Open Somtoday-login
                            </a>
                            <button
                              type="button"
                              onclick={() => void regenerateSomtodayWebSso()}
                              disabled={somtodayWebSsoLoading ||
                                somtodayWebSsoExchanging}
                              class="w-full text-[11px] text-gray-400 hover:text-gray-200 disabled:opacity-40"
                            >
                              Nieuwe loginlink
                            </button>
                          {:else}
                            <Button
                              variant="tonal"
                              onclick={() => void prepareSomtodayWebSso()}
                              disabled={somtodayWebSsoLoading}
                              class="w-full"
                            >
                              Open Somtoday-login
                            </Button>
                          {/if}
                        </div>
                        <div class="space-y-2">
                          <label
                            for="somtoday-sso-callback"
                            class="block text-xs text-gray-400"
                          >
                            Plak hier de link uit het Somtoday-tabblad
                          </label>
                          <textarea
                            id="somtoday-sso-callback"
                            rows="3"
                            bind:value={somtodayWebSsoPaste}
                            onpaste={onSomtodayWebSsoPaste}
                            placeholder="https://leerling.somtoday.nl/oauth/callback#code=...&state=..."
                            class="w-full px-3 py-2 rounded-lg bg-surface-950 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-[11px] font-mono"
                          ></textarea>
                          <div class="flex gap-2">
                            <button
                              type="button"
                              onclick={() =>
                                void pasteSomtodayWebSsoClipboard()}
                              disabled={somtodayWebSsoExchanging}
                              class="px-3 py-2 rounded-lg border border-surface-600 text-xs text-gray-300 hover:bg-surface-800 disabled:opacity-40"
                            >
                              Plakken
                            </button>
                            <Button
                              onclick={() => void completeSomtodayWebSso()}
                              disabled={somtodayWebSsoExchanging ||
                                !somtodayWebSsoPaste.trim()}
                              class="flex-1"
                            >
                              {somtodayWebSsoExchanging
                                ? "Bezig..."
                                : "Inloggen voltooien"}
                            </Button>
                          </div>
                        </div>
                        {#if somtodayWebSsoStatus}
                          <p class="text-xs text-emerald-300">
                            {somtodayWebSsoStatus}
                          </p>
                        {/if}
                        {#if somtodayWebSsoError}
                          <div
                            class="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-400"
                          >
                            {somtodayWebSsoError}
                          </div>
                        {/if}
                      </div>
                    {:else}
                      <div>
                        <label
                          for="somtoday-username"
                          class="block text-xs text-gray-400 mb-1"
                        >
                          Gebruikersnaam
                        </label>
                        <input
                          id="somtoday-username"
                          type="text"
                          bind:value={somtodayWebUsername}
                          placeholder="Gebruikersnaam"
                          autocomplete="username"
                          class="w-full px-3 py-2.5 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                          onkeydown={(e) =>
                            e.key === "Enter" && startSomtodayWebLogin()}
                        />
                      </div>
                      <div>
                        <label
                          for="somtoday-password"
                          class="block text-xs text-gray-400 mb-1"
                        >
                          Wachtwoord
                        </label>
                        <div class="relative">
                          <input
                            id="somtoday-password"
                            type={showPassword ? "text" : "password"}
                            bind:value={somtodayWebPassword}
                            placeholder="Wachtwoord"
                            autocomplete="current-password"
                            class="w-full px-3 py-2.5 pr-12 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                            onkeydown={(e) =>
                              e.key === "Enter" && startSomtodayWebLogin()}
                          />
                          <button
                            type="button"
                            onclick={() => (showPassword = !showPassword)}
                            class="absolute right-2 top-1/2 -translate-y-1/2 px-2 py-1 text-xs text-gray-400 hover:text-gray-200"
                            aria-label={showPassword
                              ? "Wachtwoord verbergen"
                              : "Wachtwoord tonen"}
                          >
                            {showPassword ? "Verberg" : "Toon"}
                          </button>
                        </div>
                      </div>
                    {/if}
                  </div>
                  {#if somtodayWebSsoOpen}
                    <button
                      type="button"
                      onclick={closeSomtodayWebSsoPanel}
                      disabled={somtodayWebSsoExchanging}
                      class="w-full text-xs text-gray-400 hover:text-gray-200 disabled:opacity-40"
                    >
                      Inloggen met wachtwoord
                    </button>
                  {:else}
                    <Button
                      onclick={startSomtodayWebLogin}
                      disabled={somtodayWebLoading}
                      class="w-full"
                    >
                      {somtodayWebLoading ? "Bezig..." : "Inloggen"}
                    </Button>
                    <p
                      class="text-xs text-gray-600 text-center leading-relaxed"
                    >
                      Je wachtwoord gaat één keer via onze server naar Somtoday
                      en wordt niet opgeslagen.
                    </p>
                    <div
                      class="pt-2 border-t border-surface-700/40 text-center"
                    >
                      <button
                        type="button"
                        onclick={openSomtodayWebSsoPanel}
                        class="text-xs text-primary-400 hover:text-primary-300"
                      >
                        Log in via je school (Google/Microsoft)
                      </button>
                    </div>
                  {/if}
                {/if}
                {#if somtodayWebError}
                  <div
                    class="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm"
                  >
                    {somtodayWebError}
                  </div>
                {/if}
              {/if}
            {/snippet}
          </SomtodayProbe>
        </div>
      {:else}
        {#if !isTauri}
          <!-- Web build: school + username + password (no browser redirect to catch). -->
          {#if magisterSsoOpen && !loading}
            <div
              class="rounded-xl border border-surface-600 bg-surface-900/70 p-3 space-y-3"
            >
              <p class="text-sm font-medium text-gray-200">
                Met schoollogin werkt het gewone formulier niet. Doe dit:
              </p>
              <p class="text-xs text-gray-400 leading-relaxed">
                Je logt in via je school, bijvoorbeeld met Microsoft, Google of
                een andere schoollogin. Op een computer ondersteunt de Friday
                desktop-app schoollogin rechtstreeks, zonder hulpprogramma.
              </p>
              {#if magisterSsoNotice}
                <p
                  class="rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2 text-xs text-amber-200"
                >
                  {magisterSsoNotice}
                </p>
              {/if}
              <div class="space-y-2">
                <p class="text-xs font-medium text-gray-300">
                  Makkelijk (standaard)
                </p>
                {#if magisterSsoPlatform === "mobile"}
                  <div
                    class="rounded-lg bg-amber-500/10 border border-amber-500/20 px-3 py-2.5 text-xs text-amber-200 leading-relaxed space-y-1"
                  >
                    <p class="font-medium">Dit werkt alleen op een computer.</p>
                    <p>
                      Op een telefoon is inloggen via je school in de browser
                      niet beschikbaar. Gebruik de Friday-app of log in op een
                      computer.
                    </p>
                  </div>
                {:else}
                  <Button
                    variant="tonal"
                    onclick={downloadMagisterSsoHelper}
                    disabled={magisterSsoPreparing}
                    class="w-full"
                  >
                    {magisterSsoPreparing
                      ? "Bezig..."
                      : "Download hulpprogramma"}
                  </Button>
                  <p class="text-[11px] text-gray-500">
                    Windows: friday-sso-login.cmd · Linux: friday-sso-login.sh ·
                    macOS: friday-sso-login.command
                  </p>
                  {#if magisterSsoPlatform === "linux"}
                    <p class="text-[11px] text-amber-300/80 leading-relaxed">
                      Op Linux kan m6loapp: op oudere xdg-utils (niet-GNOME/KDE)
                      niet automatisch openen. Gebruik dan de methode onder
                      <strong>Gevorderd</strong>.
                    </p>
                  {/if}
                  {#if magisterSsoPlatform === "mac"}
                    <p class="text-[11px] text-amber-300/80 leading-relaxed">
                      macOS kan vragen of je het hulpprogramma wilt toestaan.
                      Kies dan <strong>Openen</strong> of
                      <strong>Toestaan</strong>. Lukt openen niet? Open Terminal
                      en voer uit:
                      <code class="bg-surface-950 px-1 rounded">
                        bash ~/Downloads/friday-sso-login.command
                      </code>
                    </p>
                  {/if}
                  <ol
                    class="text-xs text-gray-300 space-y-1.5 list-decimal pl-4 leading-relaxed"
                  >
                    <li>Download het hulpprogramma.</li>
                    <li>
                      Voer het uit en log in. Het programma toont de code en
                      kopieert die.
                    </li>
                    <li>Plak de code hieronder in Friday.</li>
                  </ol>
                {/if}
              </div>
              <details
                class="rounded-lg border border-surface-700/60 bg-surface-950/40 p-3"
              >
                <summary
                  class="cursor-pointer text-xs font-medium text-gray-300"
                >
                  Gevorderd
                </summary>
                <div class="space-y-2 pt-3">
                  <Button
                    variant="tonal"
                    onclick={copyMagisterSsoLink}
                    disabled={magisterSsoPreparing}
                    class="w-full"
                  >
                    {magisterSsoPreparing ? "Bezig..." : "Kopieer loginlink"}
                  </Button>
                  {#if magisterSsoLink}
                    <div class="space-y-1">
                      <input
                        type="text"
                        readonly
                        value={magisterSsoLink}
                        aria-label="Magister loginlink"
                        class="w-full px-2 py-1.5 rounded-lg bg-surface-950 border border-surface-600 text-gray-300 text-[11px] font-mono"
                      />
                      {#if magisterSsoLinkCopied}
                        <p class="text-[11px] text-emerald-300">
                          Loginlink gekopieerd.
                        </p>
                      {:else}
                        <p class="text-[11px] text-gray-500">
                          Kopiëren naar het klembord lukte niet; selecteer en
                          kopieer de link hierboven.
                        </p>
                      {/if}
                    </div>
                  {/if}
                  <ol
                    class="text-xs text-gray-400 space-y-1.5 list-decimal pl-4 leading-relaxed"
                  >
                    <li>Open een leeg tabblad en druk op F12.</li>
                    <li>Kies <strong>Console</strong>.</li>
                    <li>Zet <strong>Preserve log</strong> aan.</li>
                    <li>
                      Plak de loginlink in de console, druk op Enter en log in.
                    </li>
                    <li>
                      Kopieer de regel met
                      <code class="bg-surface-950 px-1 rounded">
                        m6loapp://
                      </code>
                      (of de
                      <code class="bg-surface-950 px-1 rounded">
                        location:
                      </code>-header onder <strong>Network</strong>) en plak die
                      hieronder in Friday.
                    </li>
                  </ol>
                </div>
              </details>
              <div class="space-y-2">
                <label
                  for="magister-sso-paste"
                  class="block text-xs text-gray-400"
                >
                  Plak hier de code of link
                </label>
                <textarea
                  id="magister-sso-paste"
                  rows="3"
                  bind:value={magisterSsoPaste}
                  onpaste={onMagisterSsoPaste}
                  onkeydown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void completeMagisterSso();
                    }
                  }}
                  placeholder="m6loapp://... of de code van het hulpprogramma"
                  class="w-full px-3 py-2 rounded-lg bg-surface-950 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-[11px] font-mono"
                ></textarea>
                <p class="text-[11px] text-amber-300/80">
                  Deel deze code met niemand. De code verloopt snel; plak hem
                  meteen.
                </p>
                <Button
                  onclick={() => void completeMagisterSso()}
                  disabled={magisterSsoExchanging ||
                    magisterSsoPreparing ||
                    !magisterSsoPaste.trim()}
                  class="w-full"
                >
                  {magisterSsoExchanging ? "Bezig..." : "Inloggen voltooien"}
                </Button>
              </div>
              {#if magisterSsoStatus}
                <p class="text-xs text-emerald-300">{magisterSsoStatus}</p>
              {/if}
              {#if magisterSsoError}
                <div
                  class="p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-400"
                >
                  {magisterSsoError}
                </div>
              {/if}
            </div>
            <button
              type="button"
              onclick={closeMagisterSsoPanel}
              disabled={magisterSsoExchanging}
              class="mt-3 w-full text-xs text-gray-400 hover:text-gray-200 disabled:opacity-40"
            >
              Inloggen met wachtwoord
            </button>
          {:else if !loading}
            <div class="space-y-3">
              <div>
                <label
                  for="friday-school-search"
                  class="block text-xs text-gray-400 mb-1"
                >
                  School
                </label>
                {#if magisterSchoolId}
                  <div
                    class="flex items-center justify-between gap-2 rounded-lg bg-surface-900 border border-surface-600 px-3 py-2.5"
                  >
                    <p class="text-sm text-gray-200 truncate">
                      {magisterSchoolName}
                    </p>
                    <button
                      type="button"
                      onclick={clearMagisterSchool}
                      class="text-xs text-gray-400 hover:text-gray-200 shrink-0"
                    >
                      Andere school
                    </button>
                  </div>
                {:else if magisterManualMode}
                  <input
                    id="friday-school"
                    type="text"
                    bind:value={magisterManualSchool}
                    placeholder="Schoolnaam zoals in Magister"
                    autocomplete="organization"
                    class="w-full px-3 py-2.5 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                    onkeydown={(e) => e.key === "Enter" && startWebLogin()}
                  />
                  <button
                    type="button"
                    onclick={backToMagisterPicker}
                    class="mt-1 text-[11px] text-gray-400 hover:text-gray-200"
                  >
                    Terug naar zoeken
                  </button>
                {:else}
                  <input
                    id="friday-school-search"
                    type="search"
                    bind:value={magisterSchoolQuery}
                    placeholder="Zoek op schoolnaam"
                    autocomplete="off"
                    class="w-full px-3 py-2.5 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                  />
                  {#if !magisterSchoolQuery.trim()}
                    <p class="text-[11px] text-gray-500 mt-1">
                      Typ minstens {MAGISTER_SCHOOL_QUERY_MIN} letters van je schoolnaam.
                    </p>
                  {:else if !magisterSchoolQueryReady(magisterSchoolQuery)}
                    <p class="text-[11px] text-gray-500 mt-1">
                      Nog {MAGISTER_SCHOOL_QUERY_MIN -
                        magisterSchoolQuery.trim().length} letter(s) typen.
                    </p>
                  {:else if magisterSchoolsLoading}
                    <p class="text-xs text-gray-400 py-2">Scholen zoeken...</p>
                  {:else if magisterSchoolsError}
                    <div class="space-y-2 mt-1">
                      <p class="text-xs text-red-400">
                        {magisterSchoolsError}
                      </p>
                      <Button
                        variant="tonal"
                        onclick={retryMagisterSchools}
                        class="w-full py-2 text-xs"
                      >
                        Opnieuw proberen
                      </Button>
                    </div>
                  {:else if magisterSchools.length > 0}
                    <div
                      class="mt-1 max-h-48 overflow-y-auto rounded-lg border border-surface-600 bg-surface-900 divide-y divide-surface-700/60"
                    >
                      {#each magisterSchools as school (`${school.id}:${school.name}`)}
                        <button
                          type="button"
                          onclick={() => selectMagisterSchool(school)}
                          class="w-full text-left px-3 py-2 hover:bg-surface-800 focus:bg-surface-800 focus:outline-none"
                        >
                          <span class="block text-sm text-gray-200">
                            {school.name}
                          </span>
                        </button>
                      {/each}
                    </div>
                  {:else if magisterSchoolsSearched}
                    <p class="text-xs text-gray-500 py-1 mt-1">
                      Geen scholen gevonden.
                    </p>
                  {/if}
                  {#if !magisterSchoolsLoading}
                    <button
                      type="button"
                      onclick={useManualMagisterSchool}
                      class="mt-1 text-[11px] text-gray-400 hover:text-gray-200"
                    >
                      Staat je school er niet bij? Typ de naam handmatig
                    </button>
                  {/if}
                {/if}
              </div>
              <div>
                <label
                  for="friday-username"
                  class="block text-xs text-gray-400 mb-1"
                >
                  Gebruikersnaam
                </label>
                <input
                  id="friday-username"
                  type="text"
                  bind:value={username}
                  placeholder="Gebruikersnaam"
                  autocomplete="username"
                  class="w-full px-3 py-2.5 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                  onkeydown={(e) => e.key === "Enter" && startWebLogin()}
                />
              </div>
              <div>
                <label
                  for="friday-password"
                  class="block text-xs text-gray-400 mb-1"
                >
                  Wachtwoord
                </label>
                <div class="relative">
                  <input
                    id="friday-password"
                    type={showPassword ? "text" : "password"}
                    bind:value={password}
                    placeholder="Wachtwoord"
                    autocomplete="current-password"
                    class="w-full px-3 py-2.5 pr-12 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-sm"
                    onkeydown={(e) => e.key === "Enter" && startWebLogin()}
                  />
                  <button
                    type="button"
                    onclick={() => (showPassword = !showPassword)}
                    class="absolute right-2 top-1/2 -translate-y-1/2 px-2 py-1 text-xs text-gray-400 hover:text-gray-200"
                    aria-label={showPassword
                      ? "Wachtwoord verbergen"
                      : "Wachtwoord tonen"}
                  >
                    {showPassword ? "Verberg" : "Toon"}
                  </button>
                </div>
              </div>
            </div>
            <Button onclick={startWebLogin} class="w-full">Inloggen</Button>
            <p class="text-xs text-gray-600 text-center leading-relaxed">
              {#if isTauri}
                Je logt in via de beveiligde Magister-loginpagina. Je wachtwoord
                komt niet bij Friday terecht.
              {:else}
                Je wachtwoord gaat één keer via onze server naar Magister en
                wordt niet opgeslagen.
              {/if}
            </p>
            <div class="pt-2 border-t border-surface-700/40 space-y-1.5">
              <Button
                variant="tonal"
                onclick={() => openMagisterSsoPanel()}
                class="w-full py-3 text-sm font-medium"
              >
                Log in via je school
              </Button>
              <p class="text-xs text-gray-500 text-center leading-relaxed">
                Werkt met Microsoft, Google of een andere schoollogin van je
                school.
              </p>
            </div>
            <div
              class="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-gray-500"
            >
              <a
                href="https://fridayapp.nl/welkom/"
                class="hover:text-gray-300"
              >
                Wat is Friday?
              </a>
              <a
                href="https://github.com/JPDeerenberg/friday"
                class="hover:text-gray-300"
                rel="noopener noreferrer"
              >
                GitHub
              </a>
              <a
                href="https://github.com/JPDeerenberg/friday/blob/main/docs/PRIVACY.md"
                class="hover:text-gray-300"
                rel="noopener noreferrer"
              >
                Privacy &amp; veiligheid
              </a>
            </div>
          {:else}
            <div class="text-center space-y-4 py-4">
              <div
                class="w-12 h-12 border-4 border-primary-500 border-t-transparent rounded-full animate-spin mx-auto"
              ></div>
              <p class="text-sm text-gray-300 font-medium">
                Bezig met inloggen...
              </p>
              {#if loginElapsed > 8000}
                <p class="text-xs text-gray-500 leading-relaxed">
                  De server wordt wakker gemaakt (gratis hosting slaapt bij
                  inactiviteit).
                  {#if loginElapsed > 30000}
                    <br />Dit duurt langer dan normaal — nog even geduld…
                  {:else}
                    <br />Dit kan een halve minuut duren.
                  {/if}
                </p>
              {/if}
            </div>
          {/if}
        {:else if !loading}
          <Button onclick={startLogin} class="w-full">
            Inloggen bij Friday
          </Button>
        {:else}
          <div class="text-center space-y-4 py-4">
            <div
              class="w-12 h-12 border-4 border-primary-500 border-t-transparent rounded-full animate-spin mx-auto"
            ></div>
            <p class="text-sm text-gray-300 font-medium">
              Bezig met inloggen...
            </p>
            <p class="text-xs text-gray-500">
              Rond het inloggen af in de browser. De app hoort daarna vanzelf te
              heropenen.
            </p>
          </div>

          <div class="mt-6 pt-4 border-t border-surface-700/50">
            <p class="text-xs text-gray-400 mb-3 text-center">
              Opent de app niet vanzelf? Kopieer de link uit je browser (begint
              met <code class="bg-surface-900 px-1 rounded">m6loapp://</code>)
              en plak hem hier:
            </p>
            <div class="flex gap-2">
              <input
                type="text"
                bind:value={manualUrl}
                placeholder="m6loapp://oauth2redirect/..."
                class="flex-1 px-3 py-2 rounded-lg bg-surface-900 border border-surface-600 text-gray-200 placeholder-gray-600 focus:outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500/50 text-xs"
                onkeydown={(e) => e.key === "Enter" && submitManualUrl()}
              />
              <Button
                onclick={submitManualUrl}
                disabled={!manualUrl.trim()}
                class="px-4"
              >
                Ga
              </Button>
            </div>
          </div>
        {/if}
      {/if}

      {#if error}
        <div
          class="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm"
        >
          {error}
        </div>
      {/if}
    </div>

    <Button variant="tonal" onclick={enterDemo} class="w-full mt-3">
      Bekijk demo
    </Button>
    <p class="text-center text-xs text-gray-600 mt-2">
      Probeer Friday met fictieve data, zonder Magister-account.
    </p>

    <p class="text-center text-xs text-gray-600 mt-6">
      Je gegevens worden lokaal opgeslagen op dit apparaat.
    </p>

    {#if !isTauri}
      <InstallPrompt />
    {/if}
  </div>
</div>
