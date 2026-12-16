<script lang="ts">
  /**
   * Small fixed bottom-left "Foutlog" pill for Somtoday sessions. Sits above
   * the mobile BottomNav (bottom-20) and below dialogs (z-20).
   */
  import ErrorLogButton from "#lib/components/ErrorLogButton.svelte";
</script>

<div class="fixed bottom-20 left-4 z-20 md:bottom-4">
  <ErrorLogButton
    label="Foutlog"
    ariaLabel="Foutlog kopiëren"
    variant="tonal"
    size="sm"
    compact
    showCount
    class="shadow-lg backdrop-blur-md"
  />
</div>
