// TypeScript mirrors of `src-tauri/src/models/ai_schedule.rs`
// Field names match Rust serde `snake_case` serialization.

export type AiScheduleItemType =
  | "assignment_work"
  | "study_block"
  | "homework_review"
  | "custom"
  | "break"
  | "free_time"
  | "sleep";

export type AiScheduleStatus =
  "planned" | "in_progress" | "completed" | "dismissed";

// "auto" = rule-based blocks from plan-automation.ts (Phase 4). Supported
// end-to-end: the Rust mirror (models/ai_schedule.rs `AiScheduleSource::Auto`)
// round-trips "auto" over serde, and the locking semantics treat Auto like
// AiChat (rearrangeable on regenerate, dead-homework reconciled, manual edit
// promotes Auto -> User) — see commands/ai_schedule.rs and ai-schedule.ts.
export type AiScheduleSource = "ai_chat" | "user" | "auto";

export type DurationSource =
  "user_entered" | "ai_estimated" | "subject_average";

export interface AiScheduleItem {
  id: string;
  title: string;
  description: string | null;
  /** Optional room/location for this block (e.g. "B2.14" or "Thuis"). */
  location?: string | null;
  item_type: AiScheduleItemType;
  start: string; // ISO 8601, Europe/Amsterdam
  end: string;
  status: AiScheduleStatus;
  urgency: number; // 1-5
  related_assignment_id: number | null;
  related_calendar_event_id: number | null;
  related_subject: string | null;
  estimated_minutes: number | null;
  duration_source: DurationSource | null;
  source: AiScheduleSource;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface MergedSchedule {
  magister_events: import("./types").CalendarEvent[];
  ai_items: AiScheduleItem[];
}

/** One chronological row in the day timeline (without the "now" marker). */
export type PlanDayEntry =
  | { kind: "lesson"; event: import("./types").CalendarEvent; sortKey: string }
  | { kind: "ai"; item: AiScheduleItem; sortKey: string }
  | { kind: "break"; minutes: number; start: string };
