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

export function sectionIcon(id: string): string {
  const paths: Record<string, string> = {
    ai: '<path d="M12 2v4M12 18v4M2 12h4M18 12h4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M4.9 19.1l2.8-2.8M16.3 7.7l2.8-2.8"/><circle cx="12" cy="12" r="4"/>',
    agenda:
      '<rect width="18" height="18" x="3" y="4" rx="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/>',
    cijfers:
      '<path d="M7.105 13.123l2.895-2.123 2.895 2.123 5.105-4.123"/><path d="M3 21h18"/><path d="M3 3v18h18"/>',
    thema:
      '<circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>',
    data: '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/><path d="M12 10v6M9 13l3 3 3-3"/>',
    exporteren:
      '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
    downloads:
      '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/>',
    meldingen:
      '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    widgets:
      '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
    mcp: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    debug:
      '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    about:
      '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  };
  return `<svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[id] ?? paths.about}</svg>`;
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
  CalendarCheck,
  ChartColumn,
  ChartLine,
  Check,
  CheckCheck,
  CircleCheck,
  CircleX,
  Clapperboard,
  ClipboardList,
  Clock,
  Coins,
  Compass,
  Crown,
  Dna,
  Dumbbell,
  FaceSlightlySmiling,
  Film,
  Flame,
  FlaskConical,
  Gamepad2,
  Gem,
  Gift,
  Globe,
  Handshake,
  Landmark,
  Languages,
  Laptop,
  Layers,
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
  calendar: CalendarCheck,
  cards: Layers,
  "chart-column": ChartColumn,
  "chart-up": ChartLine,
  check: Check,
  "check-check": CheckCheck,
  "check-circle": CircleCheck,
  clapperboard: Clapperboard,
  clipboard: ClipboardList,
  clock: Clock,
  coin: Coins,
  compass: Compass,
  crown: Crown,
  dna: Dna,
  dumbbell: Dumbbell,
  film: Film,
  flame: Flame,
  flask: FlaskConical,
  gamepad: Gamepad2,
  gem: Gem,
  gift: Gift,
  globe: Globe,
  handshake: Handshake,
  landmark: Landmark,
  languages: Languages,
  laptop: Laptop,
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
  plus: Plus,
  pointer: Pointer,
  puzzle: Puzzle,
  rainbow: Rainbow,
  rocket: Rocket,
  ruler: Ruler,
  scissors: Scissors,
  sliders: SlidersHorizontal,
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
