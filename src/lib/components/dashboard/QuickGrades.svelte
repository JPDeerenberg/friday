<script lang="ts">
  import { springIn } from "#lib/motion.ts";
  import QuickGradeSliders from "#lib/components/QuickGradeSliders.svelte";
  import type { DashboardWidgetProps } from "./types.ts";

  let { delay = 0 }: DashboardWidgetProps = $props();
</script>

<div class="flex min-w-0" in:springIn={{ y: 16, delay, fast: true }}>
  <QuickGradeSliders />
</div>
