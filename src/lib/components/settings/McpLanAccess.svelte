<script lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  import { userSettings } from "#lib/stores.ts";
  import { capabilities } from "#lib/provider.ts";
  import Switch from "#lib/components/Switch.svelte";
  import Button from "#lib/components/Button.svelte";

  interface McpStatus {
    running: boolean;
    address: string;
    lan: boolean;
    urls: string[];
  }

  let {
    enabled = undefined,
    onEnabledChange = undefined,
    disabled = false,
  }: {
    enabled?: boolean;
    onEnabledChange?: (value: boolean) => void;
    disabled?: boolean;
  } = $props();

  let status = $state<McpStatus | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let copiedUrl = $state<string | null>(null);
  const mcpEnabled = $derived($capabilities.features.mcp);

  const lanOn = $derived(
    enabled ??
      ($userSettings as unknown as Record<string, unknown>)["mcpLanAccess"] ===
        true,
  );

  function canInvoke(): boolean {
    return (
      typeof window !== "undefined" &&
      ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
    );
  }

  async function refresh(): Promise<void> {
    if (!mcpEnabled) {
      status = null;
      error = null;
      return;
    }
    if (!canInvoke()) {
      status = null;
      error =
        "Alleen beschikbaar in de native app (desktop/Android/iOS), niet in de webversie.";
      return;
    }
    loading = true;
    error = null;
    try {
      status = await invoke<McpStatus>("get_mcp_server_status");
    } catch (e) {
      status = null;
      error = `Status ophalen mislukt: ${e}`;
    } finally {
      loading = false;
    }
  }

  function toggle(v: boolean): void {
    if (!mcpEnabled) return;
    if (onEnabledChange) onEnabledChange(v);
    else {
      userSettings.update(
        (s) =>
          ({
            ...s,
            mcpLanAccess: v,
          }) as unknown as typeof s,
      );
    }
    void refresh();
  }

  async function copy(url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      copiedUrl = url;
      setTimeout(() => {
        if (copiedUrl === url) copiedUrl = null;
      }, 2000);
    } catch {
      error = "Kopiëren mislukt — selecteer het adres handmatig.";
    }
  }

  const urls = $derived(status?.running ? status.urls : []);
  const privateIps = $derived(
    urls
      .filter(
        (url) =>
          !url.includes("127.0.0.1") &&
          !url.includes("localhost") &&
          !url.includes("[::1]"),
      )
      .map((url) => {
        try {
          return new URL(url).hostname;
        } catch {
          return url;
        }
      }),
  );

  $effect(() => {
    if (!mcpEnabled) return;
    void lanOn;
    void refresh();
  });
</script>

{#if mcpEnabled}
  <div class="space-y-4">
    <div class="glass p-6 rounded-m3-md border-primary-500/20 space-y-5">
      <div class="flex items-center justify-between gap-4">
        <div>
          <p class="text-title-small text-gray-100">
            Toegang via lokaal netwerk
          </p>
          <p class="text-label-medium text-gray-500 mt-1">
            {#if lanOn}
              De MCP-server luistert op 0.0.0.0:4721 voor clients op je wifi of
              ethernet.
            {:else}
              Standaard uit: de server luistert alleen op dit apparaat
              (127.0.0.1:4721).
            {/if}
          </p>
        </div>
        <Switch
          checked={lanOn}
          {disabled}
          onCheckedChange={toggle}
          ariaLabel="Toegang via lokaal netwerk"
        />
      </div>

      {#if lanOn}
        <div
          class="rounded-m3-sm border border-amber-400/30 bg-amber-400/10 p-3 text-body-small text-amber-200 leading-relaxed"
          role="alert"
        >
          Iedereen op je wifi die het token kent kan je gegevens lezen. Het
          verkeer is niet versleuteld (http).
        </div>

        <div class="space-y-2">
          <div class="flex items-center justify-between gap-3">
            <p class="text-title-small text-gray-100">Bereikbare adressen</p>
            <Button
              variant="text"
              size="sm"
              onclick={refresh}
              disabled={loading}
            >
              {loading ? "Laden…" : "Vernieuw"}
            </Button>
          </div>

          {#if error}
            <p class="text-body-small text-red-400">{error}</p>
          {/if}

          {#if status?.running && urls.length > 0}
            <div class="space-y-2">
              {#each urls as url (url)}
                <div class="flex items-center gap-2">
                  <code
                    class="min-w-0 flex-1 truncate rounded-m3-sm bg-surface-900 px-3 py-2.5 text-label-large text-gray-200"
                  >
                    {url}
                  </code>
                  <Button variant="tonal" size="sm" onclick={() => copy(url)}>
                    {copiedUrl === url ? "Gekopieerd" : "Kopieer"}
                  </Button>
                </div>
              {/each}
            </div>
            {#if privateIps.length > 0}
              <p class="text-label-medium text-gray-500">
                Gedetecteerde lokale IPv4-adressen: {privateIps.join(", ")}
              </p>
            {:else}
              <p class="text-label-medium text-gray-500">
                Geen lokaal wifi-/ethernetadres gevonden. Verbind dit apparaat
                met je netwerk en klik op Vernieuw.
              </p>
            {/if}
          {:else if status && !status.running}
            <p class="text-body-medium text-gray-500">
              Zet eerst de MCP-server aan; daarna verschijnen hier de
              LAN-adressen.
            </p>
          {:else if !error}
            <p class="text-body-medium text-gray-500">
              {loading ? "Status ophalen…" : "Nog geen status opgehaald."}
            </p>
          {/if}
        </div>
      {:else}
        <p class="text-label-medium text-gray-500 leading-relaxed">
          Alleen dit apparaat:
          <code class="text-gray-300">http://127.0.0.1:4721/mcp</code>.
        </p>
      {/if}

      <p class="text-label-medium text-gray-500 leading-relaxed">
        Schrijftoegang staat hier los van en blijft standaard uit. Gebruik voor
        toegang via het lokale netwerk een token van minstens 32 tekens
        (genereer eventueel een nieuw token).
      </p>
    </div>
  </div>
{/if}
