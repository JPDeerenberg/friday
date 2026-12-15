export function getFileIcon(item: any): string {
  const iconBase = `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">`;
  if (item.BronSoort === 0)
    return (
      iconBase +
      '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>'
    );
  if (item.BronSoort === 3)
    return (
      iconBase +
      '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>'
    );

  const type = item.ContentType?.toLowerCase() || "";
  const ext = item.Naam?.split(".").pop()?.toLowerCase();

  if (type.includes("pdf") || ext === "pdf")
    return (
      iconBase +
      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/></svg>'
    );
  if (type.includes("image") || ["png", "jpg", "jpeg", "svg"].includes(ext))
    return (
      iconBase +
      '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>'
    );
  if (
    type.includes("presentation") ||
    type.includes("powerpoint") ||
    ["ppt", "pptx"].includes(ext)
  )
    return (
      iconBase +
      '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>'
    );
  if (
    type.includes("spreadsheet") ||
    type.includes("excel") ||
    ["xls", "xlsx"].includes(ext)
  )
    return (
      iconBase +
      '<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/></svg>'
    );
  if (["doc", "docx"].includes(ext))
    return (
      iconBase +
      '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M10 13h4"/><path d="M10 17h4"/><path d="M10 9h2"/></svg>'
    );
  if (["zip", "rar"].includes(ext))
    return (
      iconBase +
      '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><polyline points="9 14 12 11 15 14"/></svg>'
    );

  return (
    iconBase +
    '<path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>'
  );
}

export function getSubjectIcon(subject: string): string {
  const s = subject.toLowerCase();
  const iconBase = `<svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">`;

  if (s.includes("wiskunde") || s.includes("rekenen"))
    return (
      iconBase +
      `<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="m10 10 4 4"/><path d="m14 10-4 4"/></svg>`
    );
  if (
    s.includes("taal") ||
    s.includes("nederlands") ||
    s.includes("engels") ||
    s.includes("frans") ||
    s.includes("duits") ||
    s.includes("spaans")
  )
    return (
      iconBase +
      `<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/><path d="M8 7h6"/><path d="M8 11h8"/></svg>`
    );
  if (s.includes("geschiedenis") || s.includes("maatschappij"))
    return (
      iconBase +
      `<circle cx="12" cy="10" r="3"/><path d="M7 21l3-10h4l3 10"/><path d="M8 21h8"/></svg>`
    );
  if (s.includes("aardrijkskunde"))
    return (
      iconBase +
      `<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`
    );
  if (
    s.includes("natuur") ||
    s.includes("scheikunde") ||
    s.includes("biologie") ||
    s.includes("science")
  )
    return (
      iconBase +
      `<path d="M10 2v8L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45L14 10V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/></svg>`
    );
  if (s.includes("economie"))
    return (
      iconBase +
      `<line x1="12" x2="12" y1="2" y2="22"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>`
    );
  if (s.includes("gym") || s.includes("lo"))
    return (
      iconBase +
      `<path d="M6 18h8"/><path d="M3 22h18"/><path d="M9 10a5 5 0 1 0 5 5"/><path d="M19 10a5 5 0 1 0-5 5"/></svg>`
    );
  if (
    s.includes("kunst") ||
    s.includes("tekenen") ||
    s.includes("handvaardigheid")
  )
    return (
      iconBase +
      `<path d="m12 19 7-7 3 3-7 7-3-3Z"/><path d="m18 13-1.5-7.5L2 2l3.5 14.5L13 18l5-5Z"/><path d="m2 2 5 2"/><path d="m2 2 2 5"/><path d="m11 8 1 1"/><path d="m16 12 1 1"/></svg>`
    );
  if (s.includes("muziek"))
    return (
      iconBase +
      `<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`
    );
  if (s.includes("informatica") || s.includes("it"))
    return (
      iconBase +
      `<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>`
    );

  return (
    iconBase +
    `<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"/></svg>`
  );
}

function isDevMode(): boolean {
  try {
    return Boolean(import.meta.env.DEV);
  } catch {
    // Plain Node/TS test runners have no Vite `import.meta.env`.
    return true;
  }
}

/**
 * Icon name for a Settings section, rendered through `<Icon name={…} />`.
 * Deliberately has no fallback: every Settings section id is mapped to a
 * distinct icon and unknown ids log an error in dev.
 */
export function sectionIcon(id: string): IconName | undefined {
  if (Object.prototype.hasOwnProperty.call(SECTION_ICONS, id)) {
    return SECTION_ICONS[id as SectionIconId];
  }
  if (isDevMode()) {
    console.error(`[icons] Onbekende settings-sectie: "${id}"`);
  }
  return undefined;
}

export function navIcon(svg: string, active: boolean): string {
  return active
    ? svg.replace('fill="none"', 'fill="currentColor" fill-opacity="0.2"')
    : svg;
}

// ---------------------------------------------------------------- icon registry
//
// Semantic names → Lucide components. Data modules (cards, quests, simulator
// reactions, …) store a plain `IconName` so templates can render it through
// `<Icon name="trophy" />` instead of pasting an emoji into the UI.
// Names stay semantic ("trend-up"), never literal ("crown"), so swapping the
// icon set never touches the data files.
import {
  Archive,
  Atom,
  AudioLines,
  Banknote,
  Bell,
  BookOpen,
  Brain,
  Bug,
  Calendar,
  CalendarClock,
  ChartColumn,
  ChartLine,
  Check,
  CheckCheck,
  CircleCheck,
  CircleX,
  Clapperboard,
  ClipboardList,
  Clock,
  CloudSync,
  Coins,
  Compass,
  Crown,
  Database,
  Dna,
  Dumbbell,
  FaceSlightlySmiling,
  Film,
  Flame,
  FlaskConical,
  FolderDown,
  Gamepad2,
  Gem,
  Gift,
  Globe,
  GraduationCap,
  Handshake,
  Info,
  Landmark,
  Languages,
  Laptop,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  Library,
  Lightbulb,
  ListChecks,
  LoaderCircle,
  Mail,
  Medal,
  MessageCircle,
  Moon,
  NotebookPen,
  Package,
  Palette,
  PartyPopper,
  PlugZap,
  Plus,
  Pointer,
  Puzzle,
  Rainbow,
  Rocket,
  Ruler,
  Scissors,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Sprout,
  Square,
  Star,
  Sunrise,
  Target,
  ThumbsUp,
  TrendingDown,
  TrendingUp,
  TriangleExclamationPoint,
  Trophy,
  Undo2,
  Users,
  Volleyball,
  Wallet,
  Zap,
} from "@lucide/svelte";

export const ICONS = {
  alert: TriangleExclamationPoint,
  archive: Archive,
  atom: Atom,
  banknote: Banknote,
  bell: Bell,
  book: BookOpen,
  books: Library,
  brain: Brain,
  bug: Bug,
  calendar: Calendar,
  "calendar-clock": CalendarClock,
  cards: Layers,
  "chart-column": ChartColumn,
  "chart-up": ChartLine,
  check: Check,
  "check-check": CheckCheck,
  "check-circle": CircleCheck,
  clapperboard: Clapperboard,
  clipboard: ClipboardList,
  clock: Clock,
  "cloud-sync": CloudSync,
  coin: Coins,
  compass: Compass,
  crown: Crown,
  database: Database,
  dna: Dna,
  dumbbell: Dumbbell,
  film: Film,
  flame: Flame,
  flask: FlaskConical,
  "flask-conical": FlaskConical,
  "folder-down": FolderDown,
  gamepad: Gamepad2,
  gem: Gem,
  gift: Gift,
  globe: Globe,
  "graduation-cap": GraduationCap,
  handshake: Handshake,
  info: Info,
  landmark: Landmark,
  languages: Languages,
  laptop: Laptop,
  "layout-dashboard": LayoutDashboard,
  "layout-grid": LayoutGrid,
  lightbulb: Lightbulb,
  "list-check": ListChecks,
  loader: LoaderCircle,
  mail: Mail,
  medal: Medal,
  message: MessageCircle,
  moon: Moon,
  music: AudioLines,
  notebook: NotebookPen,
  package: Package,
  palette: Palette,
  party: PartyPopper,
  "plug-zap": PlugZap,
  plus: Plus,
  pointer: Pointer,
  puzzle: Puzzle,
  rainbow: Rainbow,
  rocket: Rocket,
  ruler: Ruler,
  scissors: Scissors,
  sliders: SlidersHorizontal,
  "sliders-horizontal": SlidersHorizontal,
  smartphone: Smartphone,
  smile: FaceSlightlySmiling,
  sparkles: Sparkles,
  sport: Volleyball,
  sprout: Sprout,
  star: Star,
  stop: Square,
  sunrise: Sunrise,
  target: Target,
  "thumbs-up": ThumbsUp,
  "trend-down": TrendingDown,
  "trend-up": TrendingUp,
  trophy: Trophy,
  undo: Undo2,
  users: Users,
  wallet: Wallet,
  "x-circle": CircleX,
  zap: Zap,
} as const;

export type IconName = keyof typeof ICONS;

// Settings section ids → unique semantic icons. `dashboard` and `debug` are
// reserved ids (new dashboard section / legacy advanced panel); keep this in
// sync with Settings.svelte's `sections` + `navItems` (covered by icons.test.ts).
export const SECTION_ICONS = {
  ai: "sparkles",
  aiSchedule: "calendar-clock",
  sync: "cloud-sync",
  mcp: "plug-zap",
  widgets: "layout-grid",
  dashboard: "layout-dashboard",
  algemeen: "sliders-horizontal",
  agenda: "calendar",
  cijfers: "graduation-cap",
  thema: "palette",
  meldingen: "bell",
  data: "database",
  downloads: "folder-down",
  debug: "bug",
  about: "info",
  demo: "flask-conical",
} as const satisfies Record<string, IconName>;

export type SectionIconId = keyof typeof SECTION_ICONS;
