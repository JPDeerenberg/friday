/**
 * Circuit breaker voor de webversie.
 *
 * De web-api (Render free tier) kan slapen of tijdelijk onbereikbaar zijn.
 * Zonder breaker wacht elke leesactie eerst `LIVE_TIMEOUT_MS` (15 s) voordat
 * de bewaarde kopie verschijnt. Deze module onthoudt dat de server down is,
 * laat leesacties meteen de kopie tonen en probeert het later opnieuw via
 * `GET /health`.
 *
 * De toestandsmachine is puur (tijd en fouten worden ingevoerd), zodat de
 * overgangen los te testen zijn. Alleen de kleine store-laag hieronder houdt
 * de globale toestand bij en telt `serverEpoch` op wanneer de server terug is.
 */

import { writable } from "svelte/store";

/** Na zoveel opeenvolgende verbindingsfouten gaat de breaker open. */
export const WEB_CIRCUIT_FAILURE_THRESHOLD = 2;
/** Eerste wachttijd terwijl de server down is. */
export const WEB_CIRCUIT_OPEN_MS = 60_000;
/** Elke mislukte probe verdubbelt de wachttijd, tot deze bovengrens. */
export const WEB_CIRCUIT_MAX_OPEN_MS = 5 * 60_000;
/** Timeout van de health-probe zelf. */
export const HEALTH_PROBE_TIMEOUT_MS = 4_000;

export type WebCircuitState = "closed" | "open";

export interface WebCircuitSnapshot {
  status: WebCircuitState;
  /** Opeenvolgende verbindingsfouten sinds de laatste geslaagde aanvraag. */
  failures: number;
  /** Epoch-ms tot wanneer de breaker open blijft (0 als hij dicht is). */
  openUntil: number;
  /** Epoch-ms wanneer de volgende health-probe mag (0 als hij dicht is). */
  nextProbeAt: number;
  /** Laatste foutmelding, alleen voor diagnose in de UI/logs. */
  lastError: string | null;
  /** Duur van het huidige (of laatst gebruikte) open-venster. */
  openMs: number;
}

export function createWebCircuit(): WebCircuitSnapshot {
  return {
    status: "closed",
    failures: 0,
    openUntil: 0,
    nextProbeAt: 0,
    lastError: null,
    openMs: WEB_CIRCUIT_OPEN_MS,
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  if (error && typeof error === "object") {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return `HTTP ${status}`;
  }
  try {
    return String(error);
  } catch {
    return "onbekende fout";
  }
}

/**
 * Een verbindingsfout (netwerk, time-out, status 0/502/503/504) registreren.
 * 401/429 horen hier nooit te komen: die betekenen dat de server antwoordt.
 */
export function recordWebFailure(
  state: WebCircuitSnapshot,
  error: unknown,
  now = Date.now(),
): WebCircuitSnapshot {
  const lastError = errorText(error);

  // Al open: dit is een mislukte probe (of een request die nog liep). Alleen
  // een probe die op zijn tijd was mag het venster verdubbelen.
  if (state.status === "open") {
    if (now < state.nextProbeAt) return { ...state, lastError };
    return recordWebProbeFailure(state, error, now);
  }

  const failures = state.failures + 1;
  if (failures < WEB_CIRCUIT_FAILURE_THRESHOLD) {
    return { ...state, failures, lastError };
  }

  return {
    status: "open",
    failures,
    openUntil: now + WEB_CIRCUIT_OPEN_MS,
    nextProbeAt: now + WEB_CIRCUIT_OPEN_MS,
    lastError,
    openMs: WEB_CIRCUIT_OPEN_MS,
  };
}

/** Een geslaagde aanvraag (of health-probe) sluit de breaker en reset alles. */
export function recordWebSuccess(
  _state: WebCircuitSnapshot,
  _now = Date.now(),
): WebCircuitSnapshot {
  return createWebCircuit();
}

/** Mislukte health-probe: verdubbel het wachttvenster, tot 5 minuten. */
export function recordWebProbeFailure(
  state: WebCircuitSnapshot,
  error: unknown,
  now = Date.now(),
): WebCircuitSnapshot {
  const openMs = Math.min(
    Math.max(state.openMs, WEB_CIRCUIT_OPEN_MS) * 2,
    WEB_CIRCUIT_MAX_OPEN_MS,
  );
  return {
    status: "open",
    failures: state.failures,
    openUntil: now + openMs,
    nextProbeAt: now + openMs,
    lastError: errorText(error),
    openMs,
  };
}

/** Mag er nu een gewone aanvraag naar de API? */
export function isWebCircuitClosed(state: WebCircuitSnapshot): boolean {
  return state.status === "closed";
}

/** Is de health-probe nu aan de beurt? */
export function isHealthProbeDue(
  state: WebCircuitSnapshot,
  now = Date.now(),
): boolean {
  return state.status === "open" && now >= state.nextProbeAt;
}

/** Milliseconden tot de volgende probe (0 als hij niet open is). */
export function nextHealthProbeDelay(
  state: WebCircuitSnapshot,
  now = Date.now(),
): number {
  if (state.status !== "open") return 0;
  return Math.max(0, state.nextProbeAt - now);
}

// ─── Globale toestand voor de app ───────────────────────────────────

let current = createWebCircuit();

/** Live meekijken in de banner/instellingen. */
export const webCircuit = writable<WebCircuitSnapshot>(current);
/** Telt op wanneer de server terugkomt; pagina's kunnen dan verversen. */
export const serverEpoch = writable(0);

function publish(next: WebCircuitSnapshot): void {
  const wasOpen = current.status === "open";
  current = next;
  webCircuit.set(next);
  if (wasOpen && next.status === "closed") {
    serverEpoch.update((n) => n + 1);
  }
}

export function getWebCircuit(): WebCircuitSnapshot {
  return current;
}

/** Is de server volgens de breaker onbereikbaar? */
export function isWebServerDown(): boolean {
  return current.status === "open";
}

/** Mag een gewone API-aanvraag nu vertrekken? */
export function canReachWebServer(): boolean {
  return current.status === "closed";
}

export function noteWebServerFailure(error: unknown): void {
  publish(recordWebFailure(current, error));
}

export function noteWebServerSuccess(): void {
  if (
    current.status === "closed" &&
    current.failures === 0 &&
    current.lastError === null
  ) {
    return;
  }
  publish(recordWebSuccess(current));
}

/** Bij een `online`-event: ga er vanuit dat de server weer bereikbaar is. */
export function resetWebCircuit(): void {
  publish(recordWebSuccess(current));
}

export function nextWebProbeDelay(now = Date.now()): number {
  return nextHealthProbeDelay(current, now);
}

export function healthProbeDue(now = Date.now()): boolean {
  return isHealthProbeDue(current, now);
}

export interface HealthProbeOptions {
  fetchImpl?: typeof fetch;
  now?: number;
  timeoutMs?: number;
  /**
   * Probe regardless of the breaker schedule (used before spending a
   * single-use Somtoday refresh token). Without this the probe only runs
   * when the breaker is open and due for its scheduled health probe.
   */
  force?: boolean;
}

/**
 * Probeer `GET <healthUrl>` (zonder auth, buiten `withServerStartingRetry`).
 * Elke response onder 500 bewijst dat de API-origin antwoordt; een 502/503/504
 * of netwerkfout houdt de breaker open en verdubbelt de wachttijd.
 */
export async function probeServerHealth(
  healthUrl: string,
  opts: HealthProbeOptions = {},
): Promise<boolean> {
  const now = opts.now ?? Date.now();
  if (!opts.force && !isHealthProbeDue(current, now)) return false;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
  let signal: AbortSignal | undefined;
  try {
    signal =
      typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
  } catch {
    signal = undefined;
  }

  let res: Response;
  try {
    res = await fetchImpl(healthUrl, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal,
    });
  } catch (e) {
    publish(recordWebFailure(current, e));
    return false;
  }

  if (res.status >= 200 && res.status < 500) {
    publish(recordWebSuccess(current));
    return true;
  }

  publish(
    recordWebFailure(
      current,
      Object.assign(new Error(`health HTTP ${res.status}`), {
        status: res.status,
      }),
    ),
  );
  return false;
}

/** Alleen voor tests: begin met een schone breaker en epoch 0. */
export function __resetWebCircuitForTests(): void {
  current = createWebCircuit();
  webCircuit.set(current);
  serverEpoch.set(0);
}

/** Alleen voor tests: zet de globale toestand (bv. probe-tijd in het verleden). */
export function __setWebCircuitForTests(next: WebCircuitSnapshot): void {
  current = next;
  webCircuit.set(current);
}
