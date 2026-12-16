<script lang="ts">
  /**
   * "Kopieer foutlog" button: copies the redacted error report, shows
   * "Foutlog gekopieerd", and falls back to a manual-copy panel (with
   * select-all, retry-copy and .txt download) when the clipboard is blocked.
   */
  import { tick } from "svelte";
  import Button from "#lib/components/Button.svelte";
  import { localDateKey } from "#lib/local-date.ts";
  import { copyErrorLogReport, subscribeErrorLog } from "#lib/error-log.ts";

  type Variant = "filled" | "tonal" | "outlined" | "text" | "elevated";
  type Size = "sm" | "md" | "lg";

  let {
    label = "Foutlog kopiëren",
    copiedLabel = "Foutlog gekopieerd",
    variant = "outlined",
    size = "sm",
    class: className = "",
    showCount = false,
    compact = false,
    ariaLabel,
  }: {
    label?: string;
    copiedLabel?: string;
    variant?: Variant;
    size?: Size;
    class?: string;
    showCount?: boolean;
    compact?: boolean;
    ariaLabel?: string;
  } = $props();

  let copied = $state(false);
  let problemCount = $state(0);
  let fallbackOpen = $state(false);
  let fallbackText = $state("");
  let fallbackStatus = $state("");
  let textarea = $state<HTMLTextAreaElement | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    const unsubscribe = subscribeErrorLog((entries) => {
      problemCount = entries.filter(
        (entry) => entry.level === "error" || entry.level === "warn",
      ).length;
    });
    return () => {
      unsubscribe();
      if (copyTimer) clearTimeout(copyTimer);
    };
  });

  function showCopiedFeedback(): void {
    copied = true;
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied = false;
      copyTimer = null;
    }, 2500);
  }

  async function selectFallbackText(): Promise<void> {
    await tick();
    try {
      textarea?.focus();
      textarea?.select();
    } catch {
      // Selection is best-effort.
    }
  }

  async function openFallback(text: string): Promise<void> {
    fallbackText = text;
    fallbackStatus =
      "Kopiëren naar het klembord lukte niet. Selecteer de tekst hieronder en kopieer handmatig, of download het bestand.";
    fallbackOpen = true;
    await selectFallbackText();
  }

  async function handleCopy(): Promise<void> {
    let result: { ok: boolean; text: string };
    try {
      result = await copyErrorLogReport();
    } catch {
      result = { ok: false, text: "" };
    }
    if (result.ok) {
      showCopiedFeedback();
      return;
    }
    await openFallback(result.text);
  }

  function closeFallback(): void {
    fallbackOpen = false;
    fallbackStatus = "";
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === "Escape" && fallbackOpen) closeFallback();
  }

  async function selectAll(): Promise<void> {
    await selectFallbackText();
    fallbackStatus = "Alle tekst geselecteerd.";
  }

  async function tryCopyFallback(): Promise<void> {
    let result: { ok: boolean; text: string };
    try {
      result = await copyErrorLogReport();
    } catch {
      result = { ok: false, text: fallbackText };
    }
    if (result.text) fallbackText = result.text;
    if (result.ok) {
      fallbackStatus = "Foutlog gekopieerd.";
      showCopiedFeedback();
      return;
    }
    fallbackStatus =
      "Kopiëren naar het klembord lukte nog niet. Selecteer de tekst handmatig.";
    await selectFallbackText();
  }

  function downloadFallback(): void {
    try {
      if (typeof document === "undefined") {
        fallbackStatus = "Downloaden is niet beschikbaar in deze omgeving.";
        return;
      }
      const blob = new Blob([fallbackText], {
        type: "text/plain;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `friday-foutlog-${localDateKey(new Date())}.txt`;
      document.body?.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      }
      fallbackStatus = "Download gestart.";
    } catch {
      fallbackStatus = "Downloaden lukte niet.";
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<Button
  {variant}
  {size}
  class="shrink-0 {className}"
  onclick={handleCopy}
  aria-label={ariaLabel ?? (copied ? copiedLabel : label)}
>
  {#if compact}
    <svg
      class="w-4 h-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  {/if}
  <span aria-live="polite">{copied ? copiedLabel : label}</span>
  {#if showCount && problemCount > 0}
    <span
      class="inline-flex min-w-5 items-center justify-center rounded-full bg-red-500/20 px-1.5 text-[11px] font-semibold leading-5 text-red-300"
      aria-label={`${problemCount} ${problemCount === 1 ? "fout" : "fouten"}`}
    >
      {problemCount > 99 ? "99+" : problemCount}
    </span>
  {/if}
</Button>

{#if fallbackOpen}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
    onclick={(event) => {
      if (event.target === event.currentTarget) closeFallback();
    }}
  >
    <div
      class="w-full max-w-2xl space-y-3 rounded-m3-lg border border-surface-700/60 bg-surface-900 p-4 shadow-2xl sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="error-log-fallback-title"
    >
      <div class="flex items-start justify-between gap-3">
        <div>
          <h2
            id="error-log-fallback-title"
            class="text-title-medium text-gray-100"
          >
            Foutlog handmatig kopiëren
          </h2>
          <p class="mt-1 text-body-small leading-relaxed text-gray-400">
            {fallbackStatus}
          </p>
        </div>
        <button
          type="button"
          class="rounded-full p-1.5 text-gray-400 transition-colors hover:bg-surface-800 hover:text-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400"
          onclick={closeFallback}
          aria-label="Sluiten"
        >
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="M6 18 18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <textarea
        bind:this={textarea}
        bind:value={fallbackText}
        readonly
        rows="14"
        spellcheck="false"
        class="w-full resize-y rounded-m3-sm border border-surface-700/60 bg-surface-950 p-3 font-mono text-xs leading-relaxed text-gray-300 focus:outline-none focus:ring-2 focus:ring-primary-400"
        aria-label="Foutlog tekst"></textarea>

      <div class="flex flex-wrap gap-2">
        <Button variant="tonal" size="sm" onclick={selectAll}>
          Selecteer alles
        </Button>
        <Button variant="filled" size="sm" onclick={tryCopyFallback}>
          Opnieuw proberen
        </Button>
        <Button variant="outlined" size="sm" onclick={downloadFallback}>
          Download .txt
        </Button>
        <Button variant="text" size="sm" onclick={closeFallback}>
          Sluiten
        </Button>
      </div>
      <p class="text-label-small text-gray-500">
        Geen wachtwoorden/tokens meegestuurd.
      </p>
    </div>
  </div>
{/if}
