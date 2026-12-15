<script lang="ts">
  import { Sparkles, X } from "@lucide/svelte";
  import Button from "#lib/components/Button.svelte";
  import type { PlanSuggestion } from "#lib/plan-suggestions.ts";

  let {
    suggestions = [],
    busy = false,
    onAccept,
    onDismiss,
  }: {
    suggestions: PlanSuggestion[];
    busy?: boolean;
    onAccept: (suggestion: PlanSuggestion) => void | Promise<void>;
    onDismiss: (suggestion: PlanSuggestion) => void;
  } = $props();
</script>

{#if suggestions.length > 0}
  <section
    class="bg-primary-500/8 border border-primary-500/25 rounded-m3-md p-3 space-y-2"
    aria-label="Suggesties"
    data-plan-suggestions
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5 min-w-0">
        <Sparkles size={15} class="text-primary-300 shrink-0" />
        <h2 class="text-title-small text-white truncate">Suggesties</h2>
        <span class="text-label-small text-gray-500 hidden sm:inline">
          voorstellen — jij beslist
        </span>
      </div>
    </div>
    <div class="space-y-1.5">
      {#each suggestions as suggestion (suggestion.id)}
        <div
          class="flex items-center justify-between gap-2 bg-surface-900/70 border border-white/5 rounded-m3-sm px-3 py-2"
          data-suggestion-id={suggestion.id}
        >
          <p class="text-body-small text-gray-200 min-w-0 leading-snug">
            {suggestion.text}
          </p>
          <div class="flex items-center gap-1 shrink-0">
            <Button
              variant="tonal"
              size="sm"
              onclick={() => onAccept(suggestion)}
              disabled={busy}
              class="h-8! px-3! text-label-medium"
              aria-label="Suggestie accepteren: {suggestion.text}"
            >
              Inplannen
            </Button>
            <button
              type="button"
              onclick={() => onDismiss(suggestion)}
              class="w-8 h-8 rounded-full text-gray-500 hover:text-gray-200 hover:bg-white/5 flex items-center justify-center"
              aria-label="Suggestie verbergen: {suggestion.text}"
              title="Niet vandaag"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      {/each}
    </div>
  </section>
{/if}
