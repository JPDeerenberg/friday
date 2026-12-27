<script lang="ts">
  /**
   * Settings → Dashboard: reorder and show/hide the dashboard blocks.
   *
   * Reordering works with accessible ▲/▼ buttons and with a pointer-event
   * drag handle (no drag library). The layout is stored in `userSettings`
   * (`dashboardLayout`) and sanitized at every write; sync carries it with
   * the `settings` category like every other user setting.
   */
  import { onDestroy } from "svelte";
  import { userSettings } from "#lib/stores.ts";
  import { capabilities } from "#lib/provider.ts";
  import { moveWidgetInVisibleOrder } from "#lib/capability-ui.ts";
  import Button from "#lib/components/Button.svelte";
  import Switch from "#lib/components/Switch.svelte";
  import {
    DASHBOARD_WIDGET_REGISTRY,
    resetLayout,
    sanitizeLayout,
    toggleHidden,
    type DashboardLayout,
    type DashboardWidgetId,
  } from "#lib/dashboard-layout.ts";

  let listEl: HTMLUListElement | undefined = $state();
  let draggingId = $state<DashboardWidgetId | null>(null);

  let dragPointerId: number | null = null;
  let dragTarget: HTMLElement | null = null;
  let dragLastY = 0;
  let dragRaf = 0;
  let scrollEl: HTMLElement | null = null;

  const layout = $derived(sanitizeLayout($userSettings.dashboardLayout));
  // Only widgets supported by the active provider are shown/editable.
  const allowedOrder = $derived(
    layout.order.filter((id) => $capabilities.widgets.includes(id)),
  );

  function save(next: DashboardLayout) {
    userSettings.update((s) => ({
      ...s,
      dashboardLayout: sanitizeLayout(next),
    }));
  }

  function onToggle(id: DashboardWidgetId) {
    save(toggleHidden(layout, id));
  }

  function onMove(id: DashboardWidgetId, direction: "up" | "down") {
    const index = allowedOrder.indexOf(id);
    if (index === -1) return;
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= allowedOrder.length) return;
    save({
      ...layout,
      order: moveWidgetInVisibleOrder(
        layout.order,
        id,
        target,
        $capabilities.widgets,
      ),
    });
  }

  function findScrollParent(el: HTMLElement | undefined): HTMLElement | null {
    let parent = el?.parentElement ?? null;
    while (parent) {
      const overflowY = getComputedStyle(parent).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") return parent;
      parent = parent.parentElement;
    }
    return null;
  }

  function updateDragTarget(clientY: number) {
    if (!draggingId || !listEl) return;
    const rows = [
      ...listEl.querySelectorAll<HTMLElement>("[data-widget-id]"),
    ].filter((el) => el.dataset.widgetId !== draggingId);
    let target = rows.length;
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i].getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        target = i;
        break;
      }
    }
    const current = sanitizeLayout($userSettings.dashboardLayout);
    const visibleOrder = current.order.filter((id) =>
      $capabilities.widgets.includes(id),
    );
    const from = visibleOrder.indexOf(draggingId);
    if (from !== -1 && target !== from) {
      save({
        ...current,
        order: moveWidgetInVisibleOrder(
          current.order,
          draggingId,
          target,
          $capabilities.widgets,
        ),
      });
    }
  }

  function autoScrollTick() {
    if (!draggingId) {
      dragRaf = 0;
      return;
    }
    if (scrollEl) {
      const rect = scrollEl.getBoundingClientRect();
      const edge = 64;
      let delta = 0;
      if (dragLastY < rect.top + edge) {
        delta = -Math.min(20, (rect.top + edge - dragLastY) / 3);
      } else if (dragLastY > rect.bottom - edge) {
        delta = Math.min(20, (dragLastY - (rect.bottom - edge)) / 3);
      }
      if (delta !== 0) {
        scrollEl.scrollTop += delta;
        updateDragTarget(dragLastY);
      }
    }
    dragRaf = requestAnimationFrame(autoScrollTick);
  }

  function onPointerMove(e: PointerEvent) {
    if (!draggingId) return;
    if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
    dragLastY = e.clientY;
    updateDragTarget(e.clientY);
  }

  function cleanupDrag() {
    if (typeof window !== "undefined") {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    }
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    if (dragTarget && dragPointerId !== null) {
      try {
        dragTarget.releasePointerCapture(dragPointerId);
      } catch {
        // Pointer capture may already be gone; nothing to clean up.
      }
    }
    dragTarget = null;
    dragPointerId = null;
    scrollEl = null;
    draggingId = null;
  }

  function onPointerUp(e: PointerEvent) {
    if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
    cleanupDrag();
  }

  function onHandlePointerDown(e: PointerEvent, id: DashboardWidgetId) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    cleanupDrag();
    draggingId = id;
    dragPointerId = e.pointerId;
    dragLastY = e.clientY;
    dragTarget = e.currentTarget as HTMLElement;
    scrollEl = findScrollParent(listEl);
    try {
      dragTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Capture is a nicety; window listeners below still receive moves.
    }
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    dragRaf = requestAnimationFrame(autoScrollTick);
  }

  onDestroy(cleanupDrag);
</script>

<div class="space-y-4">
  <div
    class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3"
  >
    <div>
      <p class="text-title-small text-gray-100">Dashboard-indeling</p>
      <p class="text-label-medium text-gray-500 mt-1 leading-relaxed">
        Kies welke blokken je op het dashboard ziet. Sleep met het handvat of
        gebruik de pijltjes om de volgorde aan te passen.
      </p>
    </div>
    <Button
      variant="outlined"
      size="sm"
      onclick={() => save(resetLayout())}
      class="shrink-0 min-h-11"
    >
      Standaard herstellen
    </Button>
  </div>

  <ul bind:this={listEl} class="space-y-2" aria-label="Dashboard-blokken">
    {#each allowedOrder as id, index (id)}
      {@const widget = DASHBOARD_WIDGET_REGISTRY[id]}
      {#if widget}
        {@const hidden = layout.hidden.includes(id)}
        <li
          data-widget-id={id}
          class="glass flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-2 sm:gap-3 rounded-m3-md border-white/5 p-2.5 transition-all {draggingId ===
          id
            ? 'relative z-10 ring-2 ring-primary-400/60 shadow-xl'
            : ''} {hidden ? 'opacity-60' : ''}"
        >
          <button
            type="button"
            class="flex h-11 w-11 shrink-0 touch-none cursor-grab active:cursor-grabbing items-center justify-center rounded-m3-sm text-gray-400 hover:bg-white/5 hover:text-gray-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400"
            aria-label="Versleep {widget.title}"
            title="Versleep om te verplaatsen"
            onpointerdown={(e) => onHandlePointerDown(e, id)}
            ondragstart={(e) => e.preventDefault()}
          >
            <svg
              class="h-5 w-5"
              viewBox="0 0 24 24"
              fill="currentColor"
              aria-hidden="true"
            >
              <circle cx="9" cy="6" r="1.5" />
              <circle cx="15" cy="6" r="1.5" />
              <circle cx="9" cy="12" r="1.5" />
              <circle cx="15" cy="12" r="1.5" />
              <circle cx="9" cy="18" r="1.5" />
              <circle cx="15" cy="18" r="1.5" />
            </svg>
          </button>

          <div class="min-w-[120px] flex-1">
            <p class="text-label-large text-gray-100 truncate">
              {widget.title}
              {#if hidden}
                <span
                  class="ml-2 rounded-full bg-surface-800 px-2 py-0.5 text-label-small text-gray-400"
                >
                  Verborgen
                </span>
              {/if}
            </p>
            <p class="text-label-small text-gray-500 leading-snug">
              {widget.description}
            </p>
          </div>

          <div class="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              class="flex h-11 w-11 items-center justify-center rounded-m3-sm text-gray-300 hover:bg-white/5 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 disabled:pointer-events-none disabled:opacity-30"
              aria-label="{widget.title} omhoog"
              title="Omhoog"
              disabled={index === 0}
              onclick={() => onMove(id, "up")}
            >
              <svg
                class="h-5 w-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="m18 15-6-6-6 6" />
              </svg>
            </button>
            <button
              type="button"
              class="flex h-11 w-11 items-center justify-center rounded-m3-sm text-gray-300 hover:bg-white/5 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 disabled:pointer-events-none disabled:opacity-30"
              aria-label="{widget.title} omlaag"
              title="Omlaag"
              disabled={index === allowedOrder.length - 1}
              onclick={() => onMove(id, "down")}
            >
              <svg
                class="h-5 w-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
            <div class="flex h-11 w-14 shrink-0 items-center justify-center">
              <Switch
                checked={!hidden}
                onCheckedChange={() => onToggle(id)}
                ariaLabel="{widget.title} tonen"
              />
            </div>
          </div>
        </li>
      {/if}
    {/each}
    {#if allowedOrder.length === 0}
      <li class="text-label-medium text-gray-500 px-1 py-2">
        Geen dashboardblokken beschikbaar voor deze provider.
      </li>
    {/if}
  </ul>

  {#if $capabilities.features.games && $userSettings.gamesEnabled === false}
    <p class="text-label-small text-gray-500">
      Spelletjes staan uit bij Algemeen; het Blackjack-blok verschijnt pas als
      je ze daar weer aanzet.
    </p>
  {/if}
</div>
