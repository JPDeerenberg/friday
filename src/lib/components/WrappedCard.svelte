<script lang="ts">
  /**
   * Home-screen Wrapped poster. It shows a live preview of the school year, but
   * only from data the student is allowed to see: every count and average comes
   * from `splitGrades(...).visible`, so hidden grades can never leak a value.
   */
  import { untrack } from "svelte";
  import Icon from "#lib/components/Icon.svelte";
  import { effectsTier } from "#lib/effects-tier.ts";
  import { personId, userSettings } from "#lib/stores.ts";
  import {
    gradePeek,
    gradeRevealState,
    splitGrades,
  } from "#lib/grade-reveal.ts";
  import { loadCurrentYearGrades } from "#lib/current-year-grades.ts";
  import { buildCards, levelInfo, seasonLabel, seasonOf } from "#lib/cards.ts";
  import { numericGrade } from "#lib/quick-grades.ts";
  import { quests, xpLedger, entriesForSeason } from "#lib/quests-store.ts";
  import { earnedXp } from "#lib/quests.ts";
  import type { Grade } from "#lib/types.ts";

  let { onopen }: { onopen: () => void } = $props();

  const season = seasonOf(null);

  let grades = $state<Grade[]>([]);
  let loading = $state(true);
  const fxLite = $derived($effectsTier !== "full");

  const revealEnabled = $derived($userSettings.gradeReveal !== false);
  const visible = $derived(
    splitGrades(
      grades,
      revealEnabled,
      $gradeRevealState,
      $gradePeek,
      $userSettings.lettersGetCards === true,
    ).visible,
  );
  const numeric = $derived(
    visible
      .map((grade) => numericGrade(grade))
      .filter((n): n is { value: number; weight: number } => n !== null),
  );
  const visibleCount = $derived(numeric.length);
  const average = $derived.by(() => {
    if (numeric.length === 0) return null;
    const weight = numeric.reduce((sum, n) => sum + n.weight, 0);
    if (weight <= 0) return null;
    return numeric.reduce((sum, n) => sum + n.value * n.weight, 0) / weight;
  });
  const cards = $derived([
    ...buildCards(grades, {
      threshold: $userSettings.insufficientThreshold ?? 5.5,
      includeLetters: $userSettings.lettersGetCards === true,
    }).values(),
  ]);
  const opened = $derived(new Set($gradeRevealState.opened));
  const openedCount = $derived(
    cards.filter((card) => opened.has(card.id)).length,
  );
  const hiddenCards = $derived(
    revealEnabled && !$gradePeek
      ? cards.filter((card) => !opened.has(card.id)).length
      : 0,
  );
  // Every grade that could be counted is still face-down: show a neutral
  // "cards to open" message instead of a zero average or zero count.
  const allHidden = $derived(hiddenCards > 0 && visibleCount === 0);
  // Level from earned ledger XP; the footer/aria totals stay the wallet.
  const level = $derived(
    levelInfo(earnedXp($quests, entriesForSeason($xpLedger, $quests.season))),
  );
  const averageText = $derived(
    average === null ? "—" : average.toFixed(1).replace(".", ","),
  );
  const ariaLabel = $derived.by(() => {
    const base = `Jouw Wrapped, schooljaar ${seasonLabel(season)}.`;
    if (loading) return `${base} Je jaar wordt geladen. Open je Wrapped.`;
    if (allHidden)
      return `${base} ${hiddenCards} van ${cards.length} kaarten te openen. Open je Wrapped.`;
    const avg =
      average === null
        ? ""
        : ` Gemiddeld ${average.toFixed(1).replace(".", ",")}.`;
    return `${base} ${visibleCount} zichtbare cijfers.${avg} ${openedCount} van ${cards.length} kaarten open. Level ${level.level}, ${level.title}, ${$quests.xp} XP. Bekijk je Wrapped.`;
  });

  $effect(() => {
    const pid = $personId;
    if (pid === null) return;
    untrack(async () => {
      try {
        grades = await loadCurrentYearGrades(pid);
      } catch (e) {
        console.warn("WrappedCard: cijfers laden mislukt", e);
      } finally {
        loading = false;
      }
    });
  });
</script>

<button
  type="button"
  class="wrapped"
  class:lite={fxLite}
  onclick={onopen}
  aria-label={ariaLabel}
  aria-busy={loading}
>
  <span class="backdrop" aria-hidden="true">
    <span class="aurora a"></span>
    <span class="aurora b"></span>
    <span class="aurora c"></span>
    <span class="shimmer"></span>
    <span class="spark s1"></span>
    <span class="spark s2"></span>
    <span class="spark s3"></span>
    <span class="spark s4"></span>
    <span class="spark s5"></span>
  </span>

  <span class="content">
    <span class="eyebrow">
      <span class="eyebrow-label"
        ><Icon name="clapperboard" size={14} /> Jouw Wrapped</span
      >
      <span class="season">{seasonLabel(season)}</span>
    </span>

    <span class="headline">
      Jouw jaar in <span class="accent">kaarten</span>.
    </span>

    {#if allHidden}
      <span class="hidden-note">
        <Icon name="gift" size={15} />
        Nog {hiddenCards} van {cards.length} kaarten te openen.
      </span>
    {:else}
      <span class="stats">
        <span class="stat">
          <span class="stat-value">{loading ? "…" : averageText}</span>
          <span class="stat-label">gemiddeld</span>
        </span>
        <span class="stat">
          <span class="stat-value">{loading ? "…" : visibleCount}</span>
          <span class="stat-label">zichtbare cijfers</span>
        </span>
        <span class="stat">
          <span class="stat-value"
            >{loading
              ? "…"
              : cards.length > 0
                ? `${openedCount}/${cards.length}`
                : "—"}</span
          >
          <span class="stat-label">kaarten open</span>
        </span>
        <span class="stat">
          <span class="stat-value">{loading ? "…" : level.level}</span>
          <span class="stat-label">{loading ? "level" : level.title}</span>
        </span>
      </span>
    {/if}

    <span class="footer">
      <span class="xp">{$quests.xp} XP dit seizoen</span>
      <span class="cta">
        Bekijk je Wrapped
        <span class="cta-arrow" aria-hidden="true">→</span>
      </span>
    </span>
  </span>
</button>

<style>
  .wrapped {
    position: relative;
    isolation: isolate;
    display: block;
    width: 100%;
    overflow: hidden;
    contain: layout paint style;
    padding: clamp(1.1rem, 3.5vw, 1.75rem);
    text-align: left;
    font-family: inherit;
    color: white;
    cursor: pointer;
    border: 1px solid rgb(255 255 255 / 0.14);
    border-radius: 1.75rem;
    background:
      radial-gradient(
        120% 140% at 100% -10%,
        rgb(244 114 182 / 0.5),
        transparent 55%
      ),
      radial-gradient(
        90% 110% at -15% 15%,
        rgb(34 211 238 / 0.26),
        transparent 60%
      ),
      radial-gradient(
        100% 120% at 50% 125%,
        rgb(168 85 247 / 0.55),
        transparent 65%
      ),
      linear-gradient(145deg, #1e1b4b 0%, #3b0764 48%, #0f172a 100%);
    box-shadow:
      0 30px 70px -32px rgb(168 85 247 / 0.75),
      inset 0 1px 0 rgb(255 255 255 / 0.16);
    transition:
      transform 0.2s ease,
      box-shadow 0.2s ease;
  }
  .wrapped::after {
    content: "";
    position: absolute;
    inset: 0;
    z-index: 2;
    border-radius: inherit;
    padding: 1px;
    background: linear-gradient(
      140deg,
      rgb(255 255 255 / 0.35),
      transparent 35%,
      rgb(244 114 182 / 0.35)
    );
    -webkit-mask:
      linear-gradient(#000 0 0) content-box,
      linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask:
      linear-gradient(#000 0 0) content-box,
      linear-gradient(#000 0 0);
    mask-composite: exclude;
    pointer-events: none;
  }
  .wrapped:hover {
    transform: translateY(-1px);
    box-shadow:
      0 36px 80px -30px rgb(168 85 247 / 0.85),
      inset 0 1px 0 rgb(255 255 255 / 0.2);
  }
  .wrapped:active {
    transform: scale(0.988);
  }
  .wrapped:focus-visible {
    outline: 2px solid #f0abfc;
    outline-offset: 3px;
  }
  .backdrop {
    position: absolute;
    inset: 0;
    z-index: 0;
    overflow: hidden;
    pointer-events: none;
  }
  .aurora {
    position: absolute;
    border-radius: 9999px;
    opacity: 0.6;
    filter: blur(24px);
    mix-blend-mode: screen;
  }
  .aurora.a {
    top: -8rem;
    right: -4rem;
    width: 17rem;
    height: 17rem;
    background: conic-gradient(from 220deg, #f472b6, #a855f7, #22d3ee, #f472b6);
    animation: drift-a 18s ease-in-out infinite alternate;
  }
  .aurora.b {
    bottom: -6rem;
    left: -5rem;
    width: 13rem;
    height: 13rem;
    background: radial-gradient(circle, rgb(251 191 36 / 0.8), transparent 68%);
    animation: drift-b 22s ease-in-out infinite alternate;
  }
  .aurora.c {
    top: 25%;
    left: 40%;
    width: 11rem;
    height: 11rem;
    background: radial-gradient(
      circle,
      rgb(129 140 248 / 0.7),
      transparent 68%
    );
    animation: drift-a 26s ease-in-out infinite alternate-reverse;
  }
  .shimmer {
    position: absolute;
    inset: -30% -50%;
    background: linear-gradient(
      105deg,
      transparent 40%,
      rgb(255 255 255 / 0.14) 49%,
      transparent 58%
    );
    transform: translateX(-55%);
    animation: sweep 10s ease-in-out infinite;
  }
  .spark {
    position: absolute;
    width: 3px;
    height: 3px;
    border-radius: 9999px;
    background: #fff;
    box-shadow: 0 0 8px 2px rgb(255 255 255 / 0.75);
    animation: twinkle 4.8s ease-in-out infinite;
  }
  .spark.s1 {
    top: 16%;
    right: 18%;
    animation-delay: 0.2s;
  }
  .spark.s2 {
    top: 38%;
    right: 7%;
    width: 2px;
    height: 2px;
    animation-delay: 1.4s;
  }
  .spark.s3 {
    bottom: 24%;
    left: 7%;
    animation-delay: 2.2s;
  }
  .spark.s4 {
    top: 12%;
    left: 32%;
    width: 2px;
    height: 2px;
    animation-delay: 3.1s;
  }
  .spark.s5 {
    bottom: 14%;
    right: 30%;
    width: 2px;
    height: 2px;
    animation-delay: 3.8s;
  }
  .content {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }
  .eyebrow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
    font-size: 0.68rem;
    font-weight: 800;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: rgb(253 242 248 / 0.82);
  }
  .eyebrow-label {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }
  .season {
    padding: 0.28rem 0.55rem;
    border-radius: 9999px;
    border: 1px solid rgb(255 255 255 / 0.14);
    background: rgb(255 255 255 / 0.08);
    font-size: 0.72rem;
    letter-spacing: 0.08em;
    color: #fbcfe8;
    white-space: nowrap;
  }
  .headline {
    max-width: 20ch;
    font-size: clamp(1.35rem, 4.6vw + 0.45rem, 2rem);
    font-weight: 900;
    line-height: 1.03;
    letter-spacing: -0.04em;
    text-wrap: balance;
  }
  .accent {
    background: linear-gradient(90deg, #f9a8d4, #fcd34d 55%, #67e8f9);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.55rem 0.6rem;
    margin-top: 0.1rem;
  }
  .stat {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
    padding: 0.55rem 0.7rem;
    border-radius: 0.9rem;
    background: rgb(255 255 255 / 0.07);
    border: 1px solid rgb(255 255 255 / 0.09);
  }
  .stat-value {
    font-size: clamp(1.15rem, 2.6vw, 1.5rem);
    font-weight: 900;
    line-height: 1;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
  }
  .stat-label {
    font-size: 0.62rem;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: rgb(233 213 255 / 0.62);
  }
  .hidden-note {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.75rem 0.85rem;
    border-radius: 0.95rem;
    border: 1px solid rgb(255 255 255 / 0.1);
    background: rgb(255 255 255 / 0.07);
    font-size: 0.8rem;
    line-height: 1.4;
    color: rgb(253 242 248 / 0.82);
  }
  .footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    flex-wrap: wrap;
    padding-top: 0.7rem;
    border-top: 1px solid rgb(255 255 255 / 0.08);
  }
  .xp {
    font-size: 0.68rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: rgb(233 213 255 / 0.55);
  }
  .cta {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.5rem 0.8rem;
    border-radius: 9999px;
    background: linear-gradient(90deg, #fbcfe8, #fde68a);
    box-shadow: 0 8px 20px -8px rgb(251 207 232 / 0.7);
    color: #1e1b4b;
    font-size: 0.8rem;
    font-weight: 900;
    letter-spacing: -0.01em;
  }
  .cta-arrow {
    transition: transform 0.2s ease;
  }
  .wrapped:hover .cta-arrow {
    transform: translateX(3px);
  }
  @keyframes drift-a {
    to {
      transform: translate3d(-1.5rem, 1rem, 0) scale(1.12);
    }
  }
  @keyframes drift-b {
    to {
      transform: translate3d(1.25rem, -1rem, 0) scale(1.08);
    }
  }
  @keyframes sweep {
    0% {
      transform: translateX(-55%);
    }
    60%,
    100% {
      transform: translateX(55%);
    }
  }
  @keyframes twinkle {
    0%,
    100% {
      opacity: 0.15;
      transform: scale(0.8);
    }
    50% {
      opacity: 0.95;
      transform: scale(1.15);
    }
  }
  @media (min-width: 480px) {
    .stats {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }
  @media (max-width: 360px) {
    .cta {
      padding: 0.45rem 0.65rem;
      font-size: 0.74rem;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .wrapped {
      transition: none;
    }
    .aurora,
    .shimmer,
    .spark {
      animation: none;
    }
    .shimmer {
      opacity: 0.2;
      transform: translateX(0);
    }
    .cta-arrow {
      transition: none;
    }
  }

  /* Lite tier: keep the poster, drop the blurred/blended ambient layers. */
  .wrapped.lite .aurora {
    filter: none;
    mix-blend-mode: normal;
    animation: none;
    opacity: 0.45;
  }
  .wrapped.lite .shimmer,
  .wrapped.lite .spark {
    animation: none;
  }
  .wrapped.lite .shimmer {
    opacity: 0.15;
    transform: translateX(0);
  }
</style>
