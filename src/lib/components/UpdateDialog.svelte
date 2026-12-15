<script lang="ts">
  import { onMount } from "svelte";
  import { get } from "svelte/store";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import Button from "#lib/components/Button.svelte";
  import Icon from "#lib/components/Icon.svelte";
  import MarkdownRenderer from "#lib/components/MarkdownRenderer.svelte";
  import { preloadMarkdown, renderMarkdownAsync } from "#lib/markdown.ts";
  import { currentPage, isLoggedIn, userSettings } from "#lib/stores.ts";
  import { offlineStatus } from "#lib/offline.ts";
  import { webCircuit } from "#lib/web-circuit.ts";
  import { activeHand } from "#lib/casino-store.ts";
  import { isDemoMode } from "#lib/demo-mode.ts";
  import {
    detectUpdatePlatform,
    loadUpdateDismissal,
    primaryUpdateAction,
    releaseNotesPreview,
    shouldShowUpdate,
    skipUpdateVersion,
    snoozeUpdate,
    UPDATE_DISMISSED_KEY,
    UPDATE_IDLE_MS,
    updateStatus,
    type UpdateDismissal,
  } from "#lib/updates.ts";

  const demo = isDemoMode();
  const platform = detectUpdatePlatform();

  let dismissed = $state<UpdateDismissal | null>(null);
  let browserOffline = $state(
    typeof navigator !== "undefined" ? navigator.onLine === false : false,
  );
  let domPackOpen = $state(false);
  let domGameOpen = $state(false);
  let domOnboarding = $state(false);
  let domWhatsNew = $state(false);
  let onboardingDone = $state(true);
  let waitingWorker = $state(false);
  let idleElapsed = $state(false);
  let notesHtml = $state<string | null>(null);
  let waitingRegistration: ServiceWorkerRegistration | null = null;

  const result = $derived(
    $updateStatus.status === "available" ? $updateStatus.result : null,
  );
  const latest = $derived(result?.latest ?? "");
  const action = $derived(
    result ? primaryUpdateAction(platform, result, { waitingWorker }) : null,
  );
  const notesPreview = $derived(
    result ? releaseNotesPreview(result.notes, 10) : "",
  );
  const offline = $derived(
    browserOffline || $webCircuit.status === "open" || $offlineStatus.stale,
  );
  const visible = $derived(
    Boolean(result && action) &&
      shouldShowUpdate({
        status: $updateStatus,
        dismissed,
        settings: $userSettings,
        context: {
          demo,
          offline,
          onboarding: domOnboarding || !onboardingDone,
          login: !$isLoggedIn,
          gradeReveal: domPackOpen,
          packOpening: domPackOpen,
          gameActive: domGameOpen || $activeHand !== null,
          whatsNewOpen: domWhatsNew,
          idleMs: idleElapsed ? UPDATE_IDLE_MS : 0,
          page: $currentPage,
          platform,
          waitingWorker,
          devPreview: result?.devPreview === true,
        },
      }),
  );

  $effect(() => {
    const md = notesPreview;
    if (!md) {
      notesHtml = null;
      return;
    }
    let cancelled = false;
    renderMarkdownAsync(md)
      .then((html) => {
        if (!cancelled) notesHtml = html;
      })
      .catch(() => {
        if (!cancelled) notesHtml = null;
      });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    if (!visible) return;
    const timer = setTimeout(() => {
      if (typeof document === "undefined") return;
      document.getElementById("update-primary")?.focus();
    }, 0);
    return () => clearTimeout(timer);
  });

  function later() {
    if (!latest) return;
    dismissed = snoozeUpdate(latest);
  }

  function skip() {
    if (!latest) return;
    dismissed = skipUpdateVersion(latest);
  }

  async function reloadForUpdate() {
    let registration = waitingRegistration;
    if (!registration) {
      try {
        registration =
          (await navigator.serviceWorker?.getRegistration()) ?? null;
      } catch {
        registration = null;
      }
    }
    const waiting = registration?.waiting;
    if (waiting) {
      try {
        waiting.postMessage({ type: "SKIP_WAITING" });
      } catch {
        // best effort; reload below still activates when the worker allows it
      }
      await new Promise<void>((resolve) => {
        let finished = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(finish, 800);
        try {
          navigator.serviceWorker?.addEventListener(
            "controllerchange",
            finish,
            { once: true },
          );
        } catch {
          finish();
        }
      });
    }
    window.location.reload();
  }

  async function onPrimary() {
    if (!action || !result) return;
    if (action.kind === "reload-web") {
      await reloadForUpdate();
      return;
    }
    if (!action.url) return;
    try {
      await openUrl(action.url);
    } catch (e) {
      console.warn("[Update] release openen mislukt", e);
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && visible) later();
  }

  function onStorage(e: StorageEvent) {
    if (e.key === UPDATE_DISMISSED_KEY) {
      dismissed = loadUpdateDismissal();
    }
  }

  onMount(() => {
    dismissed = loadUpdateDismissal();
    preloadMarkdown();

    const updateOnline = () => {
      browserOffline = navigator.onLine === false;
    };
    updateOnline();
    window.addEventListener("online", updateOnline);
    window.addEventListener("offline", updateOnline);
    window.addEventListener("storage", onStorage);

    const checkDom = () => {
      const pack = !!document.querySelector(
        '[role="dialog"][aria-label="Kaarten openen"]',
      );
      const game = !!document.querySelector(
        '[role="dialog"][aria-label="Blackjack"]',
      );
      const onboarding = !!document.querySelector("#onboarding-title");
      const whatsNew = !!document.querySelector("#whats-new-title");
      if (pack !== domPackOpen) domPackOpen = pack;
      if (game !== domGameOpen) domGameOpen = game;
      if (onboarding !== domOnboarding) domOnboarding = onboarding;
      if (whatsNew !== domWhatsNew) domWhatsNew = whatsNew;
      let done = true;
      try {
        done = localStorage.getItem("friday_onboarding_done") === "1";
      } catch {
        // storage blocked: Onboarding will not open on its own either
      }
      if (done !== onboardingDone) onboardingDone = done;
    };
    checkDom();

    const checkWorker = async () => {
      try {
        const sw = navigator.serviceWorker;
        if (!sw || typeof sw.getRegistration !== "function") return;
        const registration = await sw.getRegistration();
        waitingRegistration = registration ?? null;
        const waiting = !!registration?.waiting;
        if (waiting !== waitingWorker) waitingWorker = waiting;
      } catch {
        // no service worker support (native builds/dev)
      }
    };
    void checkWorker();
    const workerTimer = setInterval(() => void checkWorker(), 2000);

    const blockedNow = (): boolean => {
      if (demo || !get(isLoggedIn)) return true;
      if (get(currentPage) !== "dashboard") return true;
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return true;
      }
      if (get(webCircuit).status === "open") return true;
      if (get(offlineStatus).stale) return true;
      if (domPackOpen || domGameOpen || domOnboarding || domWhatsNew) {
        return true;
      }
      if (!onboardingDone) return true;
      if (get(activeHand) !== null) return true;
      return false;
    };

    let wasBlocked = true;
    let idleSince: number | null = null;
    const tick = () => {
      checkDom();
      const now = Date.now();
      if (blockedNow()) {
        wasBlocked = true;
        idleSince = null;
        idleElapsed = false;
        return;
      }
      if (wasBlocked || idleSince === null) {
        wasBlocked = false;
        idleSince = now;
        idleElapsed = false;
        return;
      }
      if (!idleElapsed && now - idleSince >= UPDATE_IDLE_MS) {
        idleElapsed = true;
      }
    };
    tick();
    const timer = setInterval(tick, 250);

    return () => {
      clearInterval(timer);
      clearInterval(workerTimer);
      window.removeEventListener("online", updateOnline);
      window.removeEventListener("offline", updateOnline);
      window.removeEventListener("storage", onStorage);
    };
  });
</script>

<svelte:window onkeydown={onKeydown} />

{#if visible && result && action}
  <div
    class="fixed inset-0 z-[95] flex items-end sm:items-center justify-center sm:p-4"
    data-update-dialog
  >
    <button
      type="button"
      class="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
      aria-label="Sluiten"
      onclick={later}
    ></button>

    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="update-dialog-title"
      aria-describedby="update-dialog-desc"
      class="relative w-full sm:max-w-md max-h-[85dvh] flex flex-col glass rounded-t-3xl sm:rounded-3xl border border-white/10 shadow-2xl pb-[env(safe-area-inset-bottom)]"
    >
      <div class="px-5 pt-5 pb-3 flex items-start gap-3">
        <div
          class="w-10 h-10 rounded-m3-sm bg-primary-500/15 border border-primary-500/20 flex items-center justify-center text-primary-400 shrink-0"
        >
          <Icon name="rocket" size={20} />
        </div>
        <div class="min-w-0 flex-1">
          <p class="text-label-small uppercase tracking-wide text-primary-400">
            Friday
          </p>
          <h2
            id="update-dialog-title"
            class="text-title-large font-bold text-white leading-tight"
          >
            Update beschikbaar
          </h2>
          <p class="text-label-large text-gray-300 mt-0.5">
            Versie {result.latest}
            {#if result.current && result.current !== "0.0.0" && !result.devPreview}
              <span class="text-gray-500 font-normal">
                · je hebt {result.current}
              </span>
            {/if}
          </p>
        </div>
      </div>

      <div class="px-5 pb-2 overflow-y-auto space-y-3">
        <p id="update-dialog-desc" class="text-body-medium text-gray-400">
          {result.devPreview
            ? "Voorbeeldmelding — deze update bestaat alleen in de ontwikkelmodus."
            : "Er is een nieuwe versie van Friday beschikbaar."}
        </p>

        {#if notesPreview}
          <div
            class="rounded-m3-md border border-white/5 bg-surface-950/40 p-3 max-h-56 overflow-y-auto overscroll-contain"
          >
            <MarkdownRenderer content={notesPreview} html={notesHtml} />
          </div>
        {/if}
      </div>

      <div class="px-5 pt-3 pb-5 space-y-2 border-t border-white/5 mt-2">
        <Button
          id="update-primary"
          variant="filled"
          onclick={onPrimary}
          class="w-full"
        >
          {action.label}
        </Button>
        {#if action.hint}
          <p class="text-label-small text-gray-500 text-center leading-snug">
            {action.hint}
          </p>
        {/if}
        <div class="flex flex-col sm:flex-row gap-2">
          <Button variant="tonal" onclick={later} class="flex-1">Later</Button>
          <Button variant="text" onclick={skip} class="flex-1">
            Deze versie overslaan
          </Button>
        </div>
      </div>
    </div>
  </div>
{/if}
