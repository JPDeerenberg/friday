<script lang="ts">
  import { onMount } from "svelte";
  import {
    getSyncHealth,
    openBatteryOptimizationSettings,
    openExactAlarmSettings,
    openNotificationPolicySettings,
    requestNotificationPermission,
    scheduleBackgroundCheckInTwoMinutes,
  } from "#lib/api.ts";
  import {
    EMPTY_SYNC_HEALTH,
    formatSyncAge,
    isNightSleepActiveAt,
    lastErrorMessage,
    syncAgeMs,
    syncHealthIssues,
    type SyncHealth,
  } from "#lib/sync-health.ts";
  import Button from "#lib/components/Button.svelte";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import { runSync, syncStatus } from "#lib/sync-service.ts";
  import { personId } from "#lib/stores.ts";

  // E1f: "Meldingen komen te laat?" — the health card from the plan. It only
  // has something to say on Android (there is no background scheduler on
  // desktop/web), so it renders nothing when `supported` is false.
  let health = $state<SyncHealth>(EMPTY_SYNC_HEALTH);
  let now = $state(Date.now());
  let loading = $state(true);
  let refreshedAt = $state(0);
  let manualBusy = $state(false);
  let checkScheduled = $state(false);

  async function refresh(): Promise<void> {
    loading = true;
    try {
      health = await getSyncHealth();
      now = Date.now();
      refreshedAt = now;
    } catch (e) {
      console.warn("Sync health laden mislukt", e);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void refresh();
    // Keep the age/retry countdown honest while the card is open.
    const tick = setInterval(() => (now = Date.now()), 1000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
    };
  });

  const age = $derived(syncAgeMs(health, now));
  const issues = $derived(syncHealthIssues(health, now));
  const nightSleep = $derived(isNightSleepActiveAt(health, new Date(now)));
  const nextAlarmStale = $derived(
    health.nextAlarmAt != null && health.nextAlarmAt < now - 60_000,
  );

  function relative(ms: number | null): string {
    if (ms == null) return "nog nooit";
    return `${formatSyncAge(ms)} geleden`;
  }

  function fullTimeLabel(ms: number | null): string {
    if (ms == null) return "nog nooit";
    try {
      return new Date(ms).toLocaleString("nl-NL", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "onbekend";
    }
  }

  async function repair(kind: "permission" | "alarm" | "battery" | "dnd") {
    try {
      if (kind === "permission") await requestNotificationPermission();
      else if (kind === "alarm") await openExactAlarmSettings();
      else if (kind === "battery") await openBatteryOptimizationSettings();
      else await openNotificationPolicySettings();
    } catch (e) {
      console.warn("Herstel openen mislukt", e);
    }
  }

  async function checkInTwoMinutes() {
    try {
      await scheduleBackgroundCheckInTwoMinutes();
      checkScheduled = true;
      setTimeout(() => (checkScheduled = false), 6000);
    } catch (e) {
      console.warn("Controle inplannen mislukt", e);
    }
  }

  function timeLabel(ms: number | null): string {
    if (ms == null) return "niet ingepland";
    const date = new Date(ms);
    const sameDay = date.toDateString() === new Date(now).toDateString();
    return date.toLocaleString("nl-NL", {
      ...(sameDay ? {} : { weekday: "short" as const }),
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  async function openExternal(url: string): Promise<void> {
    try {
      await openUrl(url);
    } catch (_) {
      if (typeof window !== "undefined") window.open(url, "_blank");
    }
  }

  const syncing = $derived($syncStatus.state === "syncing" || manualBusy);
  const retrySeconds = $derived(
    $syncStatus.state === "error" && $syncStatus.retryAt != null
      ? Math.max(0, Math.ceil(($syncStatus.retryAt - now) / 1000))
      : null,
  );

  async function manualSync(): Promise<void> {
    if ($personId == null || manualBusy) return;
    manualBusy = true;
    try {
      await runSync($personId, { trigger: "manual" });
    } catch {
      // syncStatus already carries the calm Dutch message.
    } finally {
      manualBusy = false;
    }
  }
</script>

{#if health.supported}
  <div class="glass p-5 rounded-m3-md border-white/5 space-y-4">
    <div class="space-y-1">
      <p class="text-title-small text-gray-100">Meldingen komen te laat?</p>
      <p class="text-label-medium text-gray-500 leading-relaxed">
        Friday haalt je agenda, cijfers en berichten op de achtergrond op. Als
        Android dat tegenhoudt, komen meldingen pas binnen als je de app opent.
        Deze kaart laat zien waardoor het komt.
      </p>
    </div>

    <div class="space-y-2">
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">Meldingen</span>
        <div class="flex items-center gap-2">
          <span
            class="text-label-medium {health.postNotificationsGranted === false
              ? 'text-red-400'
              : 'text-emerald-400'}"
          >
            {health.postNotificationsGranted === false
              ? "Geblokkeerd"
              : "Toegestaan"}
          </span>
          {#if health.postNotificationsGranted === false}
            <Button
              variant="tonal"
              size="sm"
              onclick={() => repair("permission")}
              class="text-label-small!"
            >
              Herstel
            </Button>
          {/if}
        </div>
      </div>
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">Exacte alarms</span>
        <div class="flex items-center gap-2">
          <span
            class="text-label-medium {health.canScheduleExactAlarms === false
              ? 'text-red-400'
              : 'text-emerald-400'}"
          >
            {health.canScheduleExactAlarms === false
              ? "Uit — Android mag uitstellen"
              : "Toegestaan"}
          </span>
          {#if health.canScheduleExactAlarms === false}
            <Button
              variant="tonal"
              size="sm"
              onclick={() => repair("alarm")}
              class="text-label-small!"
            >
              Herstel
            </Button>
          {/if}
        </div>
      </div>
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">
          Batterij (onbeperkt)
        </span>
        <div class="flex items-center gap-2">
          <span
            class="text-label-medium {health.ignoringBatteryOptimizations ===
            false
              ? 'text-amber-400'
              : 'text-emerald-400'}"
          >
            {health.ignoringBatteryOptimizations === false
              ? "Beperkt — kan vertragen"
              : "Onbeperkt"}
          </span>
          {#if health.ignoringBatteryOptimizations === false}
            <Button
              variant="tonal"
              size="sm"
              onclick={() => repair("battery")}
              class="text-label-small!"
            >
              Herstel
            </Button>
          {/if}
        </div>
      </div>
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">
          Automatisch Niet Storen
        </span>
        <div class="flex items-center gap-2">
          <span
            class="text-label-medium {health.dndAccessGranted === false
              ? 'text-amber-400'
              : 'text-emerald-400'}"
          >
            {health.dndAccessGranted === false ? "Geen toegang" : "Toegestaan"}
          </span>
          {#if health.dndAccessGranted === false}
            <Button
              variant="tonal"
              size="sm"
              onclick={() => repair("dnd")}
              class="text-label-small!"
            >
              Herstel
            </Button>
          {/if}
        </div>
      </div>
      <div class="h-[1px] bg-white/5"></div>
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">
          Laatste achtergrondcontrole:
        </span>
        <span class="text-label-medium text-gray-400">
          {fullTimeLabel(health.lastAttemptAt ?? health.lastSuccessAt)}
        </span>
      </div>
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">
          Laatste geslaagde sync
        </span>
        <span
          class="text-label-medium {nightSleep
            ? 'text-gray-500'
            : age == null || age >= 45 * 60_000
              ? 'text-amber-400'
              : 'text-emerald-400'}"
        >
          {nightSleep ? "nachtrust actief" : relative(age)}
        </span>
      </div>
      <div class="flex items-center justify-between gap-3">
        <span class="text-body-small text-gray-300">Volgend alarm</span>
        <span
          class="text-label-medium {nextAlarmStale
            ? 'text-amber-400'
            : 'text-gray-400'}"
        >
          {#if nextAlarmStale}
            verlopen — niet opnieuw gepland
          {:else}
            {timeLabel(health.nextAlarmAt)}
            {#if health.syncIntervalMinutes != null}
              · elke {health.syncIntervalMinutes} min
            {/if}
          {/if}
        </span>
      </div>
    </div>

    {#if issues.length > 0}
      <div class="space-y-2">
        {#each issues as issue (issue.kind + issue.text)}
          <p
            class="text-label-medium {issue.kind === 'stale' ||
            issue.kind === 'error'
              ? 'text-amber-300'
              : 'text-red-300'} leading-relaxed"
          >
            {issue.text}
          </p>
        {/each}
      </div>
    {:else if !loading}
      <p class="text-label-medium text-emerald-400">
        Alles ziet er goed uit. De achtergrondsync loopt op tijd.
      </p>
    {/if}

    {#if health.lastError}
      <p class="text-label-small text-gray-500">
        Laatste fout: {lastErrorMessage(health.lastError) ?? health.lastError}
        {#if health.consecutiveFailures > 0}
          ({health.consecutiveFailures} op rij)
        {/if}
      </p>
    {/if}

    <div class="flex flex-wrap gap-2">
      <Button
        variant="tonal"
        onclick={() => checkInTwoMinutes()}
        class="text-label-small!"
      >
        {checkScheduled ? "Controle ingepland" : "Controle over 2 minuten"}
      </Button>
      <Button
        variant="text"
        onclick={() => openExternal("https://dontkillmyapp.com/")}
        class="text-label-small!"
      >
        dontkillmyapp.com
      </Button>
      <Button
        variant="text"
        onclick={() => refresh()}
        disabled={loading}
        class="text-label-small!"
      >
        {loading ? "Laden…" : "Vernieuwen"}
      </Button>
    </div>

    {#if refreshedAt > 0}
      <p class="text-label-small text-gray-600 font-mono">
        Bijgewerkt om
        {new Date(refreshedAt).toLocaleTimeString("nl-NL", {
          hour: "2-digit",
          minute: "2-digit",
        })}
      </p>
    {/if}
  </div>
{/if}

<div class="glass p-5 rounded-m3-md border-white/5 space-y-4">
  <div class="space-y-1">
    <p class="text-title-small text-gray-100">Synchronisatie</p>
    <p class="text-label-medium text-gray-500 leading-relaxed">
      Friday bewaart je gegevens in een verborgen Magister-afspraak. Een
      mislukte ronde verandert niets aan je balans of planning; we proberen het
      rustig opnieuw.
    </p>
  </div>

  {#if syncing}
    <div class="flex items-center gap-2 text-body-small text-gray-300">
      <span
        class="inline-block h-3 w-3 rounded-full border-2 border-primary-400 border-t-transparent animate-spin"
        aria-hidden="true"
      ></span>
      Bezig met synchroniseren…
    </div>
  {:else if $syncStatus.state === "error"}
    <div
      class="rounded-m3-sm border border-amber-500/25 bg-amber-500/5 p-3 space-y-1"
    >
      <p class="text-label-medium text-amber-200/90 leading-relaxed">
        {$syncStatus.message}
      </p>
      {#if retrySeconds != null && retrySeconds > 0}
        <p class="text-label-small text-gray-500">
          Nieuwe poging over {retrySeconds} s.
        </p>
      {/if}
      {#if $syncStatus.lastResult == null && $syncStatus.consecutiveFailures}
        <p class="text-label-small text-gray-600">
          {$syncStatus.consecutiveFailures} mislukte poging(en) op rij.
        </p>
      {/if}
    </div>
  {:else if $syncStatus.state === "ok"}
    <p class="text-label-medium text-emerald-400 leading-relaxed">
      {$syncStatus.message}
    </p>
  {:else}
    <p class="text-label-medium text-gray-500">
      Nog niet gesynchroniseerd in deze sessie.
    </p>
  {/if}

  <div class="flex flex-wrap gap-2">
    <Button
      variant="tonal"
      onclick={() => manualSync()}
      disabled={syncing || $personId == null}
      class="text-label-small!"
    >
      {syncing
        ? "Bezig…"
        : $syncStatus.state === "error"
          ? "Opnieuw proberen"
          : "Nu synchroniseren"}
    </Button>
  </div>
</div>
