import type { CalendarEvent } from "./types.ts";
import type { AiScheduleItem } from "./ai-schedule-types.ts";

export type AgendaLesson = CalendarEvent & {
  IsCombined?: boolean;
  Lesuur?: string | number;
};

export type AgendaWeekListEntry =
  | { kind: "lesson"; key: string; app: AgendaLesson }
  | { kind: "ai"; key: string; item: AiScheduleItem }
  | { kind: "break"; key: string; minutes: number };

export type AgendaWeekListDay = {
  date: Date;
  isToday: boolean;
  isSelected: boolean;
  entries: AgendaWeekListEntry[];
};
