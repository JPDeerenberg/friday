<script lang="ts">
  /**
   * M3 icon button primitive (m3.material.io/components/icon-buttons).
   *
   * A circular 40dp (md) touch target with a visible state layer on hover/active
   * and four variants per the M3 spec: standard, filled, tonal, outlined.
   * Accepts an icon via the `children` snippet. Follows the same prop
   * conventions as `Button.svelte` (`variant`, `disabled`, `class`, `...rest`).
   *
   * Material 3 Expressive additions: an optional toggle mode (`selected`) whose
   * shape morphs circle ↔ 12px squircle, and a finite-radius press morph (F4).
   * Sizes below 48px get an invisible 48×48 hit area (`::after`) so the tap
   * target grows without changing the visible layout.
   */
  import type { Snippet } from "svelte";

  type Variant = "standard" | "filled" | "tonal" | "outlined";
  type Size = "sm" | "md" | "lg";

  let {
    variant = "standard",
    disabled = false,
    type = "button",
    size = "md",
    selected,
    onclick,
    class: className = "",
    children,
    ...rest
  }: {
    variant?: Variant;
    disabled?: boolean;
    type?: "button" | "submit" | "reset";
    size?: Size;
    selected?: boolean;
    onclick?: (e: MouseEvent) => void;
    class?: string;
    children?: Snippet;
    [key: string]: any;
  } = $props();

  // Round radii are finite (half the visible size) so the press morph has a
  // real start value (F4); selected morphs to the 12px squircle.
  const sizeClasses: Record<Size, string> = {
    sm: "w-8 h-8 rounded-m3-lg", // 32px, 16px radius
    md: "w-10 h-10 rounded-m3-lg-inc", // 40px, 20px radius
    lg: "w-12 h-12 rounded-m3-xl", // 48px, 24px radius
  };

  const variantClasses: Record<Variant, string> = {
    standard:
      "bg-transparent text-on-surface-variant hover:bg-white/10 active:bg-white/15",
    filled:
      "bg-primary-500 text-on-primary hover:brightness-110 active:brightness-95",
    tonal:
      "bg-secondary-container text-on-secondary-container hover:brightness-110 active:brightness-95",
    outlined:
      "bg-transparent border border-surface-700/60 text-on-surface-variant hover:bg-white/10 active:bg-white/15",
  };

  const squared = $derived(selected === true);
  const radiusClass = $derived(squared ? "rounded-m3-md" : "");
  // Selected toggles use the tonal container regardless of `variant`.
  const stateClasses = $derived(
    selected === true ? variantClasses.tonal : variantClasses[variant],
  );

  // sm (32px) and md (40px) are below the 48px touch target floor.
  const hitArea = $derived(size !== "lg");
</script>

<button
  {type}
  {disabled}
  aria-pressed={selected === undefined ? undefined : selected}
  {onclick}
  class="btn relative inline-flex items-center justify-center shrink-0 motion-press
    {sizeClasses[size]} {radiusClass} {hitArea ? 'hit' : ''}
    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400
    focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950
    disabled:opacity-40 disabled:pointer-events-none
    {stateClasses} {className}"
  {...rest}
>
  {@render children?.()}
</button>

<style>
  /* Press morph: circle → 12px squircle, spring timing from `motion-press`. */
  .btn:active:not(:disabled) {
    scale: 0.97;
    border-radius: var(--radius-m3-md, 12px);
  }

  /* Invisible tap target: 48×48px centred on the visible button, without
     changing layout or adding visual clutter. */
  .btn.hit::after {
    content: "";
    position: absolute;
    top: 50%;
    left: 50%;
    width: 48px;
    height: 48px;
    translate: -50% -50%;
  }
</style>
