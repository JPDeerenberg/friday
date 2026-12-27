<script lang="ts">
  import { springIn } from "#lib/motion.ts";
  import WrappedCard from "#lib/components/WrappedCard.svelte";
  import WrappedStory from "#lib/components/WrappedStory.svelte";
  import type { DashboardWidgetProps } from "./types.ts";

  let { delay = 0 }: DashboardWidgetProps = $props();
  let showWrapped = $state(false);
</script>

<div class="min-w-0 md:col-span-2" in:springIn={{ y: 16, delay, fast: true }}>
  <WrappedCard onopen={() => (showWrapped = true)} />
</div>
{#if showWrapped}
  <WrappedStory onclose={() => (showWrapped = false)} />
{/if}
