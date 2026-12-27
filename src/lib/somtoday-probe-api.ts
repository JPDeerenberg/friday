/**
 * Somtoday test-mode transport wrappers (Stage 4b).
 *
 * Desktop talks to the feature-gated `somtoday_probe_*` Tauri commands; web
 * talks to the feature+env-gated `/api/somtoday/probe/*` routes. All calls
 * here are single attempts (no automatic retry — login/refresh tokens are
 * single-use) and never log tokens, passwords, codes or query strings.
 */

import { invoke } from "@tauri-apps/api/core";
import { WebApiError, type SessionTokens } from "./backend.ts";
import { recordSomtodayOperationError } from "./error-log.ts";
import { sessionProvider } from "./provider.ts";
import {
  normalizeRefreshTestResult,
  parseProbeReport,
  probeReportFilename,
  serializeProbeReport,
  type ProbeRefreshTestResult,
} from "./somtoday-probe.ts";
import {
  clearWebSession,
  loadWebSession,
  saveWebSession,
  webBackend,
} from "./web-session.ts";

function parseInvokeReport(raw: unknown): Record<string, unknown> {
  const report = parseProbeReport(raw);
  if (!report) throw new Error("Ongeldig testrapport ontvangen.");
  return report;
}

export async function isSomtodayProbeAvailableDesktop(): Promise<boolean> {
  try {
    return (await invoke("somtoday_probe_available")) === true;
  } catch {
    return false;
  }
}

export async function isSomtodayProbeAvailableWeb(): Promise<boolean> {
  try {
    return await webBackend().somtodayProbeAvailable();
  } catch {
    return false;
  }
}

export async function runSomtodayProbeDesktop(): Promise<
  Record<string, unknown>
> {
  try {
    return parseInvokeReport(await invoke("somtoday_probe_run"));
  } catch (e) {
    recordSomtodayOperationError("somtoday-probe", "probe", e, {
      source: "desktop-probe",
    });
    throw e;
  }
}

export async function somtodayProbeFailureReportDesktop(
  error?: string,
): Promise<Record<string, unknown>> {
  try {
    const raw = await invoke("somtoday_probe_failure_report", {
      error: error ?? null,
    });
    return parseInvokeReport(raw);
  } catch (e) {
    recordSomtodayOperationError("somtoday-probe", "failure-report", e, {
      source: "desktop-probe",
    });
    throw e;
  }
}

export async function somtodayProbeRefreshDesktop(): Promise<ProbeRefreshTestResult> {
  try {
    return normalizeRefreshTestResult(await invoke("somtoday_probe_refresh"));
  } catch (e) {
    recordSomtodayOperationError("somtoday-probe", "refresh-test", e, {
      source: "desktop-probe",
    });
    throw e;
  }
}

export async function somtodayProbeSaveDesktop(
  report: unknown,
): Promise<string> {
  return invoke<string>("somtoday_probe_save", {
    reportJson: serializeProbeReport(report),
  });
}

export async function runSomtodayProbeWeb(
  loginTrace?: unknown,
): Promise<Record<string, unknown>> {
  try {
    const tokens = await loadWebSession();
    if (!tokens || sessionProvider(tokens) !== "somtoday")
      throw new Error("Geen Somtoday-sessie gevonden. Log eerst in.");
    const raw = await webBackend().somtodayProbeRun(tokens, loginTrace);
    return parseInvokeReport(raw);
  } catch (e) {
    recordSomtodayOperationError("somtoday-probe", "probe", e, {
      source: "web-probe",
    });
    throw e;
  }
}

function triggerJsonDownload(filename: string, content: string): void {
  if (
    typeof document === "undefined" ||
    typeof URL.createObjectURL !== "function"
  )
    throw new Error("Downloaden is niet beschikbaar in deze omgeving.");
  const blob = new Blob([content], { type: "application/json" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  }
}

/** Web save: browser download of the redacted report JSON. */
export function somtodayProbeSaveWeb(report: unknown): string {
  const content = serializeProbeReport(report);
  const filename = probeReportFilename();
  triggerJsonDownload(filename, content);
  return filename;
}

export interface WebRefreshTestOutcome {
  result: ProbeRefreshTestResult;
  /** Fresh tokens are persisted by the helper; never rendered/logged. */
  tokens: SessionTokens | null;
}

/**
 * Web "test refresh": the existing `WebBackend.refresh` path for Somtoday
 * confirms server health first, sends exactly one refresh POST and marks
 * failures non-retryable. Rotated tokens are persisted via `saveWebSession`
 * before returning; a rejected grant clears the stored web session, a
 * transient failure keeps it.
 */
export async function runSomtodayWebRefreshTest(): Promise<WebRefreshTestOutcome> {
  let tokens: SessionTokens | null = null;
  try {
    tokens = await loadWebSession();
  } catch {
    tokens = null;
  }
  if (!tokens || sessionProvider(tokens) !== "somtoday") {
    recordSomtodayOperationError(
      "somtoday-probe",
      "refresh-test",
      "Niet ingelogd met Somtoday.",
      { source: "web-probe" },
    );
    return {
      result: {
        ok: false,
        refreshTokenPresent: false,
        rotated: false,
        detail: "Niet ingelogd met Somtoday.",
      },
      tokens: null,
    };
  }
  if (!tokens.refreshToken.trim()) {
    recordSomtodayOperationError(
      "somtoday-probe",
      "refresh-test",
      "Geen refresh-token aanwezig.",
      { source: "web-probe" },
    );
    return {
      result: {
        ok: false,
        refreshTokenPresent: false,
        rotated: false,
        detail: "Geen refresh-token aanwezig.",
      },
      tokens,
    };
  }
  try {
    const previousRefresh = tokens.refreshToken;
    const fresh = await webBackend().refresh(tokens);
    await saveWebSession(fresh);
    return {
      result: {
        ok: true,
        refreshTokenPresent: true,
        rotated: fresh.refreshToken !== previousRefresh,
      },
      tokens: fresh,
    };
  } catch (e) {
    recordSomtodayOperationError("somtoday-probe", "refresh-test", e, {
      source: "web-probe",
    });
    if (e instanceof WebApiError && e.status === 401) {
      await clearWebSession();
      return {
        result: {
          ok: false,
          refreshTokenPresent: true,
          rotated: false,
          detail: e.message || "Sessie verlopen, log opnieuw in.",
        },
        tokens: null,
      };
    }
    const message =
      e instanceof Error && e.message.trim()
        ? e.message.trim()
        : "Verversen mislukt, controleer je verbinding.";
    return {
      result: {
        ok: false,
        refreshTokenPresent: true,
        rotated: false,
        detail: message,
      },
      tokens,
    };
  }
}

/** Remove probe failure details from the web login error safely. */
export function extractWebProbeFailure(error: unknown): {
  report: Record<string, unknown> | null;
  loginTrace: unknown;
} {
  if (!(error instanceof WebApiError)) {
    return { report: null, loginTrace: undefined };
  }
  return {
    report: parseProbeReport(error.probeReport),
    loginTrace: error.loginTrace,
  };
}

/**
 * "Alles wissen" (Stage 6): full logout + local wipe via api.ts logout(),
 * so the probe screen and normal logout share the exact same wipe path
 * (keyring/session, every friday-* IndexedDB, localStorage keys, caches).
 */
export async function wipeSomtodayProbeDesktop(): Promise<void> {
  const { logout } = await import("./api.ts");
  await logout();
}

export async function wipeSomtodayProbeWeb(): Promise<void> {
  const { logout } = await import("./api.ts");
  await logout();
}
