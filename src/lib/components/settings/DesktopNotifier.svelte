<script lang="ts">
  /**
   * Settings → Meldingen: standalone desktop notification service (N-8).
   *
   * Shows status (actief / gestopt / niet geïnstalleerd), last check, last
   * error, install/remove background service and a test notification.
   */
  import { onMount } from "svelte";
  import { capabilities } from "#lib/provider.ts";
  import { userSettings } from "#lib/stores.ts";
  import Button from "#lib/components/Button.svelte";
  import { triggerTestNotification } from "#lib/api.ts";
  import {
    desktopInvoke,
    getDesktopNotifierStatus,
    isDesktopTauriRuntime,
  } from "#lib/notify-desktop.ts";

  interface DesktopNotifierStatus {
    supported?: boolean;
    installed?: boolean;
    active?: boolean;
    lastCheck?: number | null;
    lastSuccess?: number | null;
    lastError?: string | null;
    nextCheck?: number | null;
    consecutiveFailures?: number;
    authRequired?: boolean;
    skipped?: string | null;
    version?: string | null;
  }

  const supported = $derived(
    isDesktopTauriRuntime() && $capabilities.features.desktopNotifier,
  );

  let status = $state<DesktopNotifierStatus | null>(null);
  let loading = $state(false);
  let busy = $state<"install" | "uninstall" | "test" | null>(null);
  let actionError = $state<string | null>(null);
  let testResult = $state<{ ok: boolean; text: string } | null>(null);

  const installed = $derived(status?.installed === true);
  const active = $derived(status?.active === true);
  const notificationsEnabled = $derived($userSettings.notifyEnabled !== false);
  const paused = $derived(
    installed &&
      active &&
      (!notificationsEnabled || status?.skipped === "disabled"),
  );

  const statusLabel = $derived(
    !installed
      ? "Niet geïnstalleerd"
      : paused
        ? "Gepauzeerd"
        : active
          ? "Actief"
          : "Draait niet",
  );
  const statusDotClass = $derived(
    !installed
      ? "bg-gray-500"
      : active && !paused
        ? "bg-emerald-400"
        : "bg-amber-400",
  );

  function formatTime(ms: number | null | undefined): string {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
      return "—";
    }
    try {
      return new Date(ms).toLocaleString("nl-NL", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "—";
    }
  }

  async function refresh() {
    if (!supported) return;
    loading = true;
    try {
      const next = await getDesktopNotifierStatus();
      if (next) status = next as DesktopNotifierStatus;
    } finally {
      loading = false;
    }
  }

  async function installService(mode: "install" | "start") {
    if (!supported) return;
    actionError = null;
    testResult = null;
    busy = "install";
    try {
      const next = await desktopInvoke<DesktopNotifierStatus>(
        "install_desktop_notifier",
      );
      if (next) status = next;
      // Give the freshly spawned service a moment to write its first heartbeat.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await refresh();
    } catch (e) {
      actionError = `${mode === "start" ? "Starten" : "Installeren"} mislukt: ${String(e)}`;
    } finally {
      busy = null;
    }
  }

  async function uninstall() {
    if (!supported) return;
    actionError = null;
    testResult = null;
    busy = "uninstall";
    try {
      const next = await desktopInvoke<DesktopNotifierStatus>(
        "uninstall_desktop_notifier",
      );
      if (next) status = next;
      await refresh();
    } catch (e) {
      actionError = `Verwijderen mislukt: ${String(e)}`;
    } finally {
      busy = null;
    }
  }

  async function sendTest() {
    if (!supported) return;
    actionError = null;
    testResult = null;
    busy = "test";
    try {
      const result = await triggerTestNotification();
      if (result && result.shown === false) {
        const reason =
          result.reason === "permission"
            ? "Meldingen zijn geblokkeerd in je systeeminstellingen."
            : result.reason === "unsupported"
              ? "Meldingen worden in deze omgeving niet ondersteund."
              : `Melding niet verstuurd (${result.reason ?? "onbekende fout"}).`;
        testResult = {
          ok: false,
          text: result.error ? `${reason} ${result.error}` : reason,
        };
      } else {
        testResult = { ok: true, text: "Testmelding verstuurd." };
      }
    } catch (e) {
      testResult = { ok: false, text: `Mislukt: ${String(e)}` };
    } finally {
      busy = null;
    }
  }

  onMount(() => {
    if (!currentSupported()) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  });

  function currentSupported(): boolean {
    return isDesktopTauriRuntime() && $capabilities.features.desktopNotifier;
  }
</script>

{#if $capabilities.features.desktopNotifier && (notificationsEnabled || installed)}
  <div class="glass p-4 rounded-m3-md border-white/5 flex flex-col gap-3">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <p class="text-title-small text-gray-100">Achtergrondmeldingen</p>
        <p class="text-label-small text-gray-500 mt-0.5 leading-relaxed">
          {#if supported && paused}
            {#if notificationsEnabled}
              De achtergrondservice draait, maar pauzeert op dit moment.
            {:else}
              Meldingen staan uit. De achtergrondservice draait nog, maar
              pauzeert zolang meldingen uit staan.
            {/if}
          {:else if supported && notificationsEnabled}
            Optioneel: een kleine achtergronddienst controleert Magister ook
            wanneer Friday gesloten is. Als de dienst actief is, neemt de app
            zelf geen meldingen meer over.
          {:else if supported}
            Meldingen staan uit en de achtergrondservice draait niet.
          {:else}
            De achtergronddienst is alleen beschikbaar in de desktop-app.
          {/if}
        </p>
      </div>
      {#if supported}
        <div
          class="flex items-center gap-2 shrink-0 rounded-m3-sm bg-surface-900/70 px-3 py-1.5"
          aria-live="polite"
        >
          <span class="w-2 h-2 rounded-full {statusDotClass}"></span>
          <span class="text-label-small text-gray-200">{statusLabel}</span>
        </div>
      {/if}
    </div>

    {#if supported}
      <dl class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-label-small">
        <div class="rounded-m3-xs bg-surface-900/50 px-3 py-2">
          <dt class="text-gray-500">Laatste controle</dt>
          <dd class="text-gray-200 mt-0.5">{formatTime(status?.lastCheck)}</dd>
        </div>
        <div class="rounded-m3-xs bg-surface-900/50 px-3 py-2">
          <dt class="text-gray-500">Laatste fout</dt>
          <dd class="text-gray-200 mt-0.5 break-words">
            {status?.lastError
              ? status.lastError
              : status?.authRequired
                ? "Inloggen vereist"
                : "Geen"}
          </dd>
        </div>
      </dl>

      {#if status?.authRequired}
        <p class="text-label-small text-amber-300 leading-relaxed">
          Log opnieuw in bij Friday om de achtergrondmeldingen te hervatten.
        </p>
      {/if}

      <div class="flex flex-wrap items-center gap-2">
        {#if installed}
          <Button
            variant="outlined"
            size="sm"
            disabled={busy !== null || loading}
            onclick={uninstall}
          >
            {busy === "uninstall" ? "Bezig..." : "Verwijder achtergrondservice"}
          </Button>
          {#if !active}
            <Button
              variant="filled"
              size="sm"
              disabled={busy !== null || loading}
              onclick={() => installService("start")}
            >
              {busy === "install" ? "Bezig..." : "Start achtergrondservice"}
            </Button>
          {/if}
        {:else if notificationsEnabled}
          <Button
            variant="filled"
            size="sm"
            disabled={busy !== null || loading}
            onclick={() => installService("install")}
          >
            {busy === "install" ? "Bezig..." : "Installeer achtergrondservice"}
          </Button>
        {/if}
        {#if notificationsEnabled}
          <Button
            variant="tonal"
            size="sm"
            disabled={busy !== null}
            onclick={sendTest}
          >
            {busy === "test" ? "Bezig..." : "Testmelding"}
          </Button>
        {/if}
      </div>

      {#if actionError}
        <p class="text-label-small text-red-400 leading-relaxed" role="alert">
          {actionError}
        </p>
      {/if}
      {#if testResult}
        <p
          class="text-label-small leading-relaxed {testResult.ok
            ? 'text-emerald-300'
            : 'text-red-400'}"
          role="status"
        >
          {testResult.text}
        </p>
      {/if}
    {/if}
  </div>
{/if}
