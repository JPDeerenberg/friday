<script lang="ts">
  /**
   * M3 button primitive — 5 variants per the Material 3 button spec
   * (m3.material.io/components/buttons): filled, tonal, outlined, text, elevated.
   *
   * Target is authentic M3 (not a blend with the app's old look) — label text
   * uses the real "Label Large" type style (14px/medium/normal-case, confirmed
   * via search), not the old app-wide uppercase-italic-tracking-widest styling.
   *
   * Material 3 Expressive additions: sizes `sm|md|lg`, an optional toggle mode
   * (`selected`) and a finite-radius press morph. Radii stay finite on purpose
   * (F4): round = half the height (16/20/28px), square/pressed = 12px. Never
   * animate from 9999px — the interpolation would look static until the end.
   */
  import type { Snippet } from "svelte";

  type Variant = "filled" | "tonal" | "outlined" | "text" | "elevated";
  type Size = "sm" | "md" | "lg";
  type Shape = "round" | "square";

  let {
    variant = "filled",
    size = "md",
    shape = "round",
    selected,
    disabled = false,
    type = "button",
    onclick,
    class: className = "",
    children,
    ...rest
  }: {
    variant?: Variant;
    size?: Size;
    shape?: Shape;
    selected?: boolean;
    disabled?: boolean;
    type?: "button" | "submit" | "reset";
    onclick?: (e: MouseEvent) => void;
    class?: string;
    children?: Snippet;
    [key: string]: any;
  } = $props();

  const variantClasses: Record<Variant, string> = {
    filled:
      "bg-[var(--m3-primary)] text-on-primary hover:brightness-110 active:brightness-95",
    tonal:
      "bg-secondary-container text-on-secondary-container hover:brightness-110 active:brightness-95",
    outlined:
      "bg-transparent border border-primary-500/40 text-primary-400 hover:bg-primary-500/10",
    text: "bg-transparent text-primary-400 hover:bg-primary-500/10 px-4",
    elevated: "elevation-1 text-primary-400 hover:elevation-2",
  };

  const sizeClasses: Record<Size, string> = {
    sm: "h-8 px-4 text-label-large",
    md: "h-10 px-6 text-label-large",
    lg: "h-14 px-8 text-title-medium",
  };

  // Finite start radii only (F4). Round = half the height of each size.
  const roundRadius: Record<Size, string> = {
    sm: "rounded-m3-lg", // 16px = half of 32px
    md: "rounded-m3-lg-inc", // 20px = half of 40px
    lg: "rounded-m3-xl", // 28px = half of 56px
  };

  // When `selected` is passed the button becomes a toggle and morphs round ↔
  // square. An explicit `shape="square"` does the same without toggle semantics.
  const squared = $derived(
    selected !== undefined ? selected : shape === "square",
  );
  const radiusClass = $derived(squared ? "rounded-m3-md" : roundRadius[size]);
</script>

<button
  {type}
  {disabled}
  aria-pressed={selected === undefined ? undefined : selected}
  {onclick}
  class="btn relative inline-flex items-center justify-center gap-2 motion-press
    {sizeClasses[size]} {radiusClass} {size !== 'lg' ? 'hit' : ''}
    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400
    focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950
    disabled:opacity-40 disabled:pointer-events-none
    {variantClasses[variant]} {className}"
  {...rest}
>
  {@render children?.()}
</button>

<style>
  /* Press morph: 0.97 scale + finite squircle radius (F4). The `motion-press`
     class supplies the spring timing (spatial-fast) for scale and radius. */
  .btn:active:not(:disabled) {
    scale: 0.97;
    border-radius: var(--radius-m3-md, 12px);
  }

  /* Invisible 48px-high tap target for sm/md (lg is already 56px). The
     pseudo-element is a child of the button, so clicks on it activate it and
     disabled buttons stay inert via `pointer-events: none`. */
  .btn.hit::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    height: 48px;
    translate: 0 -50%;
  }
</style>
