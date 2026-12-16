/**
 * Pure UI capability filtering helpers (Stage 6).
 *
 * Keeps capability gating decisions out of Svelte markup so they can be tested
 * in Node without Tauri/DOM. Every helper accepts a plain capability-shaped
 * object (`ProviderCapabilities` structurally) and only reads fields.
 */

export interface CapabilityScope {
  readonly provider?: string;
  readonly pages?: readonly string[];
  readonly widgets?: readonly string[];
  readonly settingsSections?: readonly string[];
  readonly features?: Readonly<Record<string, boolean>>;
}

export function featureAvailable(
  scope: CapabilityScope | null | undefined,
  feature: string,
): boolean {
  return scope?.features?.[feature] === true;
}

/** Attachments/downloads are Magister-only in v1 (Somtoday has no ops for them). */
export function attachmentsAvailable(
  scope: CapabilityScope | null | undefined,
): boolean {
  return scope?.provider === "magister";
}

/** Calendar event detail refetch is a Magister endpoint (not in Somtoday ops). */
export function calendarDetailFetchAvailable(
  scope: CapabilityScope | null | undefined,
): boolean {
  return scope?.provider === "magister";
}

export function filterSettingsSections<T extends { id: string }>(
  sections: readonly T[],
  allowedSections: readonly string[] | undefined,
): T[] {
  if (!allowedSections) return [...sections];
  return sections.filter((section) => allowedSections.includes(section.id));
}

export function filterStartPageOptions<T extends { value: string }>(
  options: readonly T[],
  allowedPages: readonly string[] | undefined,
): T[] {
  if (!allowedPages) return [...options];
  return options.filter((option) => allowedPages.includes(option.value));
}

export function filterDashboardWidgets<T extends { id: string }>(
  widgets: readonly T[],
  allowedWidgets: readonly string[] | undefined,
): T[] {
  if (!allowedWidgets) return [...widgets];
  return widgets.filter((widget) => allowedWidgets.includes(widget.id));
}

export function isWidgetAllowed(
  id: string,
  allowedWidgets: readonly string[] | undefined,
): boolean {
  return !allowedWidgets || allowedWidgets.includes(id);
}

/**
 * Pick a default settings section that exists for the current build/provider.
 * Keeps the historical defaults for Magister (web: agenda, desktop: ai) and
 * falls back to the first visible standard section when those are gated out.
 */
export function pickDefaultSettingsSection(
  isWeb: boolean,
  allowedSections: readonly string[] | undefined,
): string {
  const allowed = allowedSections ?? [];
  const preferred = isWeb ? "agenda" : "ai";
  if (allowed.length === 0 || allowed.includes(preferred)) return preferred;
  for (const fallback of [
    "agenda",
    "dashboard",
    "algemeen",
    "cijfers",
    "thema",
  ]) {
    if (allowed.includes(fallback)) return fallback;
  }
  return allowed[0];
}

/**
 * Move `id` to `visibleTargetIndex` within the allowed widget order, keeping
 * unsupported widget ids in their relative places in the full order. Used by
 * the dashboard layout editor so reordering/filtering never enables a widget
 * that the provider does not support.
 */
export function moveWidgetInVisibleOrder<T extends string>(
  order: readonly T[],
  id: T,
  visibleTargetIndex: number,
  allowedWidgets: readonly string[] | undefined,
): T[] {
  if (!order.includes(id)) return [...order];
  const isAllowed = (widgetId: T) => isWidgetAllowed(widgetId, allowedWidgets);
  const visible = order.filter(isAllowed);
  if (!visible.includes(id)) return [...order];

  const without = visible.filter((widgetId) => widgetId !== id);
  const rawTarget = Number.isFinite(visibleTargetIndex)
    ? Math.trunc(visibleTargetIndex)
    : without.length;
  const clamped = Math.max(0, Math.min(without.length, rawTarget));
  const nextVisible = [...without];
  nextVisible.splice(clamped, 0, id);

  const rest = order.filter((widgetId) => widgetId !== id);
  const prevId = clamped > 0 ? nextVisible[clamped - 1] : null;
  const nextId =
    clamped < nextVisible.length - 1 ? nextVisible[clamped + 1] : null;

  let insertAt = rest.length;
  if (prevId !== null) {
    const prevIdx = rest.indexOf(prevId);
    if (prevIdx !== -1) insertAt = prevIdx + 1;
  } else if (nextId !== null) {
    const nextIdx = rest.indexOf(nextId);
    if (nextIdx !== -1) insertAt = nextIdx;
  }

  const result = [...rest];
  result.splice(insertAt, 0, id);
  return result;
}
