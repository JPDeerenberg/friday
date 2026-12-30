<script lang="ts">
  import Button from "#lib/components/Button.svelte";
  import { syncStatus } from "#lib/sync-service.ts";
  import {
    formatSyncLog,
    loadSyncLog,
    type SyncLogKeyGroup,
    type SyncLogRun,
  } from "#lib/sync-log.ts";

  let runs = $state<SyncLogRun[]>([]);
  let copied = $state(false);

  const triggerLabels: Record<string, string> = {
    manual: "handmatig",
    change: "wijziging",
    focus: "focus",
    hidden: "op achtergrond",
    retry: "opnieuw",
    auto: "automatisch",
  };
  const directionLabels: Record<string, string> = {
    both: "beide",
    push: "versturen",
    pull: "ophalen",
  };

  // Refresh whenever a sync starts or finishes.
  $effect(() => {
    const state = $syncStatus.state;
    void state;
    runs = loadSyncLog();
  });

  function totalKeys(groups: Record<string, SyncLogKeyGroup>): number {
    return Object.values(groups).reduce((sum, group) => sum + group.count, 0);
  }

  function groupLabel(groups: Record<string, SyncLogKeyGroup>): string {
    const categories = Object.keys(groups).sort();
    if (categories.length === 0) return "geen";
    return categories
      .map((category) => {
        const { count, keys } = groups[category];
        const list = keys.join(", ");
        const extra = count > keys.length ? ` (+${count - keys.length})` : "";
        return list
          ? `${category} (${count}): ${list}${extra}`
          : `${category} (${count})${extra}`;
      })
      .join("; ");
  }

  function timeLabel(at: number): string {
    try {
      return new Date(at).toLocaleString("nl-NL", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "onbekend";
    }
  }

  async function copyLog(): Promise<void> {
    try {
      await navigator.clipboard.writeText(formatSyncLog(runs));
      copied = true;
      setTimeout(() => (copied = false), 2000);
    } catch {
      // clipboard blocked
    }
  }
</script>

<div class="glass p-5 rounded-m3-md border-white/5 space-y-3">
  <div class="flex items-start justify-between gap-3">
    <div class="space-y-1">
      <p class="text-title-small text-gray-100">Sync-logboek</p>
      <p class="text-label-medium text-gray-500 leading-relaxed">
        Laatste {runs.length} van maximaal 20 rondes. Alleen sleutels en aantallen,
        nooit cijfers, tokens of berichten.
      </p>
    </div>
    <Button
      variant="tonal"
      size="sm"
      onclick={() => copyLog()}
      disabled={runs.length === 0}
      class="text-label-small! shrink-0"
    >
      {copied ? "Gekopieerd" : "Kopieer logboek"}
    </Button>
  </div>

  {#if runs.length === 0}
    <p class="text-label-medium text-gray-500">
      Nog geen sync-rondes vastgelegd.
    </p>
  {:else}
    <div class="space-y-1 max-h-72 overflow-y-auto">
      {#each runs as run, index (run.at + ":" + index)}
        <details class="rounded-m3-sm border border-white/5 px-3 py-2">
          <summary class="cursor-pointer text-label-small text-gray-300">
            {timeLabel(run.at)} · {triggerLabels[run.trigger] ?? run.trigger} ·
            {directionLabels[run.direction] ?? run.direction} · doc {run.docFound
              ? "ja"
              : "nee"} · ↑ {totalKeys(run.sent)} ↓ {totalKeys(
              run.received,
            )}{#if run.failedSteps.length > 0}
              · fout: {run.failedSteps.join(", ")}{/if}
          </summary>
          <div
            class="mt-2 space-y-1 text-label-small text-gray-500 font-mono break-all"
          >
            <p>apparaat {run.deviceId} · versie {run.appVersion}</p>
            <p>verzonden: {groupLabel(run.sent)}</p>
            <p>ontvangen: {groupLabel(run.received)}</p>
            <p>
              mislukt: {run.failedSteps.length > 0
                ? run.failedSteps.join(", ")
                : "geen"}
            </p>
          </div>
        </details>
      {/each}
    </div>
  {/if}
</div>
