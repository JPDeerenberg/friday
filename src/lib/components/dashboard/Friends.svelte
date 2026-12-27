<script lang="ts">
  import { springIn } from "#lib/motion.ts";
  import FriendsCard from "#lib/components/FriendsCard.svelte";
  import type { DashboardWidgetProps } from "./types.ts";

  let { heroEvents = [], delay = 0 }: DashboardWidgetProps = $props();
</script>

<div class="flex min-w-0" in:springIn={{ y: 16, delay, fast: true }}>
  <FriendsCard events={heroEvents} />
</div>
