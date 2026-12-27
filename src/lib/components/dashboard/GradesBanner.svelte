<script lang="ts">
  /**
   * Hidden grades banner: while grade reveal is on, every grade stays hidden
   * until its card is opened (see #lib/grade-reveal); the dashboard offers a
   * banner instead. Opening a pack happens on the grades page, where cards are
   * built from the full list. `pendingGrades` counts that same full list, so
   * banner and pack agree.
   */
  import { springIn } from "#lib/motion.ts";
  import { currentPage, userSettings } from "#lib/stores.ts";
  import PendingGradesBanner from "#lib/components/PendingGradesBanner.svelte";
  import {
    gradePeek,
    gradeRevealState,
    openPackIntent,
    splitGrades,
  } from "#lib/grade-reveal.ts";
  import type { DashboardWidgetProps } from "./types.ts";

  let { latestGrades = [], delay = 0 }: DashboardWidgetProps = $props();

  const revealEnabled = $derived($userSettings.gradeReveal !== false);
  const latestSplit = $derived(
    splitGrades(
      latestGrades,
      revealEnabled,
      $gradeRevealState,
      $gradePeek,
      $userSettings.lettersGetCards === true,
    ),
  );
  const pendingGrades = $derived(latestSplit.hidden);

  function openPack() {
    openPackIntent.set(true);
    currentPage.set("grades");
  }
</script>

{#if revealEnabled && $gradePeek}
  <button
    type="button"
    onclick={() => gradePeek.set(false)}
    class="mb-0 min-w-0 w-full rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-left text-label-large text-amber-300 transition-colors hover:bg-amber-500/15 md:col-span-2"
    in:springIn={{ y: 16, delay }}
  >
    Alle cijfers zichtbaar · tik om weer te verbergen
  </button>
{:else if pendingGrades.length > 0}
  <div class="min-w-0 md:col-span-2" in:springIn={{ y: 16, delay }}>
    <PendingGradesBanner
      count={pendingGrades.length}
      onopen={openPack}
      onpeek={() => gradePeek.set(true)}
    />
  </div>
{/if}
