<script lang="ts">
  import { springIn } from "#lib/motion.ts";
  import NextLessonHero from "#lib/components/NextLessonHero.svelte";
  import type { DashboardWidgetProps } from "./types.ts";

  let {
    heroEvents = [],
    loadingEvents = false,
    delay = 0,
  }: DashboardWidgetProps = $props();
</script>

<section class="min-w-0 md:col-span-2" in:springIn={{ y: 16, delay }}>
  <NextLessonHero events={heroEvents} loading={loadingEvents} />
</section>
