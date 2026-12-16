<script lang="ts">
  /**
   * Somtoday test mode (Stage 4b): consent → login (parent controls) →
   * automatic probe run → redacted report → save → refresh test → wipe.
   *
   * Visible only when the parent passes `enabled` (VITE_SOMTODAY=1 and the
   * backend probe capability is available: desktop feature `somtoday-probe`
   * or web feature `somtoday-probe` + `SOMTODAY_PROBE=1`). When disabled it
   * renders only the existing login controls unchanged.
   */
  import type { Snippet } from "svelte";
  import Button from "#lib/components/Button.svelte";
  import {
    formatSomtodayError,
    getSomtodaySessionSummary,
    normalizeSomtodaySummary,
  } from "#lib/somtoday-api.ts";
  import {
    fallbackLoginFailureReport,
    fallbackProbeFailureReport,
    mergeRefreshTestIntoReport,
    normalizeProbeReport,
    parseProbeReport,
    probeAnswerLabel,
    refreshTestStatus,
    serializeProbeReport,
    type ProbeRefreshTestResult,
    type SomtodayProbeAuthEvent,
  } from "#lib/somtoday-probe.ts";
  import {
    runSomtodayProbeDesktop,
    runSomtodayProbeWeb,
    runSomtodayWebRefreshTest,
    somtodayProbeFailureReportDesktop,
    somtodayProbeRefreshDesktop,
    somtodayProbeSaveDesktop,
    somtodayProbeSaveWeb,
    wipeSomtodayProbeDesktop,
    wipeSomtodayProbeWeb,
  } from "#lib/somtoday-probe-api.ts";
  import { loadWebSession } from "#lib/web-session.ts";
  import { sessionProvider } from "#lib/provider.ts";

  const REJECTED_REFRESH_DETAIL = "Sessie verlopen, log opnieuw in.";

  let {
    enabled = false,
    platform = "web",
    consent = $bindable(false),
    authEvent = null,
    onWiped,
    onSessionLost,
    children,
  }: {
    enabled?: boolean;
    platform?: "desktop" | "web";
    consent?: boolean;
    authEvent?: SomtodayProbeAuthEvent | null;
    onWiped?: () => void;
    onSessionLost?: () => void;
    children?: Snippet;
  } = $props();

  let hasSession = $state(false);
  let sessionLabel = $state("");
  let running = $state(false);
  let report = $state<Record<string, unknown> | null>(null);
  let statusMessage = $state("");
  let errorMessage = $state("");
  let saveStatus = $state("");
  let refreshStatus = $state("");
  let saving = $state(false);
  let refreshing = $state(false);
  let confirmWipe = $state(false);
  let wiping = $state(false);

  let lastSeq = 0;
  let detected = false;

  const view = $derived(report ? normalizeProbeReport(report) : null);
  const reportJson = $derived.by(() => {
    if (!report) return "";
    try {
      return serializeProbeReport(report);
    } catch {
      return "";
    }
  });

  async function detectExistingSession() {
    try {
      if (platform === "desktop") {
        const summary = normalizeSomtodaySummary(
          await getSomtodaySessionSummary(),
        );
        if (summary.authenticated) {
          hasSession = true;
          sessionLabel = summary.schoolName ?? "";
        }
      } else {
        const tokens = await loadWebSession();
        if (tokens && sessionProvider(tokens) === "somtoday") {
          hasSession = true;
          sessionLabel = tokens.schoolName ?? "";
        }
      }
    } catch {
      // Detection is best-effort; login still works.
    }
  }

  $effect(() => {
    if (!enabled || detected) return;
    detected = true;
    void detectExistingSession();
  });

  async function runProbe(loginTrace?: unknown) {
    if (running) return;
    if (!consent) {
      errorMessage = "Geef eerst toestemming voor de testmodus.";
      return;
    }
    running = true;
    report = null;
    errorMessage = "";
    saveStatus = "";
    refreshStatus = "";
    confirmWipe = false;
    statusMessage = "Testmodus bezig (ongeveer 20-30 seconden)…";
    try {
      const result =
        platform === "desktop"
          ? await runSomtodayProbeDesktop()
          : await runSomtodayProbeWeb(loginTrace);
      report = result;
      hasSession = true;
      statusMessage = "Testrapport klaar.";
    } catch (e) {
      const message = formatSomtodayError(e);
      errorMessage = message;
      report = fallbackProbeFailureReport(message);
      statusMessage =
        "De test kon niet worden afgerond; het foutrapport kan worden opgeslagen.";
    } finally {
      running = false;
    }
  }

  async function captureLoginFailure(event: SomtodayProbeAuthEvent) {
    if (running) return;
    running = true;
    report = null;
    saveStatus = "";
    refreshStatus = "";
    statusMessage = "Rapport van de mislukte login maken…";
    try {
      let result: Record<string, unknown> | null = null;
      if (platform === "desktop") {
        try {
          result = await somtodayProbeFailureReportDesktop(event.message);
        } catch {
          result = null;
        }
      } else {
        result = parseProbeReport(event.failureReport);
        if (!result && event.loginTrace !== undefined) {
          result = {
            kind: "login_failure",
            errorClass: "login_failed",
            loginTrace: event.loginTrace,
          };
        }
      }
      report = result ?? fallbackLoginFailureReport(event.message);
      statusMessage =
        "Inloggen is mislukt; het testrapport kan toch worden opgeslagen.";
      if (event.message) errorMessage = event.message;
    } catch {
      report = fallbackLoginFailureReport(event.message);
      statusMessage =
        "Inloggen is mislukt; het testrapport kan toch worden opgeslagen.";
      if (event.message) errorMessage = event.message;
    } finally {
      running = false;
    }
  }

  $effect(() => {
    const event = authEvent;
    if (!event || event.seq === lastSeq) return;
    lastSeq = event.seq;
    if (!enabled) return;
    if (event.kind === "success") {
      hasSession = true;
      errorMessage = "";
      if (consent) {
        void runProbe(event.loginTrace);
      } else {
        errorMessage = "Geef eerst toestemming voor de testmodus.";
      }
    } else {
      hasSession = false;
      void captureLoginFailure(event);
    }
  });

  async function saveReport() {
    if (!report || saving) return;
    saving = true;
    saveStatus = "";
    errorMessage = "";
    try {
      if (platform === "desktop") {
        const path = await somtodayProbeSaveDesktop(report);
        saveStatus = `Rapport opgeslagen: ${path}`;
      } else {
        const filename = somtodayProbeSaveWeb(report);
        saveStatus = `Rapport gedownload: ${filename}`;
      }
    } catch (e) {
      const message = formatSomtodayError(e);
      if (message === "Opslaan geannuleerd.") saveStatus = message;
      else errorMessage = message;
    } finally {
      saving = false;
    }
  }

  async function testRefresh() {
    if (!report || refreshing || running) return;
    refreshing = true;
    refreshStatus = "Verversen testen…";
    errorMessage = "";
    try {
      let result: ProbeRefreshTestResult;
      if (platform === "desktop") {
        result = await somtodayProbeRefreshDesktop();
        if (!result.ok && result.detail === REJECTED_REFRESH_DETAIL) {
          hasSession = false;
          onSessionLost?.();
        }
      } else {
        const outcome = await runSomtodayWebRefreshTest();
        result = outcome.result;
        if (outcome.tokens === null) {
          hasSession = false;
          onSessionLost?.();
        }
      }
      report = mergeRefreshTestIntoReport(report, result);
      refreshStatus = refreshTestStatus(result);
      if (result.ok) hasSession = true;
    } catch (e) {
      refreshStatus = "";
      errorMessage = formatSomtodayError(e);
    } finally {
      refreshing = false;
    }
  }

  async function doWipe() {
    if (wiping || running || refreshing) return;
    wiping = true;
    errorMessage = "";
    saveStatus = "";
    refreshStatus = "";
    try {
      if (platform === "desktop") await wipeSomtodayProbeDesktop();
      else await wipeSomtodayProbeWeb();
      report = null;
      hasSession = false;
      sessionLabel = "";
      statusMessage = "Alles gewist.";
      confirmWipe = false;
      consent = false;
      onWiped?.();
    } catch (e) {
      errorMessage = formatSomtodayError(e);
    } finally {
      wiping = false;
    }
  }
</script>

{#if !enabled}
  {@render children?.()}
{:else}
  <div class="space-y-4">
    <div
      class="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 space-y-3"
    >
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm font-medium text-gray-100">Somtoday-testmodus</p>
        <span
          class="text-[10px] uppercase tracking-wide px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-200"
        >
          test
        </span>
      </div>
      <p class="text-xs text-amber-300/90">
        Onofficieel en niet verbonden met Somtoday of Topicus.
      </p>
      <ul
        class="text-xs text-gray-300 space-y-1 list-disc pl-4 leading-relaxed"
      >
        <li>
          De testmodus doet alleen leesverzoeken (GET) aan Somtoday, één per 500
          ms.
        </li>
        <li>
          Het rapport bevat geen ruwe persoonsgegevens, cijfers, vakken,
          berichten, wachtwoorden of tokens — alleen gemaskeerde patronen,
          paden, veldtypen en toegestane vaste waarden.
        </li>
        <li>Het rapport kan ook worden opgeslagen als inloggen mislukt.</li>
        <li>Je toestemming wordt niet verstuurd of opgeslagen.</li>
      </ul>
      <label
        for="somtoday-probe-consent"
        class="flex items-start gap-2 text-xs text-gray-200 cursor-pointer"
      >
        <input
          id="somtoday-probe-consent"
          type="checkbox"
          bind:checked={consent}
          class="mt-0.5 accent-primary-500"
        />
        <span>Ik geef toestemming voor de testmodus.</span>
      </label>
    </div>

    {@render children?.()}

    {#if consent && hasSession && !report && !running}
      <div
        class="rounded-xl border border-surface-700/60 bg-surface-900/60 p-4 space-y-3"
      >
        <p class="text-sm text-gray-200">
          Somtoday-sessie actief{#if sessionLabel}
            · {sessionLabel}{/if}.
        </p>
        <Button variant="tonal" onclick={() => runProbe()} class="w-full">
          Start test
        </Button>
        <p class="text-xs text-gray-400 leading-relaxed">
          De test duurt ongeveer 20-30 seconden en doet elk verzoek maar één
          keer.
        </p>
      </div>
    {/if}

    {#if running}
      <div
        class="flex items-center gap-3 rounded-xl border border-surface-700/60 bg-surface-900/60 p-3"
        role="status"
        aria-live="polite"
      >
        <span
          class="inline-block w-4 h-4 border-2 border-primary-400 border-t-transparent rounded-full animate-spin shrink-0"
        ></span>
        <p class="text-xs text-gray-300">
          {statusMessage || "Testmodus bezig (ongeveer 20-30 seconden)…"}
        </p>
      </div>
    {:else if statusMessage}
      <p class="text-xs text-gray-400" role="status" aria-live="polite">
        {statusMessage}
      </p>
    {/if}

    {#if errorMessage}
      <div
        class="p-3 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-xs"
        role="alert"
      >
        {errorMessage}
      </div>
    {/if}

    {#if view}
      <div
        class="rounded-xl border border-surface-700/60 bg-surface-900/60 p-4 space-y-4"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-sm font-medium text-gray-100">Testrapport</p>
          <span
            class="text-[11px] px-2 py-0.5 rounded-full border border-surface-600 text-gray-300"
          >
            Somtoday bereikbaar: {probeAnswerLabel(view.overall)}
          </span>
        </div>

        {#if view.errorClass}
          <p class="text-xs text-amber-300">
            Foutklasse: <span class="font-mono">{view.errorClass}</span>
          </p>
        {/if}

        <section class="space-y-2">
          <h3
            class="text-[11px] font-semibold uppercase tracking-wide text-gray-400"
          >
            Login-trace
          </h3>
          <dl
            class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-gray-300"
          >
            <div>
              <dt class="text-gray-500">Velden gevonden</dt>
              <dd class="break-words">
                {view.loginTrace.fieldsFound.length
                  ? view.loginTrace.fieldsFound.join(", ")
                  : "—"}
              </dd>
            </div>
            <div>
              <dt class="text-gray-500">Veldnamen (alleen namen)</dt>
              <dd class="break-words font-mono">
                {view.loginTrace.fieldNames.length
                  ? view.loginTrace.fieldNames.join(", ")
                  : "—"}
              </dd>
            </div>
            <div>
              <dt class="text-gray-500">Claims (alleen namen)</dt>
              <dd class="break-words font-mono">
                {view.loginTrace.claimNames.length
                  ? view.loginTrace.claimNames.join(", ")
                  : "—"}
              </dd>
            </div>
            <div>
              <dt class="text-gray-500">expires_in</dt>
              <dd>
                {view.loginTrace.expiresIn ?? "—"}
              </dd>
            </div>
            <div>
              <dt class="text-gray-500">Refresh-token aanwezig</dt>
              <dd>
                {view.loginTrace.refreshTokenPresent === null
                  ? "Onbekend"
                  : view.loginTrace.refreshTokenPresent
                    ? "Ja"
                    : "Nee"}
              </dd>
            </div>
            <div>
              <dt class="text-gray-500">Refresh-token gewisseld</dt>
              <dd>
                {view.loginTrace.rotated === null
                  ? "Onbekend"
                  : view.loginTrace.rotated
                    ? "Ja"
                    : "Nee"}
              </dd>
            </div>
            <div class="sm:col-span-2">
              <dt class="text-gray-500">Foutcodes</dt>
              <dd class="break-words font-mono">
                {view.loginTrace.errors.length
                  ? view.loginTrace.errors.join(", ")
                  : "—"}
              </dd>
            </div>
          </dl>
          {#if view.loginTrace.trace.length}
            <ul
              class="text-[10px] font-mono text-gray-400 space-y-0.5 break-all"
            >
              {#each view.loginTrace.trace as line}
                <li>{line}</li>
              {/each}
            </ul>
          {/if}
        </section>

        {#if view.requests.length}
          <section class="space-y-2">
            <h3
              class="text-[11px] font-semibold uppercase tracking-wide text-gray-400"
            >
              Verzoeken
            </h3>
            <div
              class="overflow-x-auto rounded-lg border border-surface-700/60"
            >
              <table class="w-full text-left text-[11px] text-gray-300">
                <thead class="bg-surface-900 text-gray-500">
                  <tr>
                    <th class="px-2 py-1.5 font-medium">Domein</th>
                    <th class="px-2 py-1.5 font-medium">Pad</th>
                    <th class="px-2 py-1.5 font-medium">Status</th>
                    <th class="px-2 py-1.5 font-medium">Aantal</th>
                    <th class="px-2 py-1.5 font-medium">Beschikbaar</th>
                    <th class="px-2 py-1.5 font-medium">Overgeslagen</th>
                  </tr>
                </thead>
                <tbody>
                  {#each view.requests as row}
                    <tr class="border-t border-surface-700/50 align-top">
                      <td class="px-2 py-1.5 whitespace-nowrap">
                        {row.domain}
                      </td>
                      <td class="px-2 py-1.5 font-mono break-all">
                        {row.path || "—"}
                      </td>
                      <td class="px-2 py-1.5 whitespace-nowrap">
                        {row.status || "—"}
                      </td>
                      <td class="px-2 py-1.5 whitespace-nowrap">
                        {row.count ?? "—"}
                      </td>
                      <td class="px-2 py-1.5 whitespace-nowrap">
                        {row.available === null
                          ? "Onbekend"
                          : row.available
                            ? "Ja"
                            : "Nee"}
                      </td>
                      <td class="px-2 py-1.5 break-words">
                        {#if row.skipped}
                          Ja{#if row.skipReason}
                            · {row.skipReason}{/if}
                        {:else if row.note}
                          {row.note}
                        {:else}
                          —
                        {/if}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </section>
        {/if}

        {#if view.mapperHealth.length}
          <section class="space-y-2">
            <h3
              class="text-[11px] font-semibold uppercase tracking-wide text-gray-400"
            >
              Mapper-gezondheid
            </h3>
            <div
              class="overflow-x-auto rounded-lg border border-surface-700/60"
            >
              <table class="w-full text-left text-[11px] text-gray-300">
                <thead class="bg-surface-900 text-gray-500">
                  <tr>
                    <th class="px-2 py-1.5 font-medium">Domein</th>
                    <th class="px-2 py-1.5 font-medium">Ontvangen</th>
                    <th class="px-2 py-1.5 font-medium">Gemapt</th>
                    <th class="px-2 py-1.5 font-medium">Weggevallen</th>
                    <th class="px-2 py-1.5 font-medium">Lege velden</th>
                  </tr>
                </thead>
                <tbody>
                  {#each view.mapperHealth as row}
                    <tr class="border-t border-surface-700/50 align-top">
                      <td class="px-2 py-1.5 whitespace-nowrap">
                        {row.domain}
                      </td>
                      <td class="px-2 py-1.5">{row.received ?? "—"}</td>
                      <td class="px-2 py-1.5">{row.mapped ?? "—"}</td>
                      <td class="px-2 py-1.5">{row.dropped ?? "—"}</td>
                      <td class="px-2 py-1.5 font-mono break-all">
                        {row.emptyFields.length
                          ? row.emptyFields.join(", ")
                          : "—"}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          </section>
        {/if}

        {#if view.questions.length}
          <section class="space-y-2">
            <h3
              class="text-[11px] font-semibold uppercase tracking-wide text-gray-400"
            >
              Vragen (ja/nee)
            </h3>
            <ul class="space-y-1 text-[11px] text-gray-300">
              {#each view.questions as row}
                <li class="flex justify-between gap-3">
                  <span>{row.question}</span>
                  <span class="shrink-0 text-gray-200">
                    {probeAnswerLabel(row.answer)}
                  </span>
                </li>
              {/each}
            </ul>
          </section>
        {/if}

        <details
          class="rounded-lg border border-surface-700/60 bg-surface-950/60 p-3"
        >
          <summary class="cursor-pointer text-xs text-gray-300">
            Ruwe rapport-JSON (al geredigeerd)
          </summary>
          <pre
            class="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all text-[10px] text-gray-400">{reportJson}</pre>
        </details>

        <div class="flex flex-wrap gap-2">
          <Button
            variant="tonal"
            onclick={saveReport}
            disabled={saving || running}
          >
            {saving ? "Opslaan..." : "Rapport opslaan"}
          </Button>
          <Button
            variant="outlined"
            onclick={testRefresh}
            disabled={refreshing || running || saving}
          >
            {refreshing ? "Bezig..." : "Verversen testen"}
          </Button>
        </div>
        {#if saveStatus}
          <p class="text-xs text-emerald-300 break-all" role="status">
            {saveStatus}
          </p>
        {/if}
        {#if refreshStatus}
          <p class="text-xs text-gray-300 leading-relaxed" role="status">
            {refreshStatus}
          </p>
        {/if}
      </div>
    {/if}

    {#if consent || hasSession || report}
      <div class="pt-3 border-t border-surface-700/50 space-y-2">
        {#if !confirmWipe}
          <Button
            variant="outlined"
            onclick={() => (confirmWipe = true)}
            disabled={wiping || running || refreshing}
            class="w-full"
          >
            Alles wissen
          </Button>
        {:else}
          <p class="text-xs text-gray-300 leading-relaxed">
            Weet je zeker dat je de Somtoday-sessie en alle lokale gegevens op
            dit apparaat wilt wissen?
          </p>
          <div class="flex gap-2">
            <Button
              variant="filled"
              onclick={doWipe}
              disabled={wiping}
              class="flex-1"
            >
              {wiping ? "Wissen..." : "Ja, alles wissen"}
            </Button>
            <Button
              variant="outlined"
              onclick={() => (confirmWipe = false)}
              disabled={wiping}
              class="flex-1"
            >
              Annuleren
            </Button>
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}
