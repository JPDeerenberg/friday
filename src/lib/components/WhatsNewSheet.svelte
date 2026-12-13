<script lang="ts">
  import { onMount } from "svelte";
  import { latestChangelog } from "#lib/changelog.ts";
  import rawChangelog from "../../../CHANGELOG.nl.md?raw";
  import Button from "#lib/components/Button.svelte";

  const STORAGE_KEY = "friday_seen_changelog";
  const entry = latestChangelog(rawChangelog);

  let open = $state(false);

  onMount(() => {
    if (!entry) return;
    try {
      if (localStorage.getItem(STORAGE_KEY) !== entry.version) open = true;
    } catch {
      // localStorage unavailable: don't nag on every load.
    }
  });

  function dismiss() {
    open = false;
    if (!entry) return;
    try {
      localStorage.setItem(STORAGE_KEY, entry.version);
    } catch {
      // ignore
    }
  }
</script>

{#if open && entry}
  <div
    class="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4"
    role="dialog"
    aria-modal="true"
    aria-labelledby="whats-new-title"
  >
    <div
      class="w-full sm:max-w-lg rounded-t-3xl sm:rounded-3xl bg-surface-900 border border-surface-700 p-5 sm:p-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] max-h-[85dvh] overflow-y-auto overscroll-contain"
    >
      <div class="flex items-start justify-between gap-4 mb-3">
        <div>
          <p class="text-xs uppercase tracking-wide text-primary-400">
            Nieuw in Friday
          </p>
          <h2 id="whats-new-title" class="text-xl font-bold text-gray-100">
            Versie {entry.version}
          </h2>
        </div>
        <button
          type="button"
          class="text-gray-400 hover:text-gray-200 text-xl leading-none px-2"
          aria-label="Sluiten"
          onclick={dismiss}>×</button
        >
      </div>
      <p class="text-sm text-gray-300 whitespace-pre-line leading-relaxed">
        {entry.body}
      </p>
      <Button onclick={dismiss} class="w-full mt-5">Begrepen</Button>
    </div>
  </div>
{/if}
