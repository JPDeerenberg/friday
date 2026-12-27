/**
 * Desktop Tauri wrappers for the Somtoday login/session commands (Stage 2).
 * Only imported/called from UI gated by `VITE_SOMTODAY=1` on desktop.
 * Responses are normalized to non-secret summary fields only — tokens never
 * cross into frontend code.
 */
import { invoke } from "@tauri-apps/api/core";
import { recordErrorLog, recordSomtodayOperationError } from "./error-log.ts";

export interface SomtodaySummary {
  schoolName: string | null;
  studentId: string | null;
  tenantUuid: string | null;
  authenticated: boolean;
}

export type SomtodayRestoreStatus = "restored" | "logged_out" | "unavailable";

const EMPTY_SUMMARY: SomtodaySummary = {
  schoolName: null,
  studentId: null,
  tenantUuid: null,
  authenticated: false,
};

/** Pick only the non-secret metadata fields from any payload. */
export function normalizeSomtodaySummary(raw: unknown): SomtodaySummary {
  if (!raw || typeof raw !== "object") return { ...EMPTY_SUMMARY };
  const record = raw as Record<string, unknown>;
  const text = (camel: string, snake: string): string | null => {
    const value = record[camel] ?? record[snake];
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };
  return {
    schoolName: text("schoolName", "school_name"),
    studentId: text("studentId", "student_id"),
    tenantUuid: text("tenantUuid", "tenant_uuid"),
    authenticated: record.authenticated === true,
  };
}

function parseSomtodayStatusString(raw: string): SomtodayRestoreStatus | null {
  const normalized = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  if (
    normalized === "restored" ||
    normalized === "logged_out" ||
    normalized === "unavailable"
  ) {
    return normalized;
  }
  return null;
}

/** Normalize the tri-state restore result (string or serde enum object). */
export function normalizeSomtodayStatus(raw: unknown): SomtodayRestoreStatus {
  if (typeof raw === "string") {
    const direct = parseSomtodayStatusString(raw);
    if (direct) return direct;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "string") return normalizeSomtodayStatus(parsed);
    } catch {
      // fall through to unavailable
    }
  }
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (record.status) return normalizeSomtodayStatus(record.status);
    for (const key of Object.keys(record)) {
      const status = parseSomtodayStatusString(key);
      if (status) return status;
    }
  }
  return "unavailable";
}

/** Secret-free Dutch fallback for Tauri invoke rejections. */
export function formatSomtodayError(error: unknown): string {
  let raw = "";
  if (typeof error === "string") raw = error;
  else if (error instanceof Error) raw = error.message;
  else if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") raw = message;
  }
  const text = raw.trim();
  return text || "Somtoday-login is mislukt. Probeer het opnieuw.";
}

export async function startSomtodayLogin(): Promise<void> {
  try {
    await invoke("start_somtoday_login");
    recordErrorLog("info", "somtoday", "login-window gestart", {
      op: "login-window",
      source: "desktop-login",
    });
  } catch (e) {
    recordSomtodayOperationError("somtoday", "login-window", e, {
      source: "desktop-login",
    });
    throw e;
  }
}

export async function startSomtodayPasteLogin(): Promise<string> {
  try {
    return await invoke<string>("start_somtoday_paste_login");
  } catch (e) {
    recordSomtodayOperationError("somtoday", "login-paste-start", e, {
      source: "desktop-login",
    });
    throw e;
  }
}

export async function completeSomtodayPasteLogin(
  pasted: string,
): Promise<SomtodaySummary> {
  try {
    const summary = normalizeSomtodaySummary(
      await invoke("complete_somtoday_paste_login", { pasted }),
    );
    recordErrorLog("info", "somtoday", "login-paste voltooid", {
      op: "login-paste",
      source: "desktop-login",
    });
    return summary;
  } catch (e) {
    recordSomtodayOperationError("somtoday", "login-paste", e, {
      source: "desktop-login",
    });
    throw e;
  }
}

export async function restoreSomtodaySession(): Promise<SomtodayRestoreStatus> {
  try {
    const status = normalizeSomtodayStatus(
      await invoke("restore_somtoday_session"),
    );
    recordErrorLog("info", "somtoday", `sessie hersteld: ${status}`, {
      op: "restore",
      source: "desktop-login",
    });
    return status;
  } catch (e) {
    recordSomtodayOperationError("somtoday", "restore", e, {
      source: "desktop-login",
    });
    throw e;
  }
}

export async function getSomtodaySessionStatus(): Promise<SomtodayRestoreStatus> {
  return normalizeSomtodayStatus(await invoke("get_somtoday_session_status"));
}

export async function getSomtodaySessionSummary(): Promise<SomtodaySummary> {
  return normalizeSomtodaySummary(await invoke("somtoday_session_summary"));
}

export async function logoutSomtoday(): Promise<void> {
  await invoke("logout_somtoday");
}
