<script lang="ts">
  import { springIn } from "#lib/motion.ts";
  import { EMPTY_WEEK_STATS } from "#lib/weekStats.ts";
  import type { DashboardWidgetProps } from "./types.ts";

  let {
    weekStats = EMPTY_WEEK_STATS,
    loadingWeekStats = false,
    delay = 0,
  }: DashboardWidgetProps = $props();
</script>

<section class="min-w-0 md:col-span-2" in:springIn={{ y: 16, delay }}>
  <div class="flex items-center justify-between px-1 mb-4">
    <h2 class="text-headline-small text-white flex items-center gap-3">
      <div
        class="w-2 h-7 bg-primary-500 rounded-full shadow-[0_0_20px_rgba(200,100,255,0.6)]"
      ></div>
      Weekoverzicht
    </h2>
  </div>
  <div class="grid grid-cols-3 gap-2 md:gap-4">
    {#if loadingWeekStats}
      {#each Array(3) as _}
        <div
          class="glass rounded-m3-md p-3 md:p-5 h-24 md:h-28 animate-pulse"
        ></div>
      {/each}
    {:else}
      <div class="glass rounded-m3-md p-3 md:p-5 text-center border-white/5">
        <p class="text-label-small text-gray-500 mb-1">Vorige week</p>
        <p class="text-headline-medium text-white number-count">
          {weekStats.lastWeek.tussenuren}
        </p>
        <p class="text-label-small text-primary-400 mb-2">tussenuren</p>
        <p class="text-title-medium text-gray-300 number-count">
          {weekStats.lastWeek.lessons}
        </p>
        <p class="text-label-small text-gray-500">lessen</p>
      </div>
      <div
        class="glass rounded-m3-md p-3 md:p-5 text-center border border-primary-500/30"
      >
        <p class="text-label-small text-gray-500 mb-1">Deze week</p>
        <p class="text-headline-medium text-white number-count">
          {weekStats.thisWeek.tussenuren}
        </p>
        <p class="text-label-small text-primary-400 mb-2">tussenuren</p>
        <p class="text-title-medium text-gray-300 number-count">
          {weekStats.thisWeek.lessons}
        </p>
        <p class="text-label-small text-gray-500">lessen</p>
      </div>
      <div class="glass rounded-m3-md p-3 md:p-5 text-center border-white/5">
        <p class="text-label-small text-gray-500 mb-1">Volgende week</p>
        <p class="text-headline-medium text-white number-count">
          {weekStats.nextWeek.tussenuren}
        </p>
        <p class="text-label-small text-primary-400 mb-2">tussenuren</p>
        <p class="text-title-medium text-gray-300 number-count">
          {weekStats.nextWeek.lessons}
        </p>
        <p class="text-label-small text-gray-500">lessen</p>
      </div>
    {/if}
  </div>
</section>

<style>
  .glass {
    background: color-mix(in oklch, var(--color-surface-900), transparent 40%);
    backdrop-filter: blur(40px) saturate(180%);
    -webkit-backdrop-filter: blur(40px) saturate(180%);
    border: 1px solid color-mix(in oklch, white, transparent 94%);
    box-shadow:
      0 30px 60px -12px rgba(0, 0, 0, 0.6),
      inset 0 1px 1px rgba(255, 255, 255, 0.05);
  }
</style>
