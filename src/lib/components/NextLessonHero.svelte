<script lang="ts">
  /**
   * The big "where is my next lesson?" card at the top of the home screen.
   * Just the next lesson — nothing else — in type that can be read at arm's
   * length between two lessons. Re-evaluates every 20 s so the countdown and the
   * choice of lesson stay right while the app is open.
   */
  import { onMount } from "svelte";
  import { currentPage } from "#lib/stores.ts";
  import { effectsTier } from "#lib/effects-tier.ts";
  import { formatTeacherName } from "#lib/api.ts";
  import { formatTime } from "#lib/format.ts";
  import Icon from "#lib/components/Icon.svelte";
  import { subjectTheme } from "#lib/cards.ts";
  import { pickNextLesson, describeStart } from "#lib/next-lesson.ts";
  import type { CalendarEvent } from "#lib/types.ts";

  let {
    events,
    loading = false,
  }: { events: CalendarEvent[]; loading?: boolean } = $props();

  let now = $state(new Date());
  onMount(() => {
    const timer = setInterval(() => (now = new Date()), 20_000);
    return () => clearInterval(timer);
  });

  const next = $derived(pickNextLesson(events, now));
  const theme = $derived(next ? subjectTheme(next.subject) : null);
  const fxLite = $derived($effectsTier !== "full");
  const startText = $derived(next ? describeStart(next, now) : "");
  const tag = $derived(
    !next
      ? ""
      : next.phase === "now"
        ? "Nu"
        : next.phase === "later"
          ? startText
          : "Volgende les",
  );
  const teacher = $derived(
    next?.teacher ? formatTeacherName(next.teacher) : "",
  );
</script>

{#if loading && !next}
  <div class="hero skeleton" class:lite={fxLite} aria-hidden="true"></div>
{:else if next && theme}
  <button
    type="button"
    class="hero"
    class:lite={fxLite}
    style="--hue: {theme.hue}"
    onclick={() => currentPage.set("calendar")}
    aria-label="{tag}: {next.subject}, lokaal {next.room ??
      'onbekend'}, {formatTime(next.event.Start)}. {startText}"
  >
    <span class="glow" aria-hidden="true"></span>
    <span class="top">
      <span
        class="tag"
        class:live={next.phase === "now" || next.phase === "soon"}
      >
        {tag}
      </span>
      <span class="time tabular-nums">
        {formatTime(next.event.Start)} – {formatTime(next.event.Einde)}
      </span>
    </span>
    <span class="subject"
      ><Icon name={theme.icon} size={22} /> {next.subject}</span
    >
    <span class="room" class:noroom={!next.room}
      >{next.room ?? "Geen lokaal"}</span
    >
    <span class="bottom">
      <span class="when">{next.phase === "later" ? "" : startText}</span>
      {#if teacher}<span class="teacher">{teacher}</span>{/if}
    </span>
  </button>
{:else}
  <div class="hero empty" class:lite={fxLite}>
    <span class="subject">Geen lessen meer gepland</span>
    <span class="teacher">Geniet ervan!</span>
  </div>
{/if}

<style>
  .hero {
    position: relative;
    display: flex;
    width: 100%;
    flex-direction: column;
    gap: 0.35rem;
    overflow: hidden;
    contain: layout paint style;
    isolation: isolate;
    border-radius: var(--radius-m3-xl-inc);
    padding: 1.25rem 1.4rem 1.2rem;
    text-align: left;
    /* Flips to ink in light mode, so the pale surface stays readable. */
    color: var(--color-white);
    /* Dark-mode text colours; light mode overrides them at the bottom. */
    --hero-accent: hsl(var(--hue, 270) 90% 85%);
    --hero-muted: rgb(156 163 175);
    --hero-muted-strong: rgb(209 213 219);
    --hero-tag-bg: hsl(var(--hue, 270) 70% 60% / 0.22);
    --hero-tag-fg: hsl(var(--hue, 270) 90% 85%);
    --hero-live-bg: rgb(16 185 129 / 0.22);
    --hero-live-fg: rgb(110 231 183);
    background:
      radial-gradient(
        120% 90% at 100% 0%,
        hsl(var(--hue, 270) 80% 55% / 0.35),
        transparent 60%
      ),
      color-mix(in oklch, var(--color-surface-900), transparent 15%);
    border: 1px solid hsl(var(--hue, 270) 70% 60% / 0.35);
    box-shadow: 0 24px 60px -24px hsl(var(--hue, 270) 80% 50% / 0.55);
    transition:
      scale var(--dur-spatial-fast) var(--ease-spatial-fast),
      border-radius var(--dur-spatial-fast) var(--ease-spatial-fast);
  }
  /* Finite radii only: 32px -> 26px morphs visibly (F4). */
  button.hero:active {
    scale: 0.98;
    border-radius: 26px;
  }
  .glow {
    position: absolute;
    inset: auto -20% -60% auto;
    width: 60%;
    aspect-ratio: 1;
    border-radius: 9999px;
    background: hsl(var(--hue, 270) 80% 60% / 0.18);
    filter: blur(50px);
    pointer-events: none;
  }
  .top,
  .bottom {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .tag {
    border-radius: 9999px;
    padding: 0.2rem 0.7rem;
    font-size: 0.72rem;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    background: var(--hero-tag-bg);
    color: var(--hero-tag-fg);
  }
  .tag.live {
    background: var(--hero-live-bg);
    color: var(--hero-live-fg);
  }
  .time {
    font-size: 0.95rem;
    font-weight: 700;
    color: var(--hero-muted-strong);
  }
  .subject {
    position: relative;
    margin-top: 0.15rem;
    font-size: 1.25rem;
    font-weight: 800;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }
  .room {
    position: relative;
    font-size: clamp(3.4rem, 17vw, 5.5rem);
    font-weight: 900;
    line-height: 1;
    letter-spacing: -0.03em;
    overflow-wrap: anywhere;
  }
  .room.noroom {
    font-size: 1.6rem;
    color: var(--hero-muted);
  }
  .when {
    font-size: 1.05rem;
    font-weight: 700;
    color: var(--hero-accent);
  }
  .teacher {
    font-size: 0.95rem;
    color: var(--hero-muted);
    text-align: right;
    margin-left: auto;
  }
  .skeleton {
    min-height: 11rem;
    background: color-mix(in oklch, var(--color-surface-900), transparent 40%);
    animation: pulse 1.6s ease-in-out infinite;
  }
  .empty {
    min-height: 7rem;
    justify-content: center;
    /* No lesson means no subject hue; follow the app theme instead of violet. */
    --hue: var(--theme-hue, 270);
    border-color: rgb(255 255 255 / 0.08);
  }

  /* Light mode: surface-900 becomes white and --color-white becomes ink, so
     the dark-mode pastels above are unreadable. Keep the subject hue but
     darken each role. Every pair clears WCAG AA (>= 5:1) on the pale hero,
     including the hue-tinted top-right gradient and bottom-right glow. */
  :global(html.mode-light) .hero {
    --hero-accent: hsl(var(--hue, 270) 60% 28%);
    --hero-muted: hsl(var(--hue, 270) 12% 36%);
    --hero-muted-strong: hsl(var(--hue, 270) 18% 30%);
    --hero-tag-bg: hsl(var(--hue, 270) 75% 45% / 0.14);
    --hero-tag-fg: hsl(var(--hue, 270) 70% 24%);
    --hero-live-bg: rgb(16 185 129 / 0.14);
    --hero-live-fg: rgb(6 95 70);
  }
  :global(html.mode-light) .hero.empty {
    border-color: hsl(var(--hue, 270) 40% 45% / 0.3);
  }
  :global(html.mode-light) .hero.skeleton {
    background: color-mix(in oklch, var(--color-surface-800), transparent 30%);
  }

  @keyframes pulse {
    50% {
      opacity: 0.6;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .skeleton {
      animation: none;
    }
    /* Covers the scale + border-radius press transition as well. */
    .hero {
      transition: none;
    }
  }
  /* Lite: same soft blob from a radial gradient, no 50px offscreen blur. */
  .hero.lite .glow {
    filter: none;
    background: radial-gradient(
      circle,
      hsl(var(--hue, 270) 80% 60% / 0.3),
      transparent 68%
    );
  }
  .hero.lite.skeleton {
    animation: none;
  }
</style>
