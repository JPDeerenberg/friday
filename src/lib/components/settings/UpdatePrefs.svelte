<script lang="ts">
  import Switch from "#lib/components/Switch.svelte";
  import { userSettings } from "#lib/stores.ts";
  import { capabilities } from "#lib/provider.ts";
  import {
    UPDATE_SETTING_KEY,
    updateNotificationsEnabled,
  } from "#lib/updates.ts";

  const enabled = $derived(updateNotificationsEnabled($userSettings));
  const notificationsEnabled = $derived($capabilities.features.notifications);

  function setEnabled(value: boolean) {
    if (!notificationsEnabled) return;
    userSettings.update(
      (settings) =>
        ({ ...settings, [UPDATE_SETTING_KEY]: value }) as typeof settings,
    );
  }
</script>

{#if notificationsEnabled}
  <div
    class="glass p-4 rounded-m3-md border-white/5 flex items-center justify-between gap-4"
  >
    <div class="min-w-0">
      <p class="text-title-small text-gray-100">Update-melding tonen</p>
      <p class="text-label-small text-gray-500 mt-0.5 leading-relaxed">
        Laat Friday weten wanneer er een nieuwe versie beschikbaar is.
      </p>
    </div>
    <Switch
      checked={enabled}
      ariaLabel="Update-melding tonen"
      onCheckedChange={setEnabled}
    />
  </div>
{/if}
