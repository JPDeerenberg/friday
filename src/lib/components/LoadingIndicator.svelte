<script lang="ts">
  /**
   * Material 3 Expressive loading indicator (§4.6 of the M3 Expressive plan).
   *
   * A morphing blob instead of a spinner: rotation, scale and border-radius
   * only (all cheap on a small element). Respects the OS reduced-motion
   * preference and the app-wide `html.motion-uit` (animations off) setting.
   */
  let { size = 48, label = "Laden" }: { size?: number; label?: string } =
    $props();
</script>

<span class="li" role="status" aria-label={label} style="--s:{size}px"
  ><span class="blob"></span></span
>

<style>
  .li {
    display: inline-flex;
    width: var(--s);
    height: var(--s);
    align-items: center;
    justify-content: center;
  }

  .blob {
    width: 100%;
    height: 100%;
    background: var(--m3-primary, var(--color-primary-500));
    border-radius: 50%;
    animation: li-morph 2.4s var(--ease-spatial-fast) infinite;
  }

  /* finite radii only (F4) — percentages are fine here, they are relative */
  @keyframes li-morph {
    0% {
      border-radius: 50%;
      rotate: 0deg;
      scale: 0.9;
    }
    25% {
      border-radius: 28% 28% 28% 28%;
      rotate: 90deg;
      scale: 1;
    }
    50% {
      border-radius: 50% 12% 50% 12%;
      rotate: 180deg;
      scale: 0.95;
    }
    75% {
      border-radius: 34% 50% 34% 50%;
      rotate: 270deg;
      scale: 1;
    }
    100% {
      border-radius: 50%;
      rotate: 360deg;
      scale: 0.9;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .blob {
      animation: none;
    }
  }

  :global(html.motion-uit) .blob {
    animation: none;
  }
</style>
