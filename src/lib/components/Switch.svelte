<script lang="ts">
  /**
   * M3 switch primitive (m3.material.io/components/switch).
   *
   * Track is 52×32px (rounded-full), thumb is a fixed 28px box moved with
   * `translate` and resized with `scale` (GPU-only properties). Selected track
   * fills with the primary color; unselected track uses an outlined
   * surface-container. Handles hover/focus/active/disabled states and exposes a
   * controlled `checked` value with an `onCheckedChange` callback that receives
   * the next boolean — replaces the app's former raw, custom-styled
   * `<input type="checkbox">` toggles with a spec-accurate, accessible switch.
   *
   * Material 3 Expressive: the thumb grows from 16px (off) to 24px (on) to the
   * full 28px while pressed, a check fades in when on, and all movement uses the
   * `motion-press` spring tokens.
   */
  import { uiHaptic } from "#lib/card-feedback.ts";

  let {
    checked = false,
    disabled = false,
    ariaLabel = "",
    onCheckedChange,
    class: className = "",
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    ariaLabel?: string;
    onCheckedChange?: (value: boolean) => void;
    class?: string;
    [key: string]: any;
  } = $props();

  function toggle() {
    if (disabled) return;
    uiHaptic("toggle");
    onCheckedChange?.(!checked);
  }
</script>

<button
  type="button"
  role="switch"
  aria-checked={checked}
  aria-label={ariaLabel}
  {disabled}
  onclick={toggle}
  class="switch relative inline-flex items-center shrink-0 w-[52px] h-8 rounded-full motion-press
    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400
    focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950
    {checked
    ? 'bg-primary-500 hover:brightness-110'
    : 'bg-surface-800 border border-surface-700 hover:bg-surface-700/60'}
    disabled:opacity-40 disabled:pointer-events-none {className}"
  {...rest}
>
  <span
    class="thumb motion-press absolute left-0.5 top-0.5 flex h-7 w-7 items-center justify-center
      rounded-full shadow {checked
      ? 'thumb-on bg-white'
      : 'thumb-off bg-gray-400'}"
  >
    <svg
      class="check h-4 w-4 text-black"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="3"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  </span>
</button>

<style>
  /* Off: 16px (0.571 × 28). On: 24px (0.857 × 28). Pressed: full 28px. */
  .thumb-off {
    translate: 0 0;
    scale: 0.571;
  }

  .thumb-on {
    translate: 20px 0;
    scale: 0.857;
  }

  .switch:active:not(:disabled) .thumb {
    scale: 1;
  }

  /* Invisible 48px-high tap target centred on the 32px track (mobile floor).
     It is a child of the button, so clicks on it toggle the switch; a disabled
     button has pointer-events: none, so the expanded area is inert too. The
     focus ring is painted on the button itself and still wraps 52×32. */
  .switch::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    height: 48px;
    translate: 0 -50%;
  }

  .check {
    opacity: 0;
    transition: opacity var(--dur-effects) var(--ease-effects);
  }

  .thumb-on .check {
    opacity: 1;
  }
</style>
