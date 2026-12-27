<script lang="ts">
  import { springIn } from "#lib/motion.ts";
  import AbsenceStatsCard from "#lib/components/AbsenceStatsCard.svelte";
  import type { DashboardWidgetProps } from "./types.ts";

  let { delay = 0 }: DashboardWidgetProps = $props();
</script>

<section class="min-w-0 md:col-span-2" in:springIn={{ y: 16, delay }}>
  <AbsenceStatsCard />
</section>
