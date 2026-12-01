<script lang="ts">
  import "../app.css";
  import { onMount } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { listen } from "@tauri-apps/api/event";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { attachConsole } from "@tauri-apps/plugin-log";
  import {
    isLoggedIn,
    personId,
    accountInfo,
    profilePicture,
    currentPage,
    userSettings,
    loginError,
    resumedAt,
    restoreStatus,
    getStartPage,
    resolveBackgroundMode,
    type MotionStyle,
  } from "#lib/stores.ts";
  import {
    restoreSession,
    getAccount,
    getPersonId,
    getProfilePicture,
    handleAuthCallback,
    logout,
    type RestoreSessionStatus,
  } from "#lib/api.ts";
  import { getCurrent as getCurrentDeepLink } from "@tauri-apps/plugin-deep-link";
  import { getAiConfig } from "#lib/ai.ts";
  import { navIcon } from "#lib/icons.ts";
  import { get } from "svelte/store";
  import { fade } from "svelte/transition";
  import {
    prefersReducedMotion,
    setMotionMode,
    springIn,
  } from "#lib/motion.ts";
  import { setUiHapticsEnabled } from "#lib/card-feedback.ts";
  import AIAssistant from "#lib/components/AIAssistant.svelte";
  import BottomNav from "#lib/components/BottomNav.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import LoadingIndicator from "#lib/components/LoadingIndicator.svelte";
  import { ensureAutoUpdateCheck } from "#lib/updates.ts";
  import { photoDataUrl } from "#lib/web-session.ts";
  import Logo from "#lib/components/Logo.svelte";
  import type { Account } from "#lib/types.ts";
  import {
    clearOffline,
    loadIdentity,
    loadLastSyncAt,
    offlineStatus,
    saveIdentity,
    setOfflineEnabled,
  } from "#lib/offline.ts";
  import { runOfflineSync } from "#lib/offline-sync.ts";
  import CalendarChangesDialog from "#lib/components/CalendarChangesDialog.svelte";
  import QuestToast from "#lib/components/QuestToast.svelte";
  import { offerFriendLink, pendingFriendLink } from "#lib/friends-store.ts";
  import { scheduleAutoSync, stopAutoSync } from "#lib/sync-service.ts";
  import {
    calendarChangesPopup,
    consumeNotificationTap,
  } from "#lib/calendar-changes.ts";
  import {
    clearGradeMemory,
    setHiddenGradeRestore,
  } from "#lib/hidden-grades.ts";

  let { children } = $props();

  // Offline-opslag moet al aan/uit staan vóór de eerste api-aanroep.
  setOfflineEnabled(get(userSettings).offlineStorage !== false);
  let offlineWasOn = get(userSettings).offlineStorage !== false;
  $effect(() => {
    const on = $userSettings.offlineStorage !== false;
    setOfflineEnabled(on);
    if (offlineWasOn && !on) void clearOffline(); // uitzetten wist de kopie
    if (!offlineWasOn && on && $personId)
      void runOfflineSync($personId, { force: true });
    offlineWasOn = on;
  });

  // Cross-device sync: na login, bij terugkeer naar de app en periodiek.
  $effect(() => {
    const pid = $personId;
    void $resumedAt;
    if (pid != null) scheduleAutoSync(pid);
    else if (!$isLoggedIn) stopAutoSync();
  });

  // Verborgen cijfers terughalen: aan/uit voor de hele app.
  setHiddenGradeRestore(get(userSettings).restoreHiddenGrades !== false);
  let hiddenGradesWasOn = get(userSettings).restoreHiddenGrades !== false;
  $effect(() => {
    const on = $userSettings.restoreHiddenGrades !== false;
    setHiddenGradeRestore(on);
    if (hiddenGradesWasOn && !on) void clearGradeMemory();
    hiddenGradesWasOn = on;
  });

  /** Bewaar wie er is ingelogd, zodat de app ook zonder internet kan starten. */
  async function rememberIdentity() {
    const pid = get(personId);
    if (!pid) return;
    await saveIdentity({
      personId: pid,
      account: get(accountInfo),
      picture: get(profilePicture),
    });
  }

  /**
   * Koude start zonder verbinding: met een bewaarde kopie gaan we gewoon de
   * app in, in plaats van op het "Geen verbinding"-scherm te blijven staan.
   */
  async function adoptOfflineIdentity(): Promise<boolean> {
    if (get(isLoggedIn) && get(personId)) return true;
    const id = await loadIdentity();
    if (!id) return false;
    if (!get(personId)) personId.set(id.personId);
    if (!get(accountInfo) && id.account) accountInfo.set(id.account as Account);
    if (!get(profilePicture)) profilePicture.set(id.picture);
    isLoggedIn.set(true);
    return true;
  }

  /**
   * Geopend via een agenda-notificatie? Toon dan wat er is veranderd. De
   * Android-app geeft dit maar één keer door, dus dit mag vaak aangeroepen
   * worden (bij start en bij terugkomen in de app).
   */
  function checkNotificationTap() {
    const tap = consumeNotificationTap();
    if (tap?.page === "calendar") calendarChangesPopup.set(tap.changes);
  }

  /** Na (her)verbinden: bewaar alles opnieuw, met een kleine pauze zodat de
   * pagina zelf eerst kan laden. */
  function scheduleOfflineSync(delayMs = 4000) {
    setTimeout(() => {
      const pid = get(personId);
      if (pid && get(isLoggedIn)) void runOfflineSync(pid);
    }, delayMs);
  }
  let loading = $state(true);
  let sidebarCollapsed = $state(false);
  let mobileSidebarOpen = $state(false);
  let aiConfigured = $state(false);
  let restoreState = $state<RestoreSessionStatus | null>(null);

  // Web build (no Tauri runtime): session lives in IndexedDB and auth is the
  // password form. Every Tauri-only call below (deep links, listeners,
  // invoke-based restore) is branched on this — desktop behavior unchanged.
  const isTauri = typeof window !== "undefined" && !!(window as any).__TAURI__;

  async function checkAiConfig() {
    try {
      const config = await getAiConfig();
      aiConfigured = config.enabled && config.has_api_key;
    } catch {
      aiConfigured = false;
    }
  }

  async function handleLogin(account: Account) {
    accountInfo.set(account);
    const pid = await getPersonId();
    personId.set(pid);
    isLoggedIn.set(true);
    // A friend link opened before login must still land on the Friends page.
    if (get(pendingFriendLink)) currentPage.set("friends");
    try {
      const pic = await getProfilePicture(pid);
      profilePicture.set(pic);
    } catch (_) {}
    await checkAiConfig();
    await rememberIdentity();
    scheduleOfflineSync(2000);
  }

  async function attemptRestore(
    isResume = false,
  ): Promise<RestoreSessionStatus> {
    if (!isTauri) return attemptWebRestore();
    try {
      const status = await restoreSession();
      restoreState = status;
      restoreStatus.set(status as any);
      if (status === "restored") {
        // Mark logged in immediately so cached data can render even if
        // subsequent account/person fetches hit a transient network blip.
        // Only restoreSession itself determines 'unavailable' vs 'logged_out'.
        isLoggedIn.set(true);
        // Fetch account info best-effort – failures must NOT flip back to
        // 'unavailable' and hide the UI. Pages will show stale cache via
        // cacheGet fallback when fetchers throw.
        try {
          const account = await getAccount();
          accountInfo.set(account);
        } catch (e) {
          console.warn(
            "getAccount after restore failed (keeping stale cache)",
            e,
          );
        }
        try {
          const pid = await getPersonId();
          personId.set(pid);
          try {
            const pic = await getProfilePicture(pid);
            profilePicture.set(pic);
          } catch (_) {}
        } catch (e) {
          console.warn(
            "getPersonId after restore failed (keeping stale cache)",
            e,
          );
          // personId may still be null on very first cold boot offline; pages guard on it.
          await adoptOfflineIdentity();
        }
        await rememberIdentity();
        scheduleOfflineSync();
      } else if (status === "logged_out") {
        isLoggedIn.set(false);
        personId.set(null);
        accountInfo.set(null);
        profilePicture.set(null);
      } else if (status === "unavailable") {
        console.warn(
          "Session restore unavailable (offline) — will retry on next resume",
        );
        // Do not clear isLoggedIn/personId – if we were previously logged in,
        // keep showing stale cached data. With offline storage on we use the
        // saved copy on a cold boot too; otherwise the offline overlay
        // (restoreState==='unavailable' && !$isLoggedIn) shows a retry button.
        await adoptOfflineIdentity();
      }
      return status;
    } catch (e) {
      console.warn("restoreSession threw, treating as unavailable", e);
      restoreState = "unavailable";
      restoreStatus.set("unavailable");
      return "unavailable";
    }
  }

  // Web twin of attemptRestore: IndexedDB session, refresh when expired.
  // Same tri-state contract (restored/logged_out/unavailable) so the offline
  // overlay and resume logic below behave identically on both builds.
  async function attemptWebRestore(): Promise<RestoreSessionStatus> {
    try {
      const {
        restoreWebSession,
        loadWebSession,
        webRequest,
        webRequestBytes,
        bytesToBase64,
      } = await import("#lib/web-session.ts");
      const status = await restoreWebSession();
      restoreState = status;
      restoreStatus.set(status as any);
      if (status === "restored") {
        isLoggedIn.set(true);
        try {
          const account = await webRequest("GET", "account?noCache=0");
          accountInfo.set(account as Account);
        } catch (e) {
          console.warn(
            "getAccount after restore failed (keeping stale cache)",
            e,
          );
        }
        try {
          const tokens = await loadWebSession();
          if (tokens?.personId != null) {
            personId.set(tokens.personId);
            try {
              const pic = await webRequestBytes(
                `leerlingen/${tokens.personId}/foto`,
              );
              profilePicture.set(pic ? bytesToBase64(pic) : null);
            } catch (_) {}
          }
        } catch (e) {
          console.warn(
            "personId after restore failed (keeping stale cache)",
            e,
          );
        }
        await rememberIdentity();
        scheduleOfflineSync();
      } else if (status === "logged_out") {
        isLoggedIn.set(false);
        personId.set(null);
        accountInfo.set(null);
        profilePicture.set(null);
      } else {
        console.warn(
          "Session restore unavailable (offline) — will retry on next resume",
        );
        await adoptOfflineIdentity();
      }
      return status;
    } catch (e) {
      console.warn("restoreWebSession threw, treating as unavailable", e);
      restoreState = "unavailable";
      restoreStatus.set("unavailable");
      return "unavailable";
    }
  }

  function retryRestore() {
    loading = true;
    attemptRestore(false).finally(async () => {
      try {
        await checkAiConfig();
      } catch (_) {}
      loading = false;
    });
  }

  // Escape hatch on the offline overlay: if the stored session is
  // unreadable AND retrying never succeeds (e.g. broken keyring rather
  // than no network), wipe local state so the login screen shows instead
  // of trapping the user on this overlay with no way forward.
  async function reloginFromOffline() {
    try {
      await logout();
    } catch (_) {}
    isLoggedIn.set(false);
    personId.set(null);
    accountInfo.set(null);
    profilePicture.set(null);
    restoreState = "logged_out";
    restoreStatus.set("logged_out");
  }

  // --- Light / dark / system background mode ---------------------------------
  let prefersLight = $state(false);
  const effectiveMode = $derived(
    resolveBackgroundMode($userSettings.backgroundMode, prefersLight),
  );

  $effect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    prefersLight = mq.matches;
    const onChange = (e: MediaQueryListEvent) => (prefersLight = e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });

  // Mirror the mode on <html> so everything outside the layout wrapper
  // (body background, scrollbars, native form controls, theme-color) follows.
  $effect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.classList.remove("mode-normal", "mode-amoled", "mode-light");
    root.classList.add(`mode-${effectiveMode}`);
    root.classList.toggle("dark", effectiveMode !== "light");
    root.style.colorScheme = effectiveMode === "light" ? "light" : "dark";
    const themeColor =
      effectiveMode === "light"
        ? "#f6f4fb"
        : effectiveMode === "amoled"
          ? "#000000"
          : "#131022";
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", themeColor);
  });

  // --- Material 3 Expressive motion mode -------------------------------------
  // OS "reduce motion" always wins; otherwise the user setting decides.
  let reduceMotion = $state(prefersReducedMotion());
  const effectiveMotion: MotionStyle = $derived(
    reduceMotion ? "uit" : $userSettings.motionStyle,
  );

  function applyMotionMode(mode: MotionStyle) {
    setMotionMode(mode);
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.classList.remove("motion-expressief", "motion-rustig", "motion-uit");
    root.classList.add(`motion-${mode}`);
  }

  // Run once before the first page transition is created (effects fire after
  // mount, which is too late for the initial springIn duration tokens).
  applyMotionMode(
    prefersReducedMotion() ? "uit" : get(userSettings).motionStyle,
  );
  setUiHapticsEnabled(get(userSettings).uiHaptics !== false);

  $effect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reduceMotion = mq.matches;
    const onChange = (e: MediaQueryListEvent) => (reduceMotion = e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });

  // Mirror the motion mode on <html> as well, so dialogs/toasts/portals that
  // live outside the layout wrapper follow the tokens and the off switches.
  $effect(() => {
    applyMotionMode(effectiveMotion);
    setUiHapticsEnabled($userSettings.uiHaptics !== false);
  });

  onMount(() => {
    // Friend links (QR scan / WhatsApp): https://fridayapp.nl/#friend=… — hand them to
    // the Friends page, which asks before adding anyone. The web app reads the URL
    // itself; the Android/desktop app gets it through the deep-link plugin.
    const openFriendLink = (url: string | null | undefined) => {
      if (offerFriendLink(url)) {
        currentPage.set("friends");
        if (
          typeof history !== "undefined" &&
          location.hash.includes("friend=")
        ) {
          history.replaceState(null, "", location.pathname + location.search);
        }
      }
    };
    openFriendLink(location.href);
    const onHashChange = () => openFriendLink(location.href);
    window.addEventListener("hashchange", onHashChange);
    if (isTauri) {
      import("@tauri-apps/plugin-deep-link")
        .then(async (dl) => {
          (await dl.getCurrent())?.forEach(openFriendLink);
          await dl.onOpenUrl((urls) => urls.forEach(openFriendLink));
        })
        .catch((e) => console.warn("Deep links niet beschikbaar:", e));

      // Friend links that arrived during a cold start are queued in Rust
      // (Tauri does not replay events to listeners that register late).
      // Register the listener first, then drain the queue: both take from the
      // same slot, so a URL is handled exactly once.
      void (async () => {
        try {
          await listen("friend-link", async () => {
            const url = await invoke<string | null>("take_friend_link");
            if (url) openFriendLink(url);
          });
          const url = await invoke<string | null>("take_friend_link");
          if (url) openFriendLink(url);
        } catch (e) {
          console.warn("Friend-link listener niet beschikbaar:", e);
        }
      })();
    }

    if (!isTauri) {
      // Warm-up (web only): Render's free tier sleeps after ~15 min idle and
      // answers 503 while waking (~30-60 s). Pinging /ping fire-and-forget
      // while the user reads/types the login form wins back that head start.
      // VITE_API_URL ends in '/api'; /ping lives at the service root.
      try {
        const api =
          (
            import.meta as unknown as {
              env?: Record<string, string | undefined>;
            }
          ).env?.["VITE_API_URL"] ?? "/api";
        const pingUrl = api.replace(/\/$/, "").replace(/\/api$/, "") + "/ping";
        fetch(pingUrl, {
          method: "GET",
          cache: "no-store",
          keepalive: true,
        }).catch(() => {});
      } catch {
        // Warm-up must never break startup.
      }
    }
    if (isTauri) {
      // Forward console.* (info/warn/error) into friday.log via the Rust
      // logger, so frontend diagnostic lines land in the same exported log
      // bundle the user already knows how to grab (V4: cache trigger tags).
      // Web builds skip this — no Tauri runtime to forward to.
      attachConsole().catch(() => {});
    }
    if (typeof window !== "undefined" && (window as any).__TAURI__) {
      // Reveal the native window once the first frame is ready. The window is
      // configured `visible: false` to avoid a blank flash, but a double
      // requestAnimationFrame is NOT reliable for a hidden native window:
      // WebKit suspends rAF while the window is occluded/hidden, so `show()`
      // would never run and the window would stay hidden forever. Reveal via
      // rAF when it fires, with a setTimeout fallback that always fires.
      const revealWindow = () => {
        getCurrentWindow()
          .show()
          .catch((e) => console.error("[Layout] window show failed", e));
      };
      requestAnimationFrame(() => requestAnimationFrame(revealWindow));
      setTimeout(revealWindow, 300);
    }

    let unlistenCallback: any,
      unlistenSuccess: any,
      unlistenError: any,
      unlistenBack: any;

    (async () => {
      // This component is the sole owner of processing these events now —
      // it's mounted for the app's whole lifetime, unlike the login screen,
      // so there's no second listener that can race it and burn the
      // single-use OAuth code on a call that's guaranteed to fail with
      // "No auth flow in progress" (Login.svelte used to also listen and
      // invoke independently; the Rust side's Mutex fully serializes the
      // two, so one of them deterministically lost every time).
      const handledCallbackUrls = new Set<string>();
      async function processAuthCallback(url: string) {
        if (handledCallbackUrls.has(url)) return;
        handledCallbackUrls.add(url);
        loginError.set("");
        try {
          const account = await handleAuthCallback(url);
          await handleLogin(account);
        } catch (e) {
          console.error("Auth callback error:", e);
          loginError.set(String(e));
        }
      }

      // Tauri-only event listeners (deep-link OAuth flow). On web there is
      // no listener runtime — and `listen()` would reject, aborting the
      // startup sequence below — so the whole block is skipped there.
      if (isTauri) {
        unlistenCallback = await listen("auth-callback", async (event) => {
          await processAuthCallback(event.payload as string);
        });

        unlistenSuccess = await listen("auth-success", async (event) => {
          loginError.set("");
          await handleLogin(event.payload as Account);
        });

        unlistenError = await listen("auth-error", (event) => {
          console.error("Auth error:", event.payload);
          loginError.set(String(event.payload));
        });
      }

      // A deep link that arrived before the listener above registered —
      // e.g. a cold start via the OAuth redirect, because Android killed
      // the app while the user was in the browser — is otherwise lost
      // silently: Tauri doesn't replay events to listeners that register
      // late. getCurrent() asks the deep-link plugin directly for the
      // URL(s) the app was actually opened/re-triggered with, which covers
      // that case too instead of only "app was already running". A slower
      // dev-mode bundle load widens the window for this, which is why it
      // reproduced reliably under `tauri android dev`.
      // DIAGNOSTIC TEST — temporarily disabled. Checking whether calling
      // getCurrent() here interferes with the live onOpenUrl/auth-callback
      // event firing for the real redirect later (suspected Tauri deep-link
      // plugin state interaction — see tauri-apps/plugins-workspace#2397,
      // where onOpenUrl stops firing on non-first invocations in the same
      // app lifecycle on Android). To revert: delete this comment block and
      // the /* */ wrapper below so the code inside runs again.
      /*
      try {
        const current = await getCurrentDeepLink();
        if (current) {
          for (const url of current) {
            if (url.startsWith('m6loapp://')) {
              await processAuthCallback(url);
            }
          }
        }
      } catch (e) {
        console.error('getCurrent() deep link check failed:', e);
      }
      */

      try {
        await attemptRestore(false);
      } finally {
        try {
          await checkAiConfig();
        } catch (_) {}
        loading = false;
        // Silent GitHub update check (24h cache) — fire-and-forget, never blocks startup.
        ensureAutoUpdateCheck().catch(() => {});
      }

      // Resume signal: hidden→visible triggers a non-destructive session
      // revalidation and a force-refresh of the currently-mounted page via
      // the `resumedAt` store (pages watch it alongside their manual refresh
      // trigger). Mirrors the pattern already proven in Settings.svelte:140.
      const handleVisibilityChange = async () => {
        if (document.visibilityState !== "visible") return;
        const currentRestore = get(restoreStatus) ?? restoreState;
        const logged = get(isLoggedIn);
        if (currentRestore === "unavailable" || logged) {
          await attemptRestore(true);
        }
        // Publish resume so pages refresh (stale-while-revalidate) – single
        // signal after revalidation to avoid double-load on every resume.
        resumedAt.set(Date.now());
        scheduleOfflineSync();
        checkNotificationTap();
      };
      document.addEventListener("visibilitychange", handleVisibilityChange);
      checkNotificationTap();
      // Internet terug: sessie opnieuw controleren, pagina's verversen en
      // de opslag bijwerken.
      const handleOnline = async () => {
        await attemptRestore(true);
        resumedAt.set(Date.now());
        scheduleOfflineSync(2000);
      };
      window.addEventListener("online", handleOnline);
      (window as any).__friday_online_handler = handleOnline;
      void loadLastSyncAt();
      // Store for cleanup
      (window as any).__friday_visibility_handler = handleVisibilityChange;

      unlistenBack = isTauri
        ? await listen("tauri://back-button", () => {
            if (mobileSidebarOpen) {
              mobileSidebarOpen = false;
              return;
            }
            const cp = get(currentPage);
            const sp = getStartPage();
            if (cp !== sp) {
              currentPage.set(sp);
            }
          })
        : undefined;
    })();

    const handlePopstate = () => {
      const cp = get(currentPage);
      const sp = getStartPage();
      if (cp !== sp) {
        currentPage.set(sp);
      }
    };
    window.addEventListener("popstate", handlePopstate);

    // Disable pinch / double-tap / Ctrl+wheel zoom – app is native, not a webpage.
    const preventZoomWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };
    const preventZoomKey = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        ["+", "-", "=", "0", "_"].includes(e.key)
      ) {
        e.preventDefault();
      }
      // Ctrl + +/- via Numpad
      if (
        (e.ctrlKey || e.metaKey) &&
        ["NumpadAdd", "NumpadSubtract", "Numpad0"].includes(e.code)
      ) {
        e.preventDefault();
      }
    };
    const preventGesture = (e: Event) => e.preventDefault();
    window.addEventListener("wheel", preventZoomWheel, { passive: false });
    window.addEventListener("keydown", preventZoomKey);
    // iOS Safari legacy gesture events
    (window as any).addEventListener?.("gesturestart", preventGesture);
    (window as any).addEventListener?.("gesturechange", preventGesture);
    (window as any).addEventListener?.("gestureend", preventGesture);

    return () => {
      if (unlistenCallback) unlistenCallback();
      if (unlistenSuccess) unlistenSuccess();
      if (unlistenError) unlistenError();
      if (unlistenBack) unlistenBack();
      const hv = (window as any).__friday_visibility_handler;
      if (hv) document.removeEventListener("visibilitychange", hv);
      const oh = (window as any).__friday_online_handler;
      if (oh) window.removeEventListener("online", oh);
      window.removeEventListener("popstate", handlePopstate);
      window.removeEventListener("wheel", preventZoomWheel);
      window.removeEventListener("keydown", preventZoomKey);
      (window as any).removeEventListener?.("gesturestart", preventGesture);
      (window as any).removeEventListener?.("gesturechange", preventGesture);
      (window as any).removeEventListener?.("gestureend", preventGesture);
    };
  });

  $effect(() => {
    const cp = $currentPage;
    if (cp !== "dashboard") {
      window.history.pushState({ page: cp }, "");
    }
  });

  // Bottom nav items (most used pages)
  const bottomNavItems = [
    {
      id: "dashboard",
      label: "Home",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`,
    },
    {
      id: "calendar",
      label: "Agenda",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/></svg>`,
    },
    {
      id: "grades",
      label: "Cijfers",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7.105 13.123l2.895-2.123 2.895 2.123 5.105-4.123"/><path d="M3 21h18"/><path d="M3 3v18h18"/></svg>`,
    },
    {
      id: "messages",
      label: "Berichten",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><rect width="20" height="14" x="2" y="5" rx="2"/></svg>`,
    },
    {
      id: "more",
      label: "Meer",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>`,
    },
  ];

  const navGroups = [
    {
      label: "Overzicht",
      items: [
        {
          id: "dashboard",
          label: "Dashboard",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`,
        },
        {
          id: "calendar",
          label: "Agenda",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/></svg>`,
        },
        {
          id: "grades",
          label: "Cijfers",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7.105 13.123l2.895-2.123 2.895 2.123 5.105-4.123"/><path d="M3 21h18"/><path d="M3 3v18h18"/></svg>`,
        },
      ],
    },
    {
      label: "Leren",
      items: [
        {
          id: "assignments",
          label: "Opdrachten",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/></svg>`,
        },
        {
          id: "leermiddelen",
          label: "Leermiddelen",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/></svg>`,
        },
        {
          id: "studiewijzers",
          label: "Studiewijzers",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M8 7h6"/><path d="M8 11h8"/></svg>`,
        },
      ],
    },
    {
      label: "Planning",
      items: [
        {
          id: "ai-schedule",
          label: "Friday's Plan",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/><path d="M12 14l2 2 2-2"/><path d="M12 10v4"/></svg>`,
        },
      ],
    },
    {
      label: "School",
      items: [
        {
          id: "afwezigheid",
          label: "Afwezigheid",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" x2="12" y1="9" y2="13"/><line x1="12" x2="12.01" y1="17" y2="17"/></svg>`,
        },
        {
          id: "activiteiten",
          label: "Activiteiten",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2v20"/><path d="M2 12h20"/><path d="M12 12l5 5"/></svg>`,
        },
        {
          id: "bronnen",
          label: "Bronnen",
          icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
        },
      ],
    },
    {
      label: "Communicatie",
      items: [
        {
          id: "friends",
          label: "Vrienden",
          icon: `<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
        },
        {
          id: "messages",
          label: "Berichten",
          icon: `<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><rect width="20" height="14" x="2" y="5" rx="2"/></svg>`,
        },
      ],
    },
  ];

  async function handleLogout() {
    try {
      if (isTauri) {
        await logout();
      } else {
        const { webBackend, loadWebSession, clearWebSession } =
          await import("#lib/web-session.ts");
        const tokens = await loadWebSession();
        if (tokens) {
          try {
            await webBackend().logout(tokens);
          } catch (_) {}
        }
        await clearWebSession();
      }
    } catch (e) {
      console.error("Logout error:", e);
    }
    isLoggedIn.set(false);
    personId.set(null);
    accountInfo.set(null);
    profilePicture.set(null);
    currentPage.set(getStartPage());
    aiConfigured = false;
    mobileSidebarOpen = false;
  }

  function navigate(page: string) {
    currentPage.set(page);
    mobileSidebarOpen = false;
  }

  function handleBottomNav(id: string) {
    if (id === "more") {
      mobileSidebarOpen = !mobileSidebarOpen;
    } else {
      navigate(id);
    }
  }

  // Whether a bottom nav item is "active"
  function isBottomActive(id: string): boolean {
    if (id === "more")
      return (
        mobileSidebarOpen ||
        !bottomNavItems.slice(0, 4).some((i) => i.id === $currentPage)
      );
    return $currentPage === id;
  }
</script>

{#if loading}
  <div class="flex h-screen items-center justify-center bg-surface-950">
    <div class="flex flex-col items-center gap-4">
      <LoadingIndicator size={48} />
      <p class="text-body-medium text-gray-400">Laden...</p>
    </div>
  </div>
{:else if restoreState === "unavailable" && !$isLoggedIn}
  <div class="flex items-center justify-center h-screen bg-surface-950 p-6">
    <div class="flex flex-col items-center gap-4 max-w-sm text-center">
      <div
        class="w-12 h-12 rounded-full bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400"
      >
        <svg
          class="w-6 h-6"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          ><path d="M12 8v4" /><circle cx="12" cy="16" r="1" /><path
            d="M12 2a10 10 0 0 0-10 10c0 5.52 4.48 10 10 10s10-4.48 10-10S17.52 2 12 2z"
          /></svg
        >
      </div>
      <p class="text-title-medium text-white">Geen verbinding</p>
      <p class="text-body-small text-gray-400 leading-relaxed">
        Kon niet verbinden met Magister. Je opgeslagen sessie blijft behouden —
        controleer je internet en probeer opnieuw.
      </p>
      <button
        onclick={retryRestore}
        class="mt-2 px-6 py-2.5 rounded-m3-sm bg-primary-500 text-on-fill text-label-large hover:bg-primary-600 transition-colors"
      >
        Opnieuw proberen
      </button>
      <button
        onclick={reloginFromOffline}
        class="px-6 py-2 rounded-m3-sm text-label-medium text-gray-400 hover:text-gray-200 transition-colors"
      >
        Opnieuw inloggen
      </button>
      <p class="text-label-small text-gray-600 mt-1">
        Of open de app opnieuw zodra je weer online bent.
      </p>
    </div>
  </div>
{:else}
  <div
    class="flex flex-col md:flex-row h-[100dvh] overflow-hidden bg-surface-950 pt-[env(safe-area-inset-top)] theme-{$userSettings.themeColor} mode-{effectiveMode}"
    style="--custom-primary: {$userSettings.customThemeColor || '#8b5cf6'}"
  >
    {#if $isLoggedIn}
      <!-- ====== MOBILE: "More" drawer (slides in from bottom) ====== -->
      {#if mobileSidebarOpen}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="fixed inset-0 bg-black/60 z-40 md:hidden"
          onclick={() => (mobileSidebarOpen = false)}
          in:fade={{ duration: 150 }}
          out:fade={{ duration: 120 }}
        ></div>
        <div
          class="fixed bottom-[64px] left-0 right-0 z-50 md:hidden bg-surface-900 border border-surface-700/50 rounded-t-m3-xl shadow-2xl overflow-y-auto max-h-[70dvh]"
          in:springIn={{ y: 48 }}
          out:fade={{ duration: 120 }}
        >
          <div
            class="flex items-center justify-between px-5 py-4 border-b border-surface-700/50"
          >
            <div class="flex items-center gap-3 p-6 mb-2">
              <div
                class="w-10 h-10 rounded-m3-sm flex items-center justify-center shrink-0 bg-gradient-to-br from-primary-500 via-primary-600 to-accent-500 text-on-fill p-1.5 shadow-lg shadow-primary-500/20"
              >
                <Logo class="w-full h-full" title="Friday logo" />
              </div>
              <div class="flex flex-col">
                <h1 class="text-title-large text-white" in:fade>Friday</h1>
                <p class="text-label-small text-primary-400" in:fade>Menu</p>
              </div>
            </div>
            <IconButton
              onclick={() => (mobileSidebarOpen = false)}
              class="text-gray-400"
              aria-label="Sluit menu"
            >
              <svg
                class="w-5 h-5"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                ><path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M6 18L18 6M6 6l12 12"
                ></path></svg
              >
            </IconButton>
          </div>
          <nav class="p-4 space-y-5 pb-6">
            {#each navGroups as group}
              <div class="space-y-1">
                <h3 class="px-3 text-label-small text-gray-500 mb-2">
                  {group.label}
                </h3>
                {#each group.items as item}
                  <button
                    onclick={() => navigate(item.id)}
                    class="w-full flex items-center gap-3 px-4 py-3 rounded-m3-full text-label-large transition-all {$currentPage ===
                    item.id
                      ? 'bg-primary-container text-on-primary-container'
                      : 'text-gray-400 hover:bg-surface-800 hover:text-gray-200'}"
                  >
                    <span class="text-xl shrink-0"
                      >{@html navIcon(
                        item.icon,
                        $currentPage === item.id,
                      )}</span
                    >
                    <span class="truncate">{item.label}</span>
                  </button>
                {/each}
              </div>
            {/each}
            <!-- Profile at bottom of drawer -->
            <div class="space-y-1 border-t border-surface-700/50 pt-4">
              <button
                onclick={() => navigate("profile")}
                class="w-full flex items-center gap-3 px-4 py-3 rounded-m3-md text-label-large text-gray-400 hover:bg-surface-800 hover:text-gray-200 transition-all"
              >
                {#if $profilePicture}
                  <img
                    src={photoDataUrl($profilePicture) ?? ""}
                    alt="Profiel"
                    class="w-6 h-6 rounded-full object-cover shrink-0"
                  />
                {:else}
                  <span class="text-primary-400">
                    <svg
                      class="w-5 h-5"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                      ><path
                        d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"
                      /><circle cx="12" cy="7" r="4" /></svg
                    >
                  </span>
                {/if}
                <span>Profiel</span>
              </button>
            </div>
            <!-- Settings inside drawer -->
            <div class="px-6 py-4 border-t border-surface-800/50 mt-auto">
              <button
                onclick={() => navigate("settings")}
                class="w-full flex items-center gap-4 px-4 py-3 rounded-m3-md bg-surface-800/40 text-gray-300 hover:text-white transition-all border border-white/5 shadow-sm active:scale-95"
              >
                <span class="text-primary-400">
                  <svg
                    class="w-5 h-5"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.5"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    ><path
                      d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
                    /><circle cx="12" cy="12" r="3" /></svg
                  >
                </span>
                <span class="text-label-large">Instellingen</span>
              </button>
            </div>

            <button
              onclick={handleLogout}
              class="w-full flex items-center gap-4 px-6 py-5 text-red-400 hover:bg-red-400/5 transition-colors border-t border-surface-800/50"
            >
              <span class="text-xl">
                <svg
                  class="w-5 h-5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  ><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline
                    points="16 17 21 12 16 7"
                  /><line x1="21" x2="9" y1="12" y2="12" /></svg
                >
              </span>
              <span class="text-label-large">Uitloggen</span>
            </button>
          </nav>
        </div>
      {/if}

      <!-- ====== DESKTOP: Sidebar ====== -->
      <aside
        class="hidden md:flex flex-col {sidebarCollapsed
          ? 'w-16'
          : 'w-56'} bg-surface-900 border-r border-surface-700/50 transition-all duration-300 shrink-0"
      >
        <!-- Logo -->
        <div
          class="flex items-center gap-3 px-4 py-5 border-b border-surface-700/50 shrink-0"
        >
          <div
            class="w-8 h-8 rounded-m3-sm flex items-center justify-center shrink-0 bg-gradient-to-br from-primary-500 via-primary-600 to-accent-500 text-on-fill p-1 shadow-lg shadow-primary-500/20"
          >
            <Logo class="w-full h-full" title="Friday logo" />
          </div>
          {#if !sidebarCollapsed}
            <span class="text-title-medium text-white truncate">Friday</span>
          {/if}
        </div>

        <!-- Nav items -->
        <nav class="flex-1 py-3 px-2 space-y-6 overflow-y-auto no-scrollbar">
          {#each navGroups as group}
            <div class="space-y-1">
              {#if !sidebarCollapsed}
                <h3 class="px-3 text-label-small text-gray-500 mb-2">
                  {group.label}
                </h3>
              {/if}
              {#each group.items as item}
                <button
                  onclick={() => navigate(item.id)}
                  title={sidebarCollapsed ? item.label : ""}
                  class="w-full flex items-center gap-3 px-3 py-2 rounded-m3-full text-label-large transition-all motion-effects group {$currentPage ===
                  item.id
                    ? 'bg-primary-container text-on-primary-container'
                    : 'text-gray-400 hover:bg-surface-800 hover:text-gray-200'}"
                >
                  <span
                    class="text-lg shrink-0 group-hover:scale-110 transition-transform"
                  >
                    {@html navIcon(item.icon, $currentPage === item.id)}
                  </span>
                  {#if !sidebarCollapsed}
                    <span class="truncate">{item.label}</span>
                  {/if}
                </button>
              {/each}
            </div>
          {/each}
        </nav>

        <!-- Profile section -->
        <button
          onclick={() => navigate("profile")}
          class="border-t border-surface-700/50 p-3 hover:bg-surface-800 transition-colors w-full text-left"
        >
          <div class="flex items-center gap-3">
            {#if $profilePicture}
              <img
                src={photoDataUrl($profilePicture) ?? ""}
                alt="Profielfoto"
                class="w-8 h-8 rounded-full object-cover shrink-0"
              />
            {:else}
              <div
                class="w-8 h-8 rounded-full bg-primary-600 flex items-center justify-center text-on-fill text-xs font-semibold shrink-0"
              >
                {$accountInfo?.Persoon?.Roepnaam?.[0] ?? "?"}
              </div>
            {/if}
            {#if !sidebarCollapsed}
              <div class="min-w-0">
                <p class="text-title-small text-gray-200 truncate">
                  {$accountInfo?.Persoon?.Roepnaam ?? "Gebruiker"}
                </p>
                <p class="text-label-small text-gray-500 truncate">
                  Profiel bekijken
                </p>
              </div>
            {/if}
          </div>
        </button>

        <!-- Settings button -->
        <button
          onclick={() => navigate("settings")}
          class="w-full flex items-center gap-3 px-5 py-3 text-gray-400 hover:bg-surface-800 hover:text-gray-200 border-t border-surface-700/50 transition-all group"
        >
          <span
            class="text-lg shrink-0 text-primary-400 group-hover:rotate-45 transition-transform duration-500"
          >
            <svg
              class="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              ><path
                d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
              /><circle cx="12" cy="12" r="3" /></svg
            >
          </span>
          {#if !sidebarCollapsed}
            <span class="truncate text-label-medium">Instellingen</span>
          {/if}
        </button>

        <!-- Bottom Nav Items (Icons Only) -->
        <div
          class="p-3 border-t border-surface-800/50 flex items-center justify-around bg-surface-950/50"
        >
          {#each bottomNavItems.slice(0, 4) as item}
            <button
              onclick={() => navigate(item.id)}
              class="p-2.5 rounded-full transition-all {$currentPage === item.id
                ? 'bg-primary-500 text-on-fill shadow-lg'
                : 'text-gray-500 hover:text-gray-300 hover:bg-surface-800'}"
            >
              {@html navIcon(item.icon, $currentPage === item.id)}
            </button>
          {/each}
        </div>

        <!-- Logout button (desktop only) -->
        <button
          onclick={handleLogout}
          title={sidebarCollapsed ? "Uitloggen" : ""}
          class="w-full flex items-center gap-3 px-5 py-3 text-red-400 hover:bg-red-500/10 border-t border-surface-700/50 transition-all group"
        >
          <span class="shrink-0">
            <svg
              class="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              ><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline
                points="16 17 21 12 16 7"
              /><line x1="21" x2="9" y1="12" y2="12" /></svg
            >
          </span>
          {#if !sidebarCollapsed}
            <span class="truncate text-label-medium">Uitloggen</span>
          {/if}
        </button>

        <IconButton
          onclick={() => (sidebarCollapsed = !sidebarCollapsed)}
          class="w-full rounded-none border-t border-surface-800/50 text-label-large bg-surface-950/30"
        >
          {sidebarCollapsed ? "→" : "←"}
        </IconButton>
      </aside>
    {/if}

    <!-- Main content — on mobile add bottom padding so content isn't behind the tab bar -->
    <main
      class="flex-1 overflow-y-auto {$isLoggedIn
        ? 'pb-[calc(64px+env(safe-area-inset-bottom))] md:pb-0'
        : ''}"
    >
      {#if $isLoggedIn && $offlineStatus.stale}
        <div
          role="status"
          class="sticky top-0 z-30 flex items-center gap-2 px-4 py-2 bg-amber-500/15 border-b border-amber-500/20 text-amber-300 text-label-medium backdrop-blur"
        >
          <svg
            class="w-4 h-4 shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            ><path d="M12 8v4" /><circle cx="12" cy="16" r="1" /><circle
              cx="12"
              cy="12"
              r="10"
            /></svg
          >
          <span>
            Offline — je ziet opgeslagen gegevens{$offlineStatus.savedAt
              ? ` van ${new Date($offlineStatus.savedAt).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" })}`
              : ""}.
          </span>
        </div>
      {/if}
      {@render children()}
    </main>

    {#if $isLoggedIn}
      <CalendarChangesDialog />
      <QuestToast />
    {/if}

    <!-- AI Assistant floating button (available on all pages when configured) -->
    {#if $isLoggedIn && aiConfigured}
      <AIAssistant />
    {/if}

    <!-- ====== MOBILE: Fixed bottom tab bar ====== -->
    {#if $isLoggedIn}
      <BottomNav
        items={bottomNavItems}
        isActive={isBottomActive}
        onselect={handleBottomNav}
      />
    {/if}
  </div>
{/if}
