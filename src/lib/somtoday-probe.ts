/**
 * Pure helpers for Somtoday test mode (Stage 4b).
 *
 * The report itself is redacted by `somtoday-core` before it leaves the
 * backend; these helpers only normalize the known summary fields for display,
 * build the local-date filename, and merge a refresh-test result back into the
 * saved report. Nothing here ever logs or adds token/password values.
 */

import { localDateKey } from "./local-date.ts";

export type ProbeAnswer = "ja" | "nee" | "onbekend";

export interface ProbeRefreshTestResult {
  ok: boolean;
  refreshTokenPresent: boolean;
  rotated: boolean;
  detail?: string;
  loginTrace?: unknown;
}

export interface ProbeLoginTraceView {
  errorClass: string | null;
  errors: string[];
  fieldsFound: string[];
  fieldNames: string[];
  claimNames: string[];
  expiresIn: number | null;
  refreshTokenPresent: boolean | null;
  rotated: boolean | null;
  trace: string[];
}

export interface ProbeRequestRow {
  domain: string;
  path: string;
  status: string;
  count: number | null;
  available: boolean | null;
  skipped: boolean;
  skipReason: string;
  note: string;
}

export interface ProbeMapperHealthRow {
  domain: string;
  received: number | null;
  mapped: number | null;
  dropped: number | null;
  emptyFields: string[];
}

export interface ProbeQuestionRow {
  question: string;
  answer: ProbeAnswer;
}

export interface ProbeReportView {
  errorClass: string | null;
  overall: ProbeAnswer;
  loginTrace: ProbeLoginTraceView;
  requests: ProbeRequestRow[];
  mapperHealth: ProbeMapperHealthRow[];
  questions: ProbeQuestionRow[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstDefined(
  record: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

function cleanText(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return "";
  return value.trim();
}

function cleanStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(cleanText).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  const record = asRecord(value);
  if (!record) return [];
  // Accept an object map of names -> boolean/string, keeping only keys that
  // are truthy or the values when a field map reports names.
  const out: string[] = [];
  for (const [key, entry] of Object.entries(record)) {
    if (entry === false || entry === null || entry === undefined) continue;
    if (Array.isArray(entry)) {
      for (const item of entry) {
        const text = cleanText(item);
        if (text) out.push(`${key}:${text}`);
      }
    } else {
      out.push(key);
    }
  }
  return out;
}

function cleanBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function cleanNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function answerFrom(value: unknown): ProbeAnswer {
  if (value === true) return "ja";
  if (value === false) return "nee";
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (["ja", "yes", "true", "j"].includes(lower)) return "ja";
    if (["nee", "no", "false", "n"].includes(lower)) return "nee";
  }
  return "onbekend";
}

/**
 * Accept the JSON object or its string form; reject arrays/primitives so a
 * malformed response never renders as a report.
 */
export function parseProbeReport(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return null;
    try {
      return asRecord(JSON.parse(text));
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

/** Pretty JSON for saving/downloading; rejects non-object input. */
export function serializeProbeReport(raw: unknown): string {
  const record = parseProbeReport(raw);
  if (!record) throw new Error("Ongeldig testrapport.");
  return JSON.stringify(record, null, 2);
}

/** Local-date filename (never UTC-sliced), e.g. `somtoday-testrapport-2026-12-16.json`. */
export function probeReportFilename(date: Date = new Date()): string {
  return `somtoday-testrapport-${localDateKey(date)}.json`;
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value);
}

/** Normalize login trace fields for the Dutch summary; names only, no values. */
export function normalizeLoginTrace(raw: unknown): ProbeLoginTraceView {
  const record = asRecord(raw) ?? {};
  const errorClass =
    cleanText(firstDefined(record, ["errorClass", "error_class", "error"])) ||
    null;
  const token = asRecord(record["token"]);
  const refresh = asRecord(record["refresh"]);
  const errors: string[] = [];
  for (const value of cleanStringList(
    firstDefined(record, [
      "errorCodes",
      "error_codes",
      "oauthError",
      "oauth_error_codes",
    ]),
  ))
    pushUnique(errors, value);
  for (const part of [token, refresh]) {
    const code = cleanText(
      part ? firstDefined(part, ["oauth_error_code", "oauthErrorCode"]) : "",
    );
    if (code) pushUnique(errors, code);
  }

  const fieldsFound: string[] = [];
  const fieldNames: string[] = [];
  const pagesRaw = firstDefined(record, ["login_pages", "loginPages"]);
  if (Array.isArray(pagesRaw)) {
    for (const pageRaw of pagesRaw) {
      const page = asRecord(pageRaw);
      if (!page) continue;
      for (const name of cleanStringList(
        firstDefined(page, ["field_names", "fieldNames"]),
      ))
        pushUnique(fieldNames, name);
      if (page["has_username"] === true || page["hasUsername"] === true)
        pushUnique(fieldsFound, "username");
      if (page["has_password"] === true || page["hasPassword"] === true)
        pushUnique(fieldsFound, "password");
      if (
        page["sso_links_present"] === true ||
        page["ssoLinksPresent"] === true
      )
        pushUnique(fieldsFound, "sso_links");
    }
  }
  if (fieldNames.length === 0) {
    for (const name of cleanStringList(
      firstDefined(record, ["fieldNames", "field_names", "formFields"]),
    ))
      pushUnique(fieldNames, name);
  }
  if (fieldsFound.length === 0) {
    for (const name of cleanStringList(
      firstDefined(record, ["fieldsFound", "fields_found", "fields"]),
    ))
      pushUnique(fieldsFound, name);
  }

  const claimNames: string[] = [];
  for (const name of cleanStringList(
    firstDefined(record, ["claimNames", "claim_names", "claims"]),
  ))
    pushUnique(claimNames, name);
  for (const part of [token, refresh]) {
    if (!part) continue;
    for (const name of cleanStringList(
      firstDefined(part, ["claim_names", "claimNames"]),
    ))
      pushUnique(claimNames, name);
  }

  const expiresIn =
    cleanNumber(firstDefined(record, ["expiresIn", "expires_in"])) ??
    cleanNumber(token ? token["expires_in"] : undefined) ??
    cleanNumber(refresh ? refresh["expires_in"] : undefined);

  const presentCandidates = [
    firstDefined(record, [
      "refreshTokenPresent",
      "refresh_token_present",
      "hasRefreshToken",
    ]),
    token
      ? firstDefined(token, ["refresh_token_present", "refreshTokenPresent"])
      : undefined,
    refresh
      ? firstDefined(refresh, ["refresh_token_present", "refreshTokenPresent"])
      : undefined,
  ];
  let refreshTokenPresent: boolean | null = null;
  for (const candidate of presentCandidates) {
    const parsed = cleanBoolean(candidate);
    if (parsed !== null) {
      refreshTokenPresent = parsed;
      break;
    }
  }

  const rotatedCandidates = [
    refresh
      ? firstDefined(refresh, ["refresh_rotated", "refreshRotated"])
      : undefined,
    token
      ? firstDefined(token, ["refresh_rotated", "refreshRotated"])
      : undefined,
    firstDefined(record, ["rotated", "refreshRotated", "refresh_rotated"]),
  ];
  let rotated: boolean | null = null;
  for (const candidate of rotatedCandidates) {
    const parsed = cleanBoolean(candidate);
    if (parsed !== null) {
      rotated = parsed;
      break;
    }
  }

  const trace: string[] = [];
  const eventsRaw = firstDefined(record, ["events"]);
  if (Array.isArray(eventsRaw)) {
    for (const item of eventsRaw) {
      const event = asRecord(item);
      if (!event) {
        const text = cleanText(item);
        if (text) pushUnique(trace, text);
        continue;
      }
      const kind = cleanText(event["kind"]);
      const hostPath = cleanText(
        firstDefined(event, ["host_path", "hostPath"]),
      );
      const status = cleanText(event["status"]);
      const note = cleanText(event["note"]);
      const line = [
        kind,
        hostPath,
        status ? `→ ${status}` : "",
        note ? `(${note})` : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (line) pushUnique(trace, line);
    }
  } else {
    for (const line of cleanStringList(
      firstDefined(record, ["trace", "steps", "requests"]),
    ))
      pushUnique(trace, line);
  }
  const state = cleanText(firstDefined(record, ["state"]));
  if (state) pushUnique(trace, `state: ${state}`);

  return {
    errorClass,
    errors,
    fieldsFound,
    fieldNames,
    claimNames,
    expiresIn,
    refreshTokenPresent,
    rotated,
    trace,
  };
}

function normalizeRequestRow(
  raw: unknown,
  fallbackDomain: string,
): ProbeRequestRow | null {
  const record = asRecord(raw);
  if (!record) {
    const text = cleanText(raw);
    return text
      ? {
          domain: fallbackDomain,
          path: text,
          status: "",
          count: null,
          available: null,
          skipped: false,
          skipReason: "",
          note: "",
        }
      : null;
  }
  const domain = cleanText(
    firstDefined(record, ["domain", "name", "group", "category", "target"]),
  );
  const path = cleanText(
    firstDefined(record, [
      "pathTemplate",
      "path_template",
      "path",
      "template",
      "url",
    ]),
  );
  const statusRaw = firstDefined(record, ["status", "httpStatus"]);
  const status = cleanText(statusRaw);
  const count = cleanNumber(
    firstDefined(record, ["count", "items", "records"]),
  );
  const availableValue = firstDefined(record, ["available", "ok", "reachable"]);
  let available = typeof availableValue === "boolean" ? availableValue : null;
  if (available === null && statusRaw !== undefined) {
    if (status === "200" || status === "206") available = true;
    else if (/^(401|403|404|429|5\d\d)$/.test(status)) available = false;
  }
  const skipReason = cleanText(
    firstDefined(record, ["skipped_reason", "skipReason", "skip_reason"]),
  );
  const skipped = record["skipped"] === true || skipReason.length > 0;
  const errorClass = cleanText(
    firstDefined(record, ["error_class", "errorClass"]),
  );
  const noteParts = [
    cleanText(firstDefined(record, ["note", "reason", "detail", "error"])),
    errorClass,
  ].filter(Boolean);
  return {
    domain: domain || fallbackDomain,
    path,
    status,
    count,
    available,
    skipped,
    skipReason,
    note: noteParts.join(" · "),
  };
}

function normalizeRequests(record: Record<string, unknown>): ProbeRequestRow[] {
  const raw = firstDefined(record, [
    "requests",
    "probes",
    "results",
    "endpoints",
  ]);
  if (Array.isArray(raw)) {
    return raw
      .map((item, i) => normalizeRequestRow(item, `#${i + 1}`))
      .filter((row): row is ProbeRequestRow => row !== null);
  }
  const map = asRecord(raw);
  if (!map) return [];
  const rows: ProbeRequestRow[] = [];
  for (const [domain, value] of Object.entries(map)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const row = normalizeRequestRow(item, domain);
        if (row) rows.push(row);
      }
    } else {
      const row = normalizeRequestRow(value, domain);
      if (row) rows.push(row);
    }
  }
  return rows;
}

function normalizeMapperHealth(
  record: Record<string, unknown>,
): ProbeMapperHealthRow[] {
  const raw = firstDefined(record, [
    "mapperHealth",
    "mapper_health",
    "mappers",
  ]);
  const rows: ProbeMapperHealthRow[] = [];
  const add = (domain: string, value: unknown) => {
    const entry = asRecord(value);
    if (!entry) return;
    rows.push({
      domain:
        cleanText(
          firstDefined(entry, ["domain", "name", "mapper", "target"]),
        ) || domain,
      received: cleanNumber(
        firstDefined(entry, ["received", "input", "sourceCount"]),
      ),
      mapped: cleanNumber(
        firstDefined(entry, ["mapped", "output", "mappedCount"]),
      ),
      dropped: cleanNumber(
        firstDefined(entry, ["dropped", "skipped", "droppedCount"]),
      ),
      emptyFields: cleanStringList(
        firstDefined(entry, [
          "emptyFields",
          "empty_fields",
          "emptyTargetFields",
          "empty_target_fields",
          "empty",
        ]),
      ),
    });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const entry = asRecord(item);
      add(cleanText(entry?.["domain"] ?? entry?.["name"]), item);
    }
  } else {
    const map = asRecord(raw);
    if (map) {
      for (const [domain, value] of Object.entries(map)) add(domain, value);
    }
  }
  return rows;
}

const QUESTION_LABELS: Record<string, string> = {
  cancelled_lesson_shown: "Geannuleerde les zichtbaar",
  test_shown: "Toets zichtbaar",
  letter_grade_shown: "Lettercijfer zichtbaar",
  retake_shown: "Herkansing zichtbaar",
};

function normalizeQuestions(
  record: Record<string, unknown>,
): ProbeQuestionRow[] {
  const raw = firstDefined(record, [
    "questions",
    "yesNoQuestions",
    "yes_no_questions",
    "questionsYesNo",
  ]);
  const rows: ProbeQuestionRow[] = [];
  const add = (question: string, answer: unknown) => {
    const text = question.trim();
    if (!text) return;
    rows.push({ question: text, answer: answerFrom(answer) });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const entry = asRecord(item);
      if (!entry) {
        add(cleanText(item), null);
        continue;
      }
      const question = cleanText(
        firstDefined(entry, ["question", "label", "text", "vraag"]),
      );
      add(question, firstDefined(entry, ["answer", "value", "antwoord"]));
    }
  } else {
    const map = asRecord(raw);
    if (map) {
      for (const [question, answer] of Object.entries(map)) {
        add(QUESTION_LABELS[question] ?? question, answer);
      }
    }
  }
  return rows;
}

/** Build a readable, secret-free summary view from the redacted report. */
export function normalizeProbeReport(raw: unknown): ProbeReportView {
  const record = parseProbeReport(raw) ?? {};
  const metadata = asRecord(record["metadata"]);
  const errorClass =
    cleanText(firstDefined(record, ["errorClass", "error_class"])) ||
    cleanText(
      metadata ? firstDefined(metadata, ["error_class", "errorClass"]) : "",
    ) ||
    null;
  const loginTraceRaw =
    firstDefined(record, ["login", "loginTrace", "login_trace"]) ??
    firstDefined(record, ["login"]);
  const loginTrace = normalizeLoginTrace(loginTraceRaw);
  const requests = normalizeRequests(record);
  const mapperHealth = normalizeMapperHealth(record);
  const questions = normalizeQuestions(record);

  let overall: ProbeAnswer = "onbekend";
  const overallRaw =
    (metadata
      ? firstDefined(metadata, ["overall_available", "overallAvailable"])
      : undefined) ??
    firstDefined(record, [
      "overallAvailable",
      "overall_available",
      "overall",
      "available",
    ]);
  if (typeof overallRaw === "boolean") overall = overallRaw ? "ja" : "nee";
  else if (typeof overallRaw === "string") overall = answerFrom(overallRaw);
  else if (typeof overallRaw === "object") {
    const overallRecord = asRecord(overallRaw);
    if (overallRecord) {
      overall = answerFrom(
        firstDefined(overallRecord, ["available", "ok", "status"]),
      );
    }
  }
  if (overall === "onbekend" && requests.length > 0) {
    const statuses = requests.filter((row) => !row.skipped);
    if (statuses.length > 0) {
      overall = statuses.some((row) => row.available === true) ? "ja" : "nee";
    }
  }
  return {
    errorClass: errorClass ?? loginTrace.errorClass ?? null,
    overall,
    loginTrace,
    requests,
    mapperHealth,
    questions,
  };
}

/** Validate/sanitize the refresh-test payload to the allowed non-secret keys. */
export function normalizeRefreshTestResult(
  raw: unknown,
): ProbeRefreshTestResult {
  const record = asRecord(raw) ?? {};
  const detail = cleanText(record["detail"]);
  const loginTrace = asRecord(record["loginTrace"]);
  return {
    ok: record["ok"] === true,
    refreshTokenPresent: record["refreshTokenPresent"] === true,
    rotated: record["rotated"] === true,
    ...(detail ? { detail } : {}),
    ...(loginTrace ? { loginTrace } : {}),
  };
}

/**
 * Merge the refresh-test outcome into a report copy (does not mutate): adds
 * `refreshTest` and updates the login-trace present/rotated flags so the saved
 * report shows the tested refresh.
 */
export function mergeRefreshTestIntoReport(
  raw: unknown,
  result: ProbeRefreshTestResult,
): Record<string, unknown> {
  const record = parseProbeReport(raw);
  if (!record) throw new Error("Ongeldig testrapport.");
  const safeResult = normalizeRefreshTestResult(result);
  const next: Record<string, unknown> = { ...record, refreshTest: safeResult };

  const refreshTraceSource = asRecord(result.loginTrace);
  const refreshTrace = asRecord(refreshTraceSource?.["refresh"]);
  const updateRefresh = (existing: unknown): Record<string, unknown> => {
    if (refreshTrace) return { ...refreshTrace };
    const base = asRecord(existing) ?? {};
    return {
      ...base,
      endpoint_host_path:
        cleanText(
          firstDefined(base, ["endpoint_host_path", "endpointHostPath"]),
        ) || "inloggen.somtoday.nl/oauth2/token",
      refresh_token_present: safeResult.refreshTokenPresent,
      refresh_rotated: safeResult.rotated,
    };
  };

  const coreLogin = asRecord(record["login"]);
  if (coreLogin) {
    next["login"] = {
      ...coreLogin,
      refresh: updateRefresh(coreLogin["refresh"]),
    };
  }
  const camelTrace = asRecord(record["loginTrace"]);
  if (camelTrace) {
    next["loginTrace"] = {
      ...camelTrace,
      refreshTokenPresent: safeResult.refreshTokenPresent,
      rotated: safeResult.rotated,
    };
  } else if (Object.prototype.hasOwnProperty.call(record, "login_trace")) {
    const snake = asRecord(record["login_trace"]);
    if (snake) {
      next["login_trace"] = {
        ...snake,
        refresh_token_present: safeResult.refreshTokenPresent,
        rotated: safeResult.rotated,
      };
    }
  }
  return next;
}

export interface SomtodayProbeAuthEvent {
  /** Monotonic sequence so repeated errors still trigger a new report. */
  seq: number;
  kind: "success" | "error";
  message?: string;
  failureReport?: unknown;
  loginTrace?: unknown;
}

/** Minimal local failure report when login fails before a server trace exists. */
export function fallbackLoginFailureReport(
  message?: string,
): Record<string, unknown> {
  const detail =
    typeof message === "string" ? message.trim().slice(0, 400) : "";
  return {
    kind: "login_failure",
    errorClass: "login_failed",
    loginTrace: {
      errorClass: "login_failed",
      ...(detail ? { error: detail } : {}),
    },
  };
}

/** Minimal local report when the probe run itself could not complete. */
export function fallbackProbeFailureReport(
  message?: string,
): Record<string, unknown> {
  const detail =
    typeof message === "string" ? message.trim().slice(0, 400) : "";
  return {
    kind: "probe_failure",
    errorClass: "probe_failed",
    ...(detail ? { detail } : {}),
  };
}

/** Dutch label for a tri-state answer. */
export function probeAnswerLabel(answer: ProbeAnswer): string {
  return answer === "ja" ? "Ja" : answer === "nee" ? "Nee" : "Onbekend";
}

/** Dutch status line for a refresh test result. */
export function refreshTestStatus(result: ProbeRefreshTestResult): string {
  if (result.ok) {
    return result.rotated
      ? "Verversen gelukt: het refresh-token is gewisseld."
      : "Verversen gelukt: het refresh-token is niet gewisseld.";
  }
  if (!result.refreshTokenPresent) {
    return "Verversen mislukt: er is geen refresh-token.";
  }
  const detail = result.detail?.trim();
  return `Verversen mislukt${detail ? `: ${detail}` : "."}`;
}
