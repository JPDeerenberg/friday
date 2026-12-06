<script lang="ts">
  import { onMount } from "svelte";
  import Button from "#lib/components/Button.svelte";
  import Logo from "#lib/components/Logo.svelte";

  const STORAGE_KEY = "friday_onboarding_done";
  const steps = [
    {
      title: "Welkom bij Friday",
      body: "Je rooster, cijfers, berichten en huiswerk op één plek. Cijfers als kaarten, je schooljaar als een spel.",
    },
    {
      title: "Jouw gegevens blijven van jou",
      body: "Friday is open source en heeft geen advertenties. Je logt in met je eigen schoolaccount. Op de webversie gaat je wachtwoord één keer via de server naar Magister en wordt het niet opgeslagen; de app praat rechtstreeks met Magister.",
    },
    {
      title: "Meldingen, alleen als jij dat wilt",
      body: "Op Android kan Friday je waarschuwen voor nieuwe cijfers, berichten en huiswerk. Daarvoor vragen we straks toestemming voor meldingen, exacte alarms en — optioneel — Niet storen tijdens lessen. Je kunt alles later in Instellingen uitzetten.",
    },
  ];

  let open = $state(false);
  let index = $state(0);
  const step = $derived(steps[index]);

  onMount(() => {
    try {
      open = localStorage.getItem(STORAGE_KEY) !== "1";
    } catch {
      // ignore
    }
  });

  function finish() {
    open = false;
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      // ignore
    }
  }
</script>

{#if open}
  <div
    class="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 p-4"
    role="dialog"
    aria-modal="true"
    aria-labelledby="onboarding-title"
  >
    <div
      class="w-full max-w-md rounded-3xl bg-surface-900 border border-surface-700 p-6 text-center"
    >
      <div
        class="w-16 h-16 rounded-2xl bg-gradient-to-br from-primary-500 via-primary-600 to-accent-500 flex items-center justify-center mx-auto mb-4 text-on-fill p-2.5"
      >
        <Logo class="w-full h-full" title="Friday logo" />
      </div>
      <p class="text-xs uppercase tracking-wide text-primary-400 mb-2">
        Stap {index + 1} van {steps.length}
      </p>
      <h2 id="onboarding-title" class="text-xl font-bold text-gray-100 mb-2">
        {step.title}
      </h2>
      <p class="text-sm text-gray-300 leading-relaxed">{step.body}</p>
      <div class="flex gap-2 mt-6">
        {#if index > 0}
          <Button onclick={() => (index -= 1)} class="flex-1">Terug</Button>
        {/if}
        {#if index < steps.length - 1}
          <Button onclick={() => (index += 1)} class="flex-1">Volgende</Button>
        {:else}
          <Button onclick={finish} class="flex-1">Aan de slag</Button>
        {/if}
      </div>
      <button
        type="button"
        class="mt-3 text-xs text-gray-500 hover:text-gray-300"
        onclick={finish}
      >
        Overslaan
      </button>
    </div>
  </div>
{/if}
