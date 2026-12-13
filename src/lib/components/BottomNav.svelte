<script lang="ts">
  /**
   * Material 3 Expressive bottom navigation bar (mobile only).
   *
   * Every item has an icon centred in a 64×32 indicator. The selected-state
   * pill lives *behind* the icon and grows out of it: it scales on X from 0.35
   * to 1 with the spatial-fast spring (a little overshoot) while its opacity
   * follows the non-overshooting effects curve. The icon itself pops from 0.92
   * to 1. Cells are 64px tall (≥48px tap target) and each tap gives a short
   * haptic tick through `uiHaptic("nav")`.
   *
   * The bar itself keeps the exact look it had before the extraction: 64px
   * high, safe-area padding, blurred surface with a top border, fixed above
   * the content on mobile.
   */
  import { navIcon } from "#lib/icons.ts";
  import { uiHaptic } from "#lib/card-feedback.ts";

  type NavItem = { id: string; label: string; icon: string };

  let {
    items,
    isActive,
    onselect,
    class: className = "",
  }: {
    items: NavItem[];
    isActive: (id: string) => boolean;
    onselect: (id: string) => void;
    /** Extra classes; the dev gallery uses this to keep the bar visible on desktop. */
    class?: string;
  } = $props();

  function select(id: string) {
    uiHaptic("nav");
    onselect(id);
  }
</script>

<!-- Flush-to-bottom contract: the bar stays fixed at bottom-0 with its
     background on the <nav> itself, so the safe-area padding area below the
     icons is painted in the same surface colour down to the screen edge.
     html/body in app.css paint the same surface-950, so any area below the
     visual viewport (overscroll, keyboard/inset mismatch) is not a
     contrasting strip under the bar. -->
<nav
  class="fixed bottom-0 left-0 right-0 z-30 border-t border-surface-800/50 bg-surface-950/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden {className}"
>
  <div class="flex h-[64px] items-stretch">
    {#each items as item (item.id)}
      {@const active = isActive(item.id)}
      <button
        type="button"
        onclick={() => select(item.id)}
        aria-current={active ? "page" : undefined}
        class="flex h-full min-h-[48px] flex-1 flex-col items-center justify-center gap-1 focus-visible:ring-2 focus-visible:ring-primary-400 focus-visible:ring-inset focus-visible:outline-none {active
          ? 'text-primary-400'
          : 'text-gray-500'}"
      >
        <span class="relative flex h-8 w-16 items-center justify-center">
          <span class="pill" class:on={active} aria-hidden="true"></span>
          <span class="icon" class:on={active}>
            {@html navIcon(item.icon, active)}
          </span>
        </span>
        <span class="text-label-medium">{item.label}</span>
      </button>
    {/each}
  </div>
</nav>

<style>
  .pill {
    position: absolute;
    inset: 0;
    border-radius: 16px;
    background: var(--m3-primary-container);
    scale: 0.35 1;
    opacity: 0;
    /* Scale = spatial spring (may overshoot); opacity = effects (must not). */
    transition:
      scale var(--dur-spatial-fast) var(--ease-spatial-fast),
      opacity var(--dur-effects) var(--ease-effects);
  }

  .pill.on {
    scale: 1 1;
    opacity: 1;
  }

  .icon {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    scale: 0.92;
    transition: scale var(--dur-spatial-fast) var(--ease-spatial-fast);
  }

  .icon.on {
    scale: 1;
    /* Active icon sits on the primary container, so use its "on" colour. */
    color: var(--m3-on-primary-container);
  }

  /* Light mode: the pale primary container is nearly invisible on the white
     surface, so the selected indicator becomes a solid primary pill and the
     icon uses its matching on-colour. Dark/AMOLED keep the container pill. */
  :global(html.mode-light) .pill {
    background: var(--m3-primary);
  }

  :global(html.mode-light) .icon.on {
    color: var(--m3-on-primary);
  }
</style>
