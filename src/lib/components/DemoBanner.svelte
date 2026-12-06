<script lang="ts">
  /**
   * Sticky demo banner (D6). Always says the data is fictional and nothing is
   * stored; the buttons reset the fictional state or leave demo mode.
   */
  import { exitDemo, resetDemo } from "#lib/demo-mode.ts";
</script>

<div
  role="status"
  class="sticky top-0 z-40 flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 bg-primary-500/15 border-b border-primary-500/25 text-primary-200 text-label-medium backdrop-blur"
>
  <span class="font-semibold" aria-hidden="true">Demo</span>
  <span class="flex-1 min-w-[12rem]">
    Demo: fictieve data. Er wordt niets opgeslagen.
  </span>
  <span class="flex items-center gap-1">
    <button
      type="button"
      class="px-2.5 py-1 rounded-m3-full hover:bg-primary-500/20 transition-colors"
      onclick={() => resetDemo()}
    >
      Reset
    </button>
    <button
      type="button"
      class="px-2.5 py-1 rounded-m3-full hover:bg-primary-500/20 transition-colors"
      onclick={() => exitDemo()}
    >
      Demo verlaten
    </button>
  </span>
</div>
