/**
 * Editable dashboard layout — pure module (no stores, no DOM).
 *
 * The dashboard is a list of registered widgets. Users can reorder and hide
 * them; their choice is stored as:
 *
 * - `order`: every known widget id in display order (hidden ones included, so
 *   toggling visibility never loses a widget's place);
 * - `hidden`: the subset of ids the user switched off.
 *
 * `sanitizeLayout` is the forward-compatibility boundary: old stored layouts
 * keep their custom order, unknown ids are dropped, duplicates are collapsed
 * and widgets added in a later release appear at their default position,
 * visible unless the user had hidden them.
 */

export type DashboardWidgetId =
  | "nextLesson"
  | "gradesBanner"
  | "tomorrow"
  | "weekStats"
  | "level"
  | "quickGrades"
  | "quests"
  | "blackjack"
  | "friends"
  | "wrapped"
  | "absenceStats";

/**
 * Shared datasets a widget depends on. D2 uses this to skip dashboard
 * fetches for hidden widgets (e.g. no visible widget needs `grades`, so no
 * grades request is made).
 */
export type DashboardNeed =
  | "events"
  | "grades"
  | "messages"
  | "assignments"
  | "absences"
  | "quests"
  | "friends";

export type DashboardAvailability = "always" | "games";

export interface DashboardContext {
  /** Public demo environment: every widget is available. */
  demo?: boolean;
  /** Mirrors `userSettings.gamesEnabled`; only games widgets follow it. */
  gamesEnabled?: boolean;
  /**
   * Provider capability allow-list (Stage 6). When present, widgets whose id
   * is not in the list are unavailable: they neither render nor request data.
   */
  allowedWidgets?: readonly string[];
}

export interface DashboardWidgetDefinition {
  readonly id: DashboardWidgetId;
  readonly title: string;
  readonly description: string;
  readonly defaultOrder: number;
  readonly needs: readonly DashboardNeed[];
  readonly availability: DashboardAvailability;
}

export const DASHBOARD_LAYOUT_VERSION = 1 as const;

export interface DashboardLayout {
  version: 1;
  order: DashboardWidgetId[];
  hidden: DashboardWidgetId[];
}

export const DASHBOARD_WIDGETS: readonly DashboardWidgetDefinition[] = [
  {
    id: "nextLesson",
    title: "Volgende les",
    description: "Je eerstvolgende les of pauze, met tijd, lokaal en docent.",
    defaultOrder: 0,
    needs: ["events"],
    availability: "always",
  },
  {
    id: "gradesBanner",
    title: "Openstaande cijfers",
    description: "Banner met cijfers die je nog kunt openen in je pakjes.",
    defaultOrder: 1,
    needs: ["grades"],
    availability: "always",
  },
  {
    id: "tomorrow",
    title: "Morgenklaar",
    description:
      "Lessen van de volgende schooldag en het huiswerk dat je moet inpakken.",
    defaultOrder: 2,
    needs: ["events", "assignments"],
    availability: "always",
  },
  {
    id: "weekStats",
    title: "Weekoverzicht",
    description: "Tussenuren en lessen van vorige, deze en volgende week.",
    defaultOrder: 3,
    needs: ["events"],
    availability: "always",
  },
  {
    id: "level",
    title: "Level",
    description: "Je level, XP-balk en hoeveel kaarten er nog te openen zijn.",
    defaultOrder: 4,
    needs: ["quests", "grades"],
    availability: "always",
  },
  {
    id: "quickGrades",
    title: "Cijfer-simulator",
    description: "Bekijk wat een nieuw cijfer doet met je gemiddelde.",
    defaultOrder: 5,
    needs: ["grades", "quests"],
    availability: "always",
  },
  {
    id: "quests",
    title: "Quests",
    description: "Dagelijkse opdrachten en XP die je kunt verdienen.",
    defaultOrder: 6,
    needs: ["quests"],
    availability: "always",
  },
  {
    id: "blackjack",
    title: "Blackjack",
    description: "Speel een potje blackjack met je XP.",
    defaultOrder: 7,
    needs: ["quests"],
    availability: "games",
  },
  {
    id: "friends",
    title: "Vrienden",
    description: "Vergelijk je rooster en XP met je vrienden.",
    defaultOrder: 8,
    needs: ["events", "friends"],
    availability: "always",
  },
  {
    id: "wrapped",
    title: "Schooljaar in beeld",
    description: "Je persoonlijke Wrapped-poster van dit schooljaar.",
    defaultOrder: 9,
    needs: ["grades", "quests"],
    availability: "always",
  },
  {
    id: "absenceStats",
    title: "Afwezigheid",
    description:
      "Aantal keer afwezig, te laat en vergeten huiswerk dit schooljaar.",
    defaultOrder: 10,
    needs: ["absences"],
    availability: "always",
  },
];

export const DASHBOARD_WIDGET_REGISTRY: Readonly<
  Record<DashboardWidgetId, DashboardWidgetDefinition>
> = Object.freeze(
  Object.fromEntries(
    DASHBOARD_WIDGETS.map((widget) => [widget.id, widget]),
  ) as Record<DashboardWidgetId, DashboardWidgetDefinition>,
);

export const DEFAULT_DASHBOARD_ORDER: readonly DashboardWidgetId[] =
  Object.freeze(
    [...DASHBOARD_WIDGETS]
      .sort((a, b) => a.defaultOrder - b.defaultOrder)
      .map((widget) => widget.id),
  );

export function isKnownWidgetId(value: unknown): value is DashboardWidgetId {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(DASHBOARD_WIDGET_REGISTRY, value)
  );
}

/** Fresh default layout (every widget visible, default order). */
export function resetLayout(): DashboardLayout {
  return {
    version: DASHBOARD_LAYOUT_VERSION,
    order: [...DEFAULT_DASHBOARD_ORDER],
    hidden: [],
  };
}

/**
 * Coerce any stored value into a valid layout:
 * - drop unknown ids and non-string junk;
 * - dedupe (first occurrence wins), in `order` and in `hidden`;
 * - insert missing widgets at their default position relative to the
 *   preserved custom order (forward-compat for widgets added later);
 * - normalize `version` to 1.
 *
 * A structurally invalid value (not an object, or `order` is not an array)
 * falls back to the default layout.
 */
export function sanitizeLayout(raw: unknown): DashboardLayout {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return resetLayout();
  }
  const record = raw as { order?: unknown; hidden?: unknown };
  if (!Array.isArray(record.order)) {
    return resetLayout();
  }

  const seen = new Set<DashboardWidgetId>();
  const order: DashboardWidgetId[] = [];
  for (const item of record.order) {
    if (!isKnownWidgetId(item) || seen.has(item)) continue;
    seen.add(item);
    order.push(item);
  }

  const missing = DASHBOARD_WIDGETS.filter(
    (widget) => !seen.has(widget.id),
  ).sort((a, b) => a.defaultOrder - b.defaultOrder);
  for (const widget of missing) {
    const insertAt = order.findIndex(
      (existing) =>
        DASHBOARD_WIDGET_REGISTRY[existing].defaultOrder > widget.defaultOrder,
    );
    if (insertAt === -1) order.push(widget.id);
    else order.splice(insertAt, 0, widget.id);
  }

  const hiddenSet = new Set<DashboardWidgetId>();
  if (Array.isArray(record.hidden)) {
    for (const item of record.hidden) {
      if (isKnownWidgetId(item)) hiddenSet.add(item);
    }
  }
  // Keep hidden in order order so equal layouts always serialize the same.
  const hidden = order.filter((id) => hiddenSet.has(id));

  return {
    version: DASHBOARD_LAYOUT_VERSION,
    order,
    hidden,
  };
}

/** Move `id` to `toIndex`, clamped to the valid range. Pure. */
export function moveWidget(
  layout: DashboardLayout,
  id: DashboardWidgetId,
  toIndex: number,
): DashboardLayout {
  const current = sanitizeLayout(layout);
  const from = current.order.indexOf(id);
  if (from === -1 || !Number.isFinite(toIndex)) return current;

  const target = Math.min(
    current.order.length - 1,
    Math.max(0, Math.trunc(toIndex)),
  );
  if (target === from) return current;

  const order = [...current.order];
  order.splice(from, 1);
  order.splice(target, 0, id);
  return { ...current, order };
}

export function moveUp(
  layout: DashboardLayout,
  id: DashboardWidgetId,
): DashboardLayout {
  const current = sanitizeLayout(layout);
  const index = current.order.indexOf(id);
  if (index <= 0) return current;
  return moveWidget(current, id, index - 1);
}

export function moveDown(
  layout: DashboardLayout,
  id: DashboardWidgetId,
): DashboardLayout {
  const current = sanitizeLayout(layout);
  const index = current.order.indexOf(id);
  if (index === -1 || index >= current.order.length - 1) return current;
  return moveWidget(current, id, index + 1);
}

/** Show/hide a widget without changing its place in `order`. */
export function toggleHidden(
  layout: DashboardLayout,
  id: DashboardWidgetId,
): DashboardLayout {
  const current = sanitizeLayout(layout);
  if (!current.order.includes(id)) return current;

  const hiddenSet = new Set(current.hidden);
  if (hiddenSet.has(id)) hiddenSet.delete(id);
  else hiddenSet.add(id);

  const hidden = current.order.filter((widgetId) => hiddenSet.has(widgetId));
  return { ...current, hidden };
}

export function isWidgetAvailable(
  id: DashboardWidgetId,
  ctx: DashboardContext = {},
): boolean {
  if (ctx.allowedWidgets !== undefined && !ctx.allowedWidgets.includes(id)) {
    return false;
  }
  const widget = DASHBOARD_WIDGET_REGISTRY[id];
  if (!widget) return false;
  if (widget.availability === "games") {
    return ctx.demo === true || ctx.gamesEnabled !== false;
  }
  return true;
}

/** Visible widget ids in layout order, after sanitizing and availability. */
export function visibleWidgets(
  layout: DashboardLayout,
  ctx: DashboardContext = {},
): DashboardWidgetId[] {
  const current = sanitizeLayout(layout);
  const hiddenSet = new Set(current.hidden);
  return current.order.filter(
    (id) => !hiddenSet.has(id) && isWidgetAvailable(id, ctx),
  );
}

/**
 * Unique data needs of the visible widgets, in widget order. D2 can use this
 * to decide which dashboard fetches to run (hidden widgets do not fetch).
 */
export function visibleNeeds(
  layout: DashboardLayout,
  ctx: DashboardContext = {},
): DashboardNeed[] {
  const seen = new Set<DashboardNeed>();
  const needs: DashboardNeed[] = [];
  for (const id of visibleWidgets(layout, ctx)) {
    for (const need of DASHBOARD_WIDGET_REGISTRY[id].needs) {
      if (seen.has(need)) continue;
      seen.add(need);
      needs.push(need);
    }
  }
  return needs;
}
