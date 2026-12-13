<script lang="ts">
  /**
   * Dev-only gallery for the Material 3 Expressive pass (WP3).
   *
   * Reachable at http://localhost:1420/?gallery while `pnpm dev` runs. It renders
   * before the auth branch so it works without logging in and never touches the
   * API. `+page.svelte` imports this file dynamically behind `import.meta.env.DEV`
   * only, so production builds do not contain it.
   *
   * The switcher mirrors the layout: the same `mode-*` / `motion-*` classes go on
   * <html> and the wrapper repeats `theme-{theme} mode-{mode}` so tokens resolve
   * exactly like they do in the real app.
   */
  import Button from "#lib/components/Button.svelte";
  import BottomNav from "#lib/components/BottomNav.svelte";
  import Card from "#lib/components/Card.svelte";
  import Chip from "#lib/components/Chip.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import LoadingIndicator from "#lib/components/LoadingIndicator.svelte";
  import NextLessonHero from "#lib/components/NextLessonHero.svelte";
  import CrackGesture from "#lib/components/reveal/CrackGesture.svelte";
  import DialGesture from "#lib/components/reveal/DialGesture.svelte";
  import FlickGesture from "#lib/components/reveal/FlickGesture.svelte";
  import ShakeGesture from "#lib/components/reveal/ShakeGesture.svelte";
  import SlotsGesture from "#lib/components/reveal/SlotsGesture.svelte";
  import { gestureProfile } from "#lib/reveal-choreography.ts";
  import type { OpenMode } from "#lib/cards.ts";
  import Switch from "#lib/components/Switch.svelte";
  import { prefersReducedMotion, setMotionMode } from "#lib/motion.ts";
  import type { MotionStyle } from "#lib/stores.ts";
  import type { CalendarEvent } from "#lib/types.ts";

  const MODES = [
    { id: "normal", label: "Normaal" },
    { id: "amoled", label: "AMOLED" },
    { id: "light", label: "Licht" },
  ] as const;

  const THEMES = [
    { id: "violet", label: "Violet" },
    { id: "blue", label: "Blauw" },
    { id: "cyan", label: "Cyaan" },
    { id: "green", label: "Groen" },
    { id: "yellow", label: "Geel" },
    { id: "orange", label: "Oranje" },
    { id: "red", label: "Rood" },
    { id: "pink", label: "Roze" },
    { id: "custom", label: "Eigen" },
  ] as const;

  const MOTIONS: { id: MotionStyle; label: string }[] = [
    { id: "expressief", label: "Expressief" },
    { id: "rustig", label: "Rustig" },
    { id: "uit", label: "Uit" },
  ];

  const BUTTON_VARIANTS = [
    "filled",
    "tonal",
    "outlined",
    "text",
    "elevated",
  ] as const;
  const BUTTON_SIZES = ["sm", "md", "lg"] as const;
  const BUTTON_SHAPES = ["round", "square"] as const;
  const ICON_VARIANTS = ["standard", "filled", "tonal", "outlined"] as const;
  const ICON_SIZES = ["sm", "md", "lg"] as const;
  const CARD_VARIANTS = [
    "elevated",
    "filled",
    "outlined",
    "tonal",
    "tertiary",
  ] as const;
  const CARD_SHAPES = ["md", "lg", "xl", "xl-inc"] as const;
  const CHIP_VARIANTS = ["assist", "filter", "input", "suggestion"] as const;

  let mode = $state<(typeof MODES)[number]["id"]>("normal");
  let theme = $state<string>("violet");
  let motion = $state<MotionStyle>("expressief");
  let customColor = $state("#8b5cf6");

  // The OS "reduce motion" preference always wins, exactly like the layout.
  let reducedMotion = $state(prefersReducedMotion());
  const effectiveMotion: MotionStyle = $derived(reducedMotion ? "uit" : motion);

  $effect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedMotion = mq.matches;
    const onChange = (e: MediaQueryListEvent) => (reducedMotion = e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });

  // Reveal lab (Phase 2): the five new open gestures × rarity tier.
  const REVEAL_MODES: { id: OpenMode; label: string }[] = [
    { id: "shake", label: "Schudden" },
    { id: "dial", label: "Draaien" },
    { id: "slots", label: "Slotmachine" },
    { id: "crack", label: "Kraken" },
    { id: "flick", label: "Vegen" },
  ];
  const REVEAL_TIERS = [0, 1, 2, 3, 4, 5, 6];
  let revealMode = $state<OpenMode>("shake");
  let revealTier = $state(3);
  let revealProgress = $state(0);
  let revealDone = $state(false);
  let revealSession = $state(0);
  const revealPreview = $derived(
    gestureProfile(revealMode, effectiveMotion === "uit"),
  );
  function resetReveal() {
    revealSession++;
    revealProgress = 0;
    revealDone = false;
  }

  let toggleOn = $state(true);
  let toggleOff = $state(false);
  let filterOn = $state(true);
  let selectedButton = $state(true);
  let activeNav = $state("dashboard");

  const navItems = [
    {
      id: "dashboard",
      label: "Home",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`,
    },
    {
      id: "calendar",
      label: "Agenda",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2" ry="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/></svg>`,
    },
    {
      id: "grades",
      label: "Cijfers",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7.105 13.123l2.895-2.123 2.895 2.123 5.105-4.123"/><path d="M3 21h18"/><path d="M3 3v18h18"/></svg>`,
    },
    {
      id: "messages",
      label: "Berichten",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><rect width="20" height="14" x="2" y="5" rx="2"/></svg>`,
    },
    {
      id: "more",
      label: "Meer",
      icon: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>`,
    },
  ];

  // Fake hero events for the four pickNextLesson phases, relative to "now".
  const now = new Date();
  const minutesFromNow = (n: number) => new Date(now.getTime() + n * 60_000);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(8, 30, 0, 0);

  function lesson(
    Id: number,
    start: Date,
    end: Date,
    subject = "Wiskunde",
  ): CalendarEvent {
    return {
      Id,
      Start: start.toISOString(),
      Einde: end.toISOString(),
      LesuurVan: 4,
      LesuurTotMet: 4,
      DuurtHeleDag: false,
      Omschrijving: `${subject} - jan - 214`,
      Lokatie: "214",
      Status: 0,
      Type: 7,
      Subtype: null,
      IsOnlineDeelname: null,
      WeergaveType: null,
      Inhoud: null,
      InfoType: 0,
      Aantekening: null,
      Opmerking: null,
      Afgerond: false,
      HerhaalStatus: null,
      Vakken: [{ Id: 1, Naam: subject }],
      Docenten: [{ Id: 1, Naam: "J. Jansen (JAN)", Docentcode: "JAN" }],
      Lokalen: [{ Naam: "B214" }],
      OpdrachtId: null,
      HeeftBijlagen: false,
      Bijlagen: null,
      Links: null,
      Afwezigheid: null,
      self_url: null,
      merged_absence: null,
    };
  }

  const heroNow = [lesson(1, minutesFromNow(-1), minutesFromNow(49))];
  const heroSoon = [lesson(2, minutesFromNow(10), minutesFromNow(60))];
  const heroLater = [
    lesson(3, tomorrow, new Date(tomorrow.getTime() + 50 * 60_000)),
  ];
  const heroNone: CalendarEvent[] = [];

  // Keep <html> and the wrapper in sync with the switcher, exactly like the
  // layout's background-mode effect does for the real app. `effectiveMotion`
  // (not `motion`) is applied so the OS preference also wins here.
  $effect(() => {
    setMotionMode(effectiveMotion);
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.classList.remove("mode-normal", "mode-amoled", "mode-light");
    root.classList.add(`mode-${mode}`);
    root.classList.toggle("dark", mode !== "light");
    root.style.colorScheme = mode === "light" ? "light" : "dark";
    root.classList.remove("motion-expressief", "motion-rustig", "motion-uit");
    root.classList.add(`motion-${effectiveMotion}`);
  });
</script>

{#snippet sectionTitle(title: string, note: string)}
  <div class="space-y-1">
    <h2 class="text-headline-small-em text-white">{title}</h2>
    <p class="text-body-small text-gray-400">{note}</p>
  </div>
{/snippet}

{#snippet star(size: "sm" | "md" | "lg")}
  <svg
    class={size === "sm" ? "h-4 w-4" : "h-5 w-5"}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      d="m12 3 2.7 5.5 6 .9-4.35 4.24 1.03 6-5.38-2.83L6.62 19.6l1.03-6L3.3 9.4l6-.9Z"
    />
  </svg>
{/snippet}

<div
  class="min-h-[100dvh] w-full bg-surface-950 pb-16 theme-{theme} mode-{mode}"
  style="--custom-primary: {customColor}"
>
  <header class="border-b border-surface-800/60 px-4 py-5">
    <div class="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <div class="space-y-1">
        <h1 class="text-title-large-em text-white">
          M3 Expressive — ontwikkelgallery
        </h1>
        <p class="text-body-small text-gray-400">
          Deze pagina bestaat alleen in de ontwikkelversie. Hij werkt zonder
          inloggen, doet geen API-aanroepen en wordt niet in de productiebuild
          opgenomen.
        </p>
      </div>

      <div class="flex flex-col gap-2">
        <div
          class="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Achtergrondmodus"
        >
          <span class="w-16 shrink-0 text-label-small text-gray-500">Modus</span
          >
          {#each MODES as option (option.id)}
            <Chip
              variant="filter"
              selected={mode === option.id}
              onclick={() => (mode = option.id)}
              class="min-h-[48px]">{option.label}</Chip
            >
          {/each}
        </div>

        <div
          class="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Thema"
        >
          <span class="w-16 shrink-0 text-label-small text-gray-500">Thema</span
          >
          {#each THEMES as option (option.id)}
            <Chip
              variant="filter"
              selected={theme === option.id}
              onclick={() => (theme = option.id)}
              class="min-h-[48px]">{option.label}</Chip
            >
          {/each}
          <label class="flex items-center gap-2 text-label-small text-gray-500">
            Eigen kleur
            <input
              type="color"
              bind:value={customColor}
              aria-label="Eigen themakleur"
              class="h-12 w-12 cursor-pointer rounded-m3-sm border border-surface-700/60 bg-transparent p-1"
            />
          </label>
        </div>

        <div
          class="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Animaties"
        >
          <span class="w-16 shrink-0 text-label-small text-gray-500"
            >Beweging</span
          >
          {#each MOTIONS as option (option.id)}
            <Chip
              variant="filter"
              selected={effectiveMotion === option.id}
              disabled={reducedMotion}
              onclick={() => (motion = option.id)}
              class="min-h-[48px]">{option.label}</Chip
            >
          {/each}
        </div>
        {#if reducedMotion}
          <p class="text-label-small text-gray-400" role="status">
            Je systeem vraagt om minder beweging; beweging staat daarom op Uit.
          </p>
        {/if}
      </div>
    </div>
  </header>

  <div class="mx-auto w-full max-w-5xl space-y-10 px-4 py-8">
    <!-- Buttons -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Knoppen",
        "Elke variant × maat × vorm. Houd ingedrukt voor de veer-animatie (schaalt naar 0.97 en wordt vierkanter).",
      )}
      {#each BUTTON_VARIANTS as variant (variant)}
        <div
          class="space-y-2 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-3"
        >
          <h3 class="text-label-large text-gray-300">{variant}</h3>
          {#each BUTTON_SIZES as size (size)}
            <div class="flex flex-wrap items-center gap-2">
              {#each BUTTON_SHAPES as shape (shape)}
                <Button {variant} {size} {shape}>
                  {variant} · {size} · {shape}
                </Button>
              {/each}
            </div>
          {/each}
        </div>
      {/each}
      <div
        class="flex flex-wrap items-center gap-2 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-3"
      >
        <Button variant="filled" disabled>Uitgeschakeld</Button>
        <Button variant="outlined" disabled>Uitgeschakeld</Button>
        <Button
          variant="filled"
          selected={selectedButton}
          onclick={() => (selectedButton = !selectedButton)}
        >
          {selectedButton ? "Geselecteerd" : "Niet geselecteerd"}
        </Button>
        <Button variant="tonal" selected={false}>Niet geselecteerd</Button>
      </div>
    </section>

    <!-- Icon buttons -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Icoonknoppen",
        "Varianten en maten. sm en md hebben een onzichtbaar 48×48 raakvlak; selected wordt een squircle.",
      )}
      {#each ICON_VARIANTS as variant (variant)}
        <div
          class="flex flex-wrap items-center gap-4 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-3"
        >
          <span class="w-20 shrink-0 text-label-large text-gray-300"
            >{variant}</span
          >
          {#each ICON_SIZES as size (size)}
            <IconButton {variant} {size} aria-label="{variant} {size}">
              {@render star(size)}
            </IconButton>
          {/each}
          <IconButton
            {variant}
            selected={true}
            aria-label="{variant} geselecteerd"
          >
            {@render star("md")}
          </IconButton>
          <IconButton {variant} disabled aria-label="{variant} uitgeschakeld">
            {@render star("md")}
          </IconButton>
        </div>
      {/each}
    </section>

    <!-- Switches -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Schakelaars",
        "Aan, uit en uitgeschakeld. De knop groeit tijdens het indrukken.",
      )}
      <div
        class="flex flex-wrap items-start gap-8 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-4"
      >
        <div class="flex flex-col items-center gap-2">
          <Switch
            checked={toggleOn}
            onCheckedChange={(value) => (toggleOn = value)}
            ariaLabel="Voorbeeld aan"
          />
          <span class="text-label-small text-gray-500">Aan</span>
        </div>
        <div class="flex flex-col items-center gap-2">
          <Switch
            checked={toggleOff}
            onCheckedChange={(value) => (toggleOff = value)}
            ariaLabel="Voorbeeld uit"
          />
          <span class="text-label-small text-gray-500">Uit</span>
        </div>
        <div class="flex flex-col items-center gap-2">
          <Switch checked={true} disabled ariaLabel="Uitgeschakeld voorbeeld" />
          <span class="text-label-small text-gray-500">Uitgeschakeld</span>
        </div>
      </div>
    </section>

    <!-- Chips -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Chips",
        "De vier M3-varianten, elk met en zonder selectie. Alleen de filter-variant heeft een echte geselecteerde staat (met vinkje); bij de andere varianten is dat verschil daarom bewust niet zichtbaar.",
      )}
      <div
        class="flex flex-col gap-3 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-4"
      >
        {#each CHIP_VARIANTS as variant (variant)}
          <div class="flex flex-wrap items-center gap-2">
            <span class="w-24 shrink-0 text-label-small text-gray-500"
              >{variant}</span
            >
            <Chip {variant}>Niet geselecteerd</Chip>
            {#if variant === "filter"}
              <Chip
                {variant}
                selected={filterOn}
                onclick={() => (filterOn = !filterOn)}
              >
                {filterOn ? "Geselecteerd" : "Niet geselecteerd"}
              </Chip>
            {:else}
              <Chip {variant} selected={true}>Geselecteerd</Chip>
            {/if}
            <Chip {variant} disabled>Uitgeschakeld</Chip>
          </div>
        {/each}
      </div>
    </section>

    <!-- Cards -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Kaarten",
        "Alle varianten, inclusief de nieuwe tonal- en tertiary-containers, plus de vormschaal.",
      )}
      <div class="grid gap-3 sm:grid-cols-2">
        {#each CARD_VARIANTS as variant (variant)}
          <Card {variant}>
            <p class="text-title-medium">{variant}</p>
            <p class="text-body-small opacity-80">
              Voorbeeldinhoud met een korte regel tekst.
            </p>
          </Card>
        {/each}
      </div>
      <div class="flex flex-wrap gap-3">
        {#each CARD_SHAPES as shape (shape)}
          <Card variant="filled" {shape} class="min-w-[140px] flex-1">
            <p class="text-label-large">{shape}</p>
          </Card>
        {/each}
      </div>
    </section>

    <!-- Loading -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Laden",
        "De morphing loader in drie maten. Stopt bij 'uit' en bij minder beweging.",
      )}
      <div
        class="flex flex-wrap items-center gap-8 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-4"
      >
        <div class="flex flex-col items-center gap-2">
          <LoadingIndicator size={24} />
          <span class="text-label-small text-gray-500">24</span>
        </div>
        <div class="flex flex-col items-center gap-2">
          <LoadingIndicator size={48} />
          <span class="text-label-small text-gray-500">48</span>
        </div>
        <div class="flex flex-col items-center gap-2">
          <LoadingIndicator size={72} label="Groter voorbeeld" />
          <span class="text-label-small text-gray-500">72</span>
        </div>
      </div>
    </section>

    <!-- Next lesson hero -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Volgende les",
        "De hero met nepagenda's voor de vier standen: nu, snel, later en geen lessen. Datums zijn relatief aan nu.",
      )}
      <div class="space-y-4">
        <div class="space-y-1">
          <p class="text-label-small text-gray-500">Nu — net begonnen</p>
          <NextLessonHero events={heroNow} />
        </div>
        <div class="space-y-1">
          <p class="text-label-small text-gray-500">Snel — over 10 minuten</p>
          <NextLessonHero events={heroSoon} />
        </div>
        <div class="space-y-1">
          <p class="text-label-small text-gray-500">Later — morgen</p>
          <NextLessonHero events={heroLater} />
        </div>
        <div class="space-y-1">
          <p class="text-label-small text-gray-500">Geen lessen</p>
          <NextLessonHero events={heroNone} />
        </div>
      </div>
    </section>

    <!-- Reveal lab -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Openkaarten-lab",
        "De vijf nieuwe openingsgebaren (fase 2) per zeldzaamheidstier. Elk gebaar heeft dezelfde knop-fallback (tikken, vasthouden of Enter) en respecteert de bewegingsstand hierboven. Tier is alleen kleur/intensiteit — hij verandert nooit zeldzaamheid of XP.",
      )}
      <div class="space-y-3 rounded-m3-lg border border-surface-800/60 bg-surface-900/40 p-4">
        <div
          class="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Openmodus"
        >
          <span class="w-16 shrink-0 text-label-small text-gray-500">Modus</span>
          {#each REVEAL_MODES as option (option.id)}
            <Chip
              variant="filter"
              selected={revealMode === option.id}
              onclick={() => {
                revealMode = option.id;
                resetReveal();
              }}
              class="min-h-[48px]">{option.label}</Chip
            >
          {/each}
        </div>
        <div
          class="flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Zeldzaamheidstier"
        >
          <span class="w-16 shrink-0 text-label-small text-gray-500">Tier</span>
          {#each REVEAL_TIERS as tier (tier)}
            <Chip
              variant="filter"
              selected={revealTier === tier}
              onclick={() => (revealTier = tier)}
              class="min-h-[48px]">{tier}</Chip
            >
          {/each}
        </div>

        <div class="flex flex-col items-center gap-3 py-2">
          {#key `${revealMode}-${revealSession}`}
            {#if revealMode === "shake"}
              <ShakeGesture
                tier={revealTier}
                reducedMotion={effectiveMotion === "uit"}
                onProgress={(p) => (revealProgress = p)}
                onDone={() => (revealDone = true)}
              />
            {:else if revealMode === "dial"}
              <DialGesture
                tier={revealTier}
                reducedMotion={effectiveMotion === "uit"}
                onProgress={(p) => (revealProgress = p)}
                onDone={() => (revealDone = true)}
              />
            {:else if revealMode === "slots"}
              <SlotsGesture
                tier={revealTier}
                reducedMotion={effectiveMotion === "uit"}
                onProgress={(p) => (revealProgress = p)}
                onDone={() => (revealDone = true)}
              />
            {:else if revealMode === "crack"}
              <CrackGesture
                tier={revealTier}
                reducedMotion={effectiveMotion === "uit"}
                onProgress={(p) => (revealProgress = p)}
                onDone={() => (revealDone = true)}
              />
            {:else}
              <FlickGesture
                tier={revealTier}
                reducedMotion={effectiveMotion === "uit"}
                onProgress={(p) => (revealProgress = p)}
                onDone={() => (revealDone = true)}
              />
            {/if}
          {/key}
        </div>

        <p class="text-center text-label-small text-gray-400" role="status">
          Voortgang: {Math.round(revealProgress * 100)}% — {revealDone
            ? "klaar!"
            : "nog niet klaar"}
          · duur {revealPreview.durationMs} ms · aanloop {revealPreview
            .anticipationMs} ms · shown na {revealPreview.shownAtMs} ms
          {#if revealPreview.reducedMotion}
            · minder beweging: alleen fade → shown
          {/if}
        </p>
        <div class="flex justify-center">
          <Button variant="tonal" onclick={resetReveal}>Opnieuw</Button>
        </div>
      </div>
    </section>

    <!-- Bottom navigation -->
    <section class="space-y-3">
      {@render sectionTitle(
        "Onderste navigatie",
        "De echte BottomNav in een transform-box, zodat de fixed balk binnen het kader blijft. Tik op een item om de veer-indicator te zien.",
      )}
      <div
        class="relative -mx-4 h-[120px] overflow-hidden rounded-none border border-x-0 border-surface-800/60 bg-surface-900 sm:mx-0 sm:rounded-m3-lg sm:border"
        style="transform: translateZ(0)"
      >
        <BottomNav
          items={navItems}
          isActive={(id) => activeNav === id}
          onselect={(id) => (activeNav = id)}
          class="gallery-bottom-nav"
        />
      </div>
      <p class="text-label-small text-gray-500">
        Actief: {activeNav}
      </p>
    </section>
  </div>
</div>

<style>
  /* The real bar is `md:hidden`; inside the gallery frame it must stay visible
     on desktop too so both viewports can be checked. */
  :global(.gallery-bottom-nav) {
    display: block !important;
  }
</style>
