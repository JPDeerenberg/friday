<script lang="ts">
  /**
   * Home-screen absence counters for the current school year. Loads on its own
   * (the dashboard loader never waits for it) and shares the Afwezigheid page's
   * cache keys, so opening that page or this card costs one Magister call.
   */
  import { untrack } from "svelte";
  import Icon from "#lib/components/Icon.svelte";
  import { effectsTier } from "#lib/effects-tier.ts";
  import { personId } from "#lib/stores.ts";
  import { formatDate, getAbsences, getSchoolyears } from "#lib/api.ts";
  import { localDateKey } from "#lib/local-date.ts";
  import { cacheGet, cacheRefresh } from "#lib/cache.ts";
  import { currentSchoolyear, schoolyearLabel } from "#lib/schoolyears.ts";
  import { summarizeAbsences, type AbsenceStats } from "#lib/absence-stats.ts";

  const ABSENCE_TTL_MS = 5 * 60 * 1000;
  const SCHOOLYEAR_TTL_MS = 30 * 60 * 1000;

  let stats = $state<AbsenceStats | null>(null);
  let yearLabel = $state<string | null>(null);
  let loading = $state(true);
  let failed = $state(false);
  // Ignore the answer of a load that a newer retry has overtaken.
  let loadToken = 0;
  const fxLite = $derived($effectsTier !== "full");

  $effect(() => {
    const pid = $personId;
    if (pid === null) return;
    untrack(() => load(pid, false));
  });

  async function load(pid: number, force: boolean) {
    const token = ++loadToken;
    loading = true;
    failed = false;
    stats = null;
    yearLabel = null;
    try {
      // Same key as the Afwezigheid page: school years rarely change within a
      // session, and Magister only returns the current enrolment without a range.
      const years = await cacheGet(
        `afwezigheid_schoolyears_all_${pid}`,
        () => getSchoolyears(pid, "2013-01-01", formatDate(new Date())),
        SCHOOLYEAR_TTL_MS,
      );
      const year = currentSchoolyear(years);

      let van: string;
      let tot: string;
      let label: string | null;
      if (year) {
        van = year.begin.split("T")[0];
        tot = year.einde.split("T")[0];
        label = schoolyearLabel(year);
      } else {
        // No enrolment found: fall back to the last 12 months rather than
        // showing nothing, and say so in the header.
        const now = new Date();
        const start = new Date(now);
        start.setFullYear(now.getFullYear() - 1);
        van = localDateKey(start);
        tot = localDateKey(now);
        label = "Laatste 12 maanden";
      }

      const key = `afwezigheid_${pid}_${van}_${tot}`;
      const fetcher = () => getAbsences(pid, van, tot);
      const absences = force
        ? await cacheRefresh(key, fetcher, ABSENCE_TTL_MS)
        : await cacheGet(key, fetcher, ABSENCE_TTL_MS);
      if (token !== loadToken) return;
      stats = summarizeAbsences(absences);
      yearLabel = label;
    } catch (e) {
      if (token !== loadToken) return;
      console.warn("AbsenceStatsCard: verzuim laden mislukt", e);
      failed = true;
    } finally {
      if (token === loadToken) loading = false;
    }
  }

  function retry() {
    if ($personId !== null) void load($personId, true);
  }
</script>

<section class="card" class:lite={fxLite} aria-labelledby="absence-stats-title">
  <div class="head">
    <div class="titles">
      <p class="eyebrow"><Icon name="calendar" size={13} /> Schooljaar</p>
      <h2 id="absence-stats-title">Verzuim dit schooljaar</h2>
    </div>
    {#if yearLabel}
      <span class="year">{yearLabel}</span>
    {/if}
  </div>

  {#if loading}
    <div class="skeleton" aria-hidden="true">
      <div class="sk-feature"></div>
      <div class="sk-grid"><i></i><i></i><i></i><i></i></div>
    </div>
    <span class="sr-only" role="status">Verzuim wordt geladen…</span>
  {:else if failed || !stats}
    <div class="fallback">
      <p>Verzuim kon niet geladen worden.</p>
      <button type="button" onclick={retry}>Opnieuw proberen</button>
    </div>
  {:else}
    <div class="body">
      <div class="feature">
        <span class="feature-icon" aria-hidden="true"
          ><Icon name="notebook" size={19} /></span
        >
        <span class="feature-number tabular-nums"
          >{stats.homeworkForgotten}</span
        >
        <span class="feature-label">Huiswerk vergeten</span>
      </div>

      <div class="tiles">
        <div class="tile">
          <span class="tile-number tabular-nums">{stats.total}</span>
          <span class="tile-label">Totaal</span>
        </div>
        <div class="tile" class:warning={stats.late > 0}>
          <span class="tile-number tabular-nums">{stats.late}</span>
          <span class="tile-label">Te laat</span>
        </div>
        <div class="tile" class:info={stats.sick > 0}>
          <span class="tile-number tabular-nums">{stats.sick}</span>
          <span class="tile-label">Ziek</span>
        </div>
        <div class="tile" class:danger={stats.unexcused > 0}>
          <span class="tile-number tabular-nums">{stats.unexcused}</span>
          <span class="tile-label">Ongeoorloofd</span>
        </div>
      </div>
    </div>

    <div class="foot">
      <span class="books">
        <Icon name="book" size={13} /> Boeken vergeten:
        <b class="tabular-nums">{stats.forgottenBooks}</b>
      </span>
      {#if stats.total === 0}
        <span class="clean">
          <Icon name="check-circle" size={13} /> Geen verzuim geregistreerd.
        </span>
      {/if}
    </div>
  {/if}
</section>

<style>
  .card {
    position: relative;
    overflow: hidden;
    isolation: isolate;
    contain: layout paint style;
    color: white;
    border-radius: 1.5rem;
    padding: clamp(1.1rem, 3.5vw, 1.5rem);
    background:
      radial-gradient(
        70% 90% at 100% 0%,
        rgb(56 189 248 / 0.07),
        transparent 65%
      ),
      color-mix(in oklch, var(--color-surface-900), transparent 40%);
    backdrop-filter: blur(40px) saturate(180%);
    -webkit-backdrop-filter: blur(40px) saturate(180%);
    border: 1px solid color-mix(in oklch, white, transparent 94%);
    box-shadow:
      0 30px 60px -12px rgb(0 0 0 / 0.6),
      inset 0 1px 1px rgb(255 255 255 / 0.05);
  }
  .head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
  }
  .titles {
    min-width: 0;
  }
  .eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.66rem;
    font-weight: 800;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: rgb(148 163 184);
  }
  h2 {
    margin-top: 0.2rem;
    font-size: clamp(1.05rem, 3vw, 1.3rem);
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  .year {
    flex: none;
    font-size: 0.68rem;
    font-weight: 700;
    color: rgb(196 181 253);
    background: rgb(168 85 247 / 0.12);
    border: 1px solid rgb(168 85 247 / 0.22);
    padding: 0.3rem 0.6rem;
    border-radius: 9999px;
    white-space: nowrap;
  }
  .body {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.6rem;
    margin-top: 0.9rem;
  }
  .feature {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 0.1rem;
    min-width: 0;
    padding: 0.85rem 1rem;
    border-radius: 1.1rem;
    background: linear-gradient(
      145deg,
      rgb(168 85 247 / 0.16),
      rgb(99 102 241 / 0.06)
    );
    border: 1px solid rgb(168 85 247 / 0.2);
  }
  .feature-icon {
    display: inline-flex;
    color: rgb(216 180 254 / 0.85);
  }
  .feature-number {
    font-size: clamp(2.3rem, 8vw, 3rem);
    font-weight: 900;
    line-height: 0.95;
    letter-spacing: -0.04em;
    color: #e9d5ff;
  }
  .feature-label {
    font-size: 0.76rem;
    font-weight: 800;
    color: rgb(216 180 254);
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.55rem;
    min-width: 0;
  }
  .tile {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    min-width: 0;
    padding: 0.7rem 0.8rem;
    border-radius: 1rem;
    background: color-mix(in oklch, white, transparent 95%);
    border: 1px solid color-mix(in oklch, white, transparent 92%);
  }
  .tile-number {
    font-size: clamp(1.3rem, 4vw, 1.7rem);
    font-weight: 900;
    line-height: 1;
    letter-spacing: -0.02em;
    color: rgb(226 232 240);
  }
  .tile-label {
    font-size: 0.64rem;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: rgb(148 163 184);
    line-height: 1.2;
  }
  .tile.warning .tile-number {
    color: rgb(251 191 36);
  }
  .tile.info .tile-number {
    color: rgb(125 211 252);
  }
  .tile.danger .tile-number {
    color: rgb(248 113 113);
  }
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin-top: 0.8rem;
    padding-top: 0.7rem;
    border-top: 1px solid color-mix(in oklch, white, transparent 92%);
    font-size: 0.72rem;
    color: rgb(148 163 184);
  }
  .books {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }
  .books b {
    color: rgb(226 232 240);
    font-weight: 800;
  }
  .clean {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    color: rgb(110 231 183);
  }
  .fallback {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
    margin-top: 0.9rem;
    padding: 0.8rem 0.95rem;
    border-radius: 1rem;
    background: color-mix(in oklch, white, transparent 95%);
    border: 1px solid color-mix(in oklch, white, transparent 92%);
    font-size: 0.82rem;
    color: rgb(203 213 225);
  }
  .fallback button {
    flex: none;
    padding: 0.38rem 0.75rem;
    border-radius: 9999px;
    border: 1px solid rgb(168 85 247 / 0.32);
    background: rgb(168 85 247 / 0.16);
    color: #e9d5ff;
    font-size: 0.72rem;
    font-weight: 800;
    cursor: pointer;
    transition: background 0.15s ease;
  }
  .fallback button:hover {
    background: rgb(168 85 247 / 0.26);
  }
  .skeleton {
    display: grid;
    gap: 0.6rem;
    margin-top: 0.9rem;
  }
  .sk-feature,
  .sk-grid i {
    background: color-mix(in oklch, white, transparent 94%);
    animation: pulse 1.6s ease-in-out infinite;
  }
  .sk-feature {
    height: 6.2rem;
    border-radius: 1.1rem;
  }
  .sk-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.55rem;
  }
  .sk-grid i {
    display: block;
    height: 3.5rem;
    border-radius: 1rem;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  @keyframes pulse {
    50% {
      opacity: 0.55;
    }
  }
  @media (min-width: 640px) {
    .body,
    .skeleton {
      grid-template-columns: minmax(11rem, 0.9fr) minmax(0, 2fr);
      align-items: stretch;
    }
  }
  @media (min-width: 900px) {
    .tiles,
    .sk-grid {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .sk-feature,
    .sk-grid i {
      animation: none;
    }
    .fallback button {
      transition: none;
    }
  }
  /* Lite tier: 40px backdrop blur is the most expensive paint in this card. */
  .card.lite {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background:
      radial-gradient(
        70% 90% at 100% 0%,
        rgb(56 189 248 / 0.07),
        transparent 65%
      ),
      color-mix(in oklch, var(--color-surface-900), transparent 12%);
  }
  .card.lite .sk-feature,
  .card.lite .sk-grid i {
    animation: none;
  }
</style>
