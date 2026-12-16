<script lang="ts">
  import { isLoggedIn, currentPage } from "#lib/stores.ts";
  import { capabilities } from "#lib/provider.ts";
  import { springIn } from "#lib/motion.ts";
  import LoadingIndicator from "#lib/components/LoadingIndicator.svelte";
  import Login from "./login/Login.svelte";

  // Lazy-loaded page components. Each entry becomes its own JS chunk that is
  // only fetched/parsed when the user actually navigates to that page —
  // replaces the previous static imports that forced every page (including
  // Grades' predictor/combinatie logic and the tiptap editor pulled in via
  // Assignments) into a single ~770KB startup bundle.
  const pageLoaders: Record<string, () => Promise<{ default: unknown }>> = {
    dashboard: () => import("./dashboard/Dashboard.svelte"),
    calendar: () => import("./calendar/Calendar.svelte"),
    grades: () => import("./grades/Grades.svelte"),
    messages: () => import("./messages/Messages.svelte"),
    assignments: () => import("./assignments/Assignments.svelte"),
    leermiddelen: () => import("./leermiddelen/Leermiddelen.svelte"),
    afwezigheid: () => import("./afwezigheid/Afwezigheid.svelte"),
    bronnen: () => import("./bronnen/Bronnen.svelte"),
    studiewijzers: () => import("./studiewijzers/Studiewijzers.svelte"),
    activiteiten: () => import("./activiteiten/Activiteiten.svelte"),
    "ai-schedule": () => import("./ai-schedule/AiSchedule.svelte"),
    todos: () => import("./todos/Todos.svelte"),
    friends: () => import("./friends/Friends.svelte"),
    spellen: () => import("./spellen/Spellen.svelte"),
    profile: () => import("./profile/Profile.svelte"),
    settings: () => import("./settings/Settings.svelte"),
  };

  // Resolved-component cache keyed by page id, so navigating back to an
  // already-visited page renders instantly with no loading flash.
  const componentCache: Record<string, any> = {};
  let ActivePage = $state<any>(null);

  $effect(() => {
    const allowed = $capabilities.pages;
    const page =
      $currentPage in pageLoaders && allowed.includes($currentPage)
        ? $currentPage
        : "dashboard";

    if (componentCache[page]) {
      ActivePage = componentCache[page];
      return;
    }

    let cancelled = false;
    ActivePage = null;

    pageLoaders[page]().then((mod) => {
      componentCache[page] = mod.default;
      if (!cancelled) ActivePage = mod.default;
    });

    return () => {
      cancelled = true;
    };
  });

  // Dev-only Material 3 Expressive gallery (http://localhost:1420/?gallery).
  // `import.meta.env.DEV` is replaced by `false` in production, so Rollup drops
  // the conditional together with the dynamic import — the gallery chunk is
  // never emitted in `pnpm build` output.
  const galleryMode =
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    new URLSearchParams(location.search).has("gallery");
  const galleryLoader = import.meta.env.DEV
    ? () => import("./dev/Gallery.svelte")
    : null;
  let DevGallery = $state<any>(null);

  $effect(() => {
    if (!galleryMode || !galleryLoader || DevGallery) return;
    galleryLoader().then((mod) => {
      DevGallery = mod.default;
    });
  });
</script>

{#if galleryMode}
  {#if DevGallery}
    <DevGallery />
  {:else}
    <div class="flex h-[60vh] items-center justify-center">
      <LoadingIndicator />
    </div>
  {/if}
{:else if !$isLoggedIn}
  {#key $currentPage}
    <div in:springIn={{ y: 20 }}>
      <Login />
    </div>
  {/key}
{:else}
  {#key $currentPage}
    <!-- h-full: pages with h-full roots + inner flex-1 overflow-y-auto mains
         (Grades/Settings/Spellen/Calendar/…) resolve their heights against
         this wrapper; without a definite height the chain collapses to
         content height and only the layout scroller can scroll. -->
    <div class="h-full" in:springIn={{ y: 14 }}>
      {#if ActivePage}
        <ActivePage />
      {:else}
        <div class="flex h-[60vh] items-center justify-center">
          <LoadingIndicator />
        </div>
      {/if}
    </div>
  {/key}
{/if}
