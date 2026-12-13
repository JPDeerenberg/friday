<script lang="ts">
  import { personId, resumedAt } from "#lib/stores.ts";
  import { get } from "svelte/store";
  import { getLeermiddelen, getLeermiddelLaunchUrl } from "#lib/api.ts";
  import { cacheGet, cacheRefresh } from "#lib/cache.ts";
  import { openUrl } from "@tauri-apps/plugin-opener";
  import { onMount, untrack } from "svelte";
  import { fade, fly } from "svelte/transition";
  import Button from "#lib/components/Button.svelte";
  import IconButton from "#lib/components/IconButton.svelte";
  import AuthedImg from "#lib/components/AuthedImg.svelte";

  let leermiddelen = $state<any[]>([]);
  let loading = $state(true);
  let searchQuery = $state("");
  let error = $state<string | null>(null);
  // Per-card launch state, keyed by material Id. One card resolving a launch
  // URL must not put a spinner on another card after filtering/reordering.
  let opening = $state<Record<string, boolean>>({});
  let openErrors = $state<Record<string, string | null>>({});

  onMount(async () => {
    await loadData();
  });

  // Foreground resume: force-refresh leermiddelen on resume
  let resumedSeen = false;
  $effect(() => {
    const r = $resumedAt;
    if (!resumedSeen) {
      resumedSeen = true;
      return;
    }
    if (get(personId) !== null) untrack(() => loadData(true));
  });

  async function loadData(force = false) {
    console.info(
      `[Leermiddelen] loadData triggered: ${force ? "resume/manual" : "mount"}`,
    );
    const pid = get(personId);
    if (!pid) return;
    if (leermiddelen.length === 0) loading = true;
    error = null;
    try {
      leermiddelen = force
        ? await cacheRefresh(
            `leermiddelen_${pid}`,
            () => getLeermiddelen(pid),
            5 * 60 * 1000,
          )
        : await cacheGet(
            `leermiddelen_${pid}`,
            () => getLeermiddelen(pid),
            5 * 60 * 1000,
          );
    } catch (e) {
      console.error("Error loading leermiddelen:", e);
      error = "Kon leermiddelen niet laden.";
    } finally {
      loading = false;
    }
  }

  const filteredMaterials = $derived(() => {
    return leermiddelen.filter(
      (m) =>
        (m.Titel ?? "").toLowerCase().includes(searchQuery.toLowerCase()) ||
        (m.Vak?.Omschrijving || "")
          .toLowerCase()
          .includes(searchQuery.toLowerCase()),
    );
  });

  function getStatusColor(status: number) {
    if (status === 1)
      return "text-emerald-400 bg-emerald-400/10 border-emerald-400/20";
    return "text-gray-500 bg-gray-400/5 border-white/5";
  }

  /** The only link that actually opens the material. */
  function contentHref(material: any): string | null {
    const link = (material?.Links ?? []).find(
      (l: any) => l?.Rel === "content" && l?.Href,
    );
    return link ? String(link.Href) : null;
  }

  function materialKey(material: any, index: number): string {
    return String(material?.Id ?? material?.EAN ?? material?.Titel ?? index);
  }

  function materialLabel(material: any): string {
    const title = material?.Titel ?? "leermiddel";
    const subject = material?.Vak?.Omschrijving;
    return subject ? `${title} — ${subject}` : title;
  }

  async function handleOpen(href: string, key: string) {
    if (opening[key]) return;
    opening[key] = true;
    openErrors[key] = null;
    try {
      const launchUrl = await getLeermiddelLaunchUrl(href);
      // Tauri shell opener doesn't exist on web — plain tab instead.
      if (typeof window !== "undefined" && (window as any).__TAURI__) {
        await openUrl(launchUrl);
      } else {
        window.open(launchUrl, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      console.error("Failed to open leermiddel:", e);
      openErrors[key] = "Kon leermiddel niet openen. Probeer het opnieuw.";
    } finally {
      delete opening[key];
    }
  }
</script>

<div class="flex flex-col bg-surface-950 h-full min-h-0">
  <!-- Header -->
  <header
    class="sticky top-0 z-20 border-b border-surface-800/50 bg-surface-950/95 backdrop-blur px-4 py-4"
  >
    <div class="max-w-5xl mx-auto w-full space-y-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-3">
          <h1 class="text-title-large text-gray-100 shrink-0">Leermiddelen</h1>
          <IconButton
            onclick={() => loadData(true)}
            class="hover:rotate-180 duration-700"
            aria-label="Vernieuwen"
          >
            <svg
              class="w-5 h-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              ><path
                d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"
              /><path d="M21 3v5h-5" /></svg
            >
          </IconButton>
        </div>
      </div>

      <div class="relative group">
        <input
          type="text"
          placeholder="Zoeken in boeken..."
          bind:value={searchQuery}
          class="w-full bg-surface-900 border border-white/5 rounded-m3-full px-5 py-3 pl-11 text-body-large text-gray-100 placeholder-gray-600 focus:outline-none focus:border-emerald-500/50 transition-all shadow-lg"
        />
        <svg
          class="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500 group-focus-within:text-emerald-500 transition-colors"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="3"
          stroke-linecap="round"
          stroke-linejoin="round"
          ><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></svg
        >
      </div>
    </div>
  </header>

  <main
    class="flex-1 min-h-0 bg-[radial-gradient(circle_at_top_right,rgba(16,185,129,0.02),transparent_40%)] pb-20 overflow-y-auto"
  >
    <div class="max-w-7xl mx-auto p-5 lg:p-10">
      {#if loading && !leermiddelen.length}
        <div class="flex flex-col items-center justify-center py-40 gap-4">
          <div
            class="w-10 h-10 border-4 border-emerald-500/20 border-t-emerald-500 rounded-full animate-spin"
          ></div>
          <p class="text-label-medium text-gray-600 animate-pulse">
            Catalogus ophalen...
          </p>
        </div>
      {:else if error && !leermiddelen.length}
        <div
          class="glass rounded-m3-md p-16 text-center space-y-6 border-red-500/10 bg-red-500/[0.02] shadow-2xl mx-auto max-w-lg"
        >
          <div
            class="w-20 h-20 bg-red-500/10 rounded-m3-md flex items-center justify-center mx-auto text-red-500 border border-red-500/20 shadow-inner"
          >
            <svg
              class="w-10 h-10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              ><path
                d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"
              /><line x1="12" x2="12" y1="9" y2="13" /><line
                x1="12"
                x2="12.01"
                y1="17"
                y2="17"
              /></svg
            >
          </div>
          <div class="space-y-1">
            <h3 class="text-headline-small text-white">Inladen mislukt</h3>
            <p class="text-gray-500 text-body-medium leading-relaxed">
              {error}
            </p>
          </div>
          <Button variant="tonal" onclick={() => loadData(true)} class="w-full">
            Herhalen
          </Button>
        </div>
      {:else if filteredMaterials().length === 0}
        <div
          in:fade
          class="glass rounded-m3-md p-24 text-center space-y-4 border-white/5 shadow-2xl flex flex-col items-center"
        >
          <svg
            class="w-16 h-16 text-gray-800 mb-2"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            ><path
              d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20M4 19.5A2.5 2.5 0 0 0 6.5 22H20M4 19.5V5A2.5 2.5 0 0 1 6.5 2.5H20v11H6.5A2.5 2.5 0 0 0 4 16v3.5z"
            /></svg
          >
          <h3 class="text-headline-small text-gray-400">Geen resultaten</h3>
          <p class="text-gray-700 text-body-medium">Pas je filter aan</p>
        </div>
      {:else}
        <div
          class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-6 md:gap-10"
        >
          {#each filteredMaterials() as material, i}
            {@const href = contentHref(material)}
            {@const key = materialKey(material, i)}
            {@const busy = opening[key] === true}
            <div
              in:fly={{ y: 20, delay: i * 40 }}
              class="flex min-w-0 h-full flex-col"
            >
              <!-- One button for the whole card: a single tap/keyboard target
                   with no nested interactive elements, so the inner action
                   can never double-fire. -->
              <button
                type="button"
                class="material-card group flex h-full w-full flex-col rounded-m3-lg text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-surface-950 disabled:cursor-not-allowed"
                disabled={!href || busy}
                aria-busy={busy}
                aria-label={href
                  ? `${busy ? "Bezig met openen" : "Open"} ${materialLabel(material)}`
                  : `Geen link beschikbaar voor ${materialLabel(material)}`}
                onclick={() => {
                  if (href) handleOpen(href, key);
                }}
              >
                <!-- Book Cover Container -->
                <span
                  class="material-cover relative mb-5 block aspect-[3/4.2] w-full overflow-hidden rounded-m3-lg border border-white/5 shadow-2xl transition-all duration-700 group-hover:-translate-y-4 group-hover:scale-[1.04] group-hover:shadow-[0_40px_70px_-20px_rgba(0,0,0,0.8)]"
                >
                  {#if material.PreviewImageUrl}
                    <AuthedImg
                      src={material.PreviewImageUrl}
                      alt={material.Titel ?? "Lesmateriaal"}
                      class="w-full h-full object-cover group-hover:brightness-110 transition-all duration-700"
                    >
                      <span
                        class="block h-full w-full bg-gradient-to-br from-surface-800 to-surface-950"
                      ></span>
                    </AuthedImg>
                  {:else}
                    <span
                      class="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-surface-800 to-surface-950 p-6 pb-14 text-center shadow-inner sm:pb-6"
                    >
                      <span
                        class="mb-2 text-gray-600 drop-shadow-2xl transition-colors duration-500 group-hover:text-emerald-400 sm:mb-4"
                      >
                        <svg
                          class="w-12 h-12 sm:w-16 sm:h-16"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.5"
                          ><path
                            d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20M4 19.5A2.5 2.5 0 0 0 6.5 22H20M4 19.5V5A2.5 2.5 0 0 1 6.5 2.5H20v11H6.5A2.5 2.5 0 0 0 4 16v3.5z"
                          /></svg
                        >
                      </span>
                      <span
                        class="rounded-m3-sm border border-emerald-500/10 bg-emerald-500/5 px-3 py-1 shadow-sm transition-all group-hover:bg-emerald-500/15"
                      >
                        <span class="text-label-small text-emerald-500">
                          {material.Vak?.Afkorting || "MAGIS"}
                        </span>
                      </span>
                    </span>
                  {/if}

                  <!-- Overlay Hover -->
                  <span
                    class="pointer-events-none absolute inset-0 bg-gradient-to-t from-surface-950/90 via-surface-950/20 to-transparent opacity-0 transition-opacity duration-700 group-hover:opacity-100"
                  ></span>

                  <!-- Status Badge -->
                  <span class="absolute top-2 right-2 sm:top-4 sm:right-4">
                    <span
                      class="whitespace-nowrap rounded-m3-sm border px-2.5 py-1 text-label-small shadow-2xl backdrop-blur-3xl sm:px-3.5 sm:py-1.5 {getStatusColor(
                        material.Status,
                      )}"
                    >
                      {material.Status === 1 ? "Beschikbaar" : "Gearchiveerd"}
                    </span>
                  </span>

                  <!-- Action: always visible on touch/small screens. On desktop
                       pointer devices it stays a hover/focus enhancement. A
                       disabled card (loading or no link) always shows its state. -->
                  <span
                    class="material-action absolute inset-x-2 bottom-2 z-10 sm:inset-x-5 sm:bottom-5"
                  >
                    <span
                      class="flex min-h-11 w-full items-center justify-center gap-1 rounded-m3-full border px-2.5 text-label-large shadow-xl sm:gap-1.5 sm:px-3 {href
                        ? 'border-emerald-400/30 bg-emerald-500 text-on-fill shadow-emerald-500/20'
                        : 'border-white/10 bg-surface-800/95 text-gray-400 shadow-black/30'}"
                      aria-hidden="true"
                    >
                      {#if busy}
                        <svg
                          class="h-4 w-4 shrink-0 animate-spin"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="3"
                          stroke-linecap="round"
                          ><circle cx="12" cy="12" r="9" opacity="0.3" /><path
                            d="M21 12a9 9 0 0 0-9-9"
                          /></svg
                        >
                        <span>Openen…</span>
                      {:else if href}
                        <span>Lezen</span>
                        <svg
                          class="w-4 h-4 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="3"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          ><path
                            d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"
                          /><polyline points="15 3 21 3 21 9" /><line
                            x1="10"
                            y1="14"
                            x2="21"
                            y2="3"
                          /></svg
                        >
                      {:else}
                        <svg
                          class="w-4 h-4 shrink-0"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.5"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          ><path d="M9 17H7a5 5 0 0 1 0-10h2" /><path
                            d="M15 7h2a5 5 0 0 1 0 10h-2"
                          /><line x1="8" y1="12" x2="16" y2="12" /></svg
                        >
                        <span>Geen link</span>
                      {/if}
                    </span>
                  </span>
                </span>

                <!-- Meta -->
                <span
                  class="flex min-w-0 flex-col items-center space-y-1.5 px-2"
                >
                  <span
                    class="block text-label-small leading-none text-emerald-500 opacity-70"
                  >
                    {material.Vak?.Omschrijving || "Algemeen Lesmateriaal"}
                  </span>
                  <span
                    class="line-clamp-2 min-h-[1.5rem] break-words text-title-small leading-none text-gray-100 transition-colors group-hover:text-emerald-400"
                  >
                    {material.Titel}
                  </span>
                </span>
              </button>

              {#if openErrors[key]}
                <p
                  role="alert"
                  class="mt-2 px-1 text-label-small leading-snug text-red-400"
                >
                  {openErrors[key]}
                </p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </main>
</div>

<style>
  /* The action pill is always visible by default, so touch and small screens
     get a one-tap 44px target. On desktop pointer devices it keeps the
     original hover/focus reveal — the whole card is clickable either way. */
  @media (min-width: 768px) and (hover: hover) and (pointer: fine) and (not (any-pointer: coarse)) {
    .material-card:not(:disabled) .material-action {
      opacity: 0;
      transform: translateY(2.5rem);
    }
    .material-card:hover .material-action,
    .material-card:focus-visible .material-action {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .material-action {
    transition:
      opacity 700ms cubic-bezier(0.16, 1, 0.3, 1),
      transform 700ms cubic-bezier(0.16, 1, 0.3, 1);
  }

  /* Loading / no-link cards must not animate like something that can open. */
  .material-card:disabled .material-cover {
    transform: none;
  }

  .glass {
    background: oklch(0.12 0.02 290 / 0.5);
    backdrop-filter: blur(25px);
    -webkit-backdrop-filter: blur(25px);
    border: 1px solid oklch(1 0 0 / 0.05);
  }
  .no-scrollbar::-webkit-scrollbar {
    display: none;
  }
  .no-scrollbar {
    -ms-overflow-style: none;
    scrollbar-width: none;
  }
</style>
