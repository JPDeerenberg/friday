/**
 * Shared test/toetsweek detection (single source of truth:
 * `shared/ai-spec/test-signals.json`).
 *
 * Rust twin: `src-tauri/src/ai/test_detection.rs` — same tokenisation
 * (split on non-alphanumeric), same matching (tokens case-insensitive,
 * uppercaseOnlyTokens only when written uppercase in the original,
 * negativePhrases on the lower-cased text), same output shape.
 */

import SIGNALS_JSON from "../../shared/ai-spec/test-signals.json" with { type: "json" };

export interface TestSignals {
  infoTypes: number[];
  tokens: string[];
  uppercaseOnlyTokens: string[];
  compoundSuffixes?: string[];
  compoundPrefixes?: string[];
  codePattern?: string;
  exclusions?: string[];
  negativePhrases: string[];
  lowSignalPhrases?: string[];
}

export interface TestDetectionInput {
  Type?: number | null;
  InfoType?: number | null;
  Opmerking?: string | null;
  Aantekening?: string | null;
  /** Homework text from a lesson (medium confidence). */
  Inhoud?: string | null;
  Omschrijving?: string | null;
  /** Assignment title (medium confidence). */
  Titel?: string | null;
}

export type TestSource =
  | "infotype"
  | "opmerking"
  | "aantekening"
  | "inhoud"
  | "omschrijving"
  | "titel"
  | "tekst"
  | null;

export type TestConfidence = "high" | "medium" | "low" | null;

export interface TestDetection {
  isTest: boolean;
  confidence: TestConfidence;
  source: TestSource;
  hint: string | null;
}

export function getTestSignals(): TestSignals {
  return SIGNALS_JSON as TestSignals;
}

/** Split on non-alphanumeric characters (unicode-aware, like Rust `char::is_alphanumeric`). */
function splitTokens(text: string): string[] {
  return text.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
}

function trimmedOrNull(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

interface TextSignal {
  kind: "signal" | "low" | null;
  hint: string | null;
}

/** Match exact tokens, compounds (luistertoets/toetsweek), codes (SO3). */
function textSignal(text: string, signals: TestSignals): TextSignal {
  const lower = text.toLowerCase();
  if (signals.negativePhrases.some((p) => lower.includes(p.toLowerCase()))) {
    return { kind: null, hint: null };
  }
  const rawTokens = splitTokens(text);
  const excluded = new Set(
    (signals.exclusions ?? []).map((e) => e.toLowerCase()),
  );
  const filteredRaw = rawTokens.filter((t) => !excluded.has(t.toLowerCase()));
  if (filteredRaw.length === 0) return { kind: null, hint: null };
  const lowerTokens = filteredRaw.map((t) => t.toLowerCase());
  if (
    (signals.lowSignalPhrases ?? []).some((p) =>
      lower.includes(p.toLowerCase()),
    )
  ) {
    return { kind: "low", hint: text.trim() };
  }
  if (signals.tokens.some((tok) => lowerTokens.includes(tok.toLowerCase()))) {
    return { kind: "signal", hint: text.trim() };
  }
  if (signals.uppercaseOnlyTokens.some((tok) => filteredRaw.includes(tok))) {
    return { kind: "signal", hint: text.trim() };
  }
  if (signals.codePattern) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(signals.codePattern);
    } catch {
      re = null;
    }
    if (re && filteredRaw.some((t) => re!.test(t))) {
      return { kind: "signal", hint: text.trim() };
    }
  }
  const suffixes = signals.compoundSuffixes ?? [];
  const prefixes = signals.compoundPrefixes ?? [];
  for (const token of lowerTokens) {
    if (
      suffixes.some((s) => token.length > s.length && token.endsWith(s)) ||
      prefixes.some((p) => token.length > p.length && token.startsWith(p))
    ) {
      return { kind: "signal", hint: text.trim() };
    }
  }
  return { kind: null, hint: null };
}

function result(
  confidence: TestConfidence,
  source: TestSource,
  hint: string | null,
): TestDetection {
  return {
    isTest: confidence === "high" || confidence === "medium",
    confidence,
    source,
    hint,
  };
}

/**
 * Detect whether a calendar event, lesson or assignment is a test.
 * Personal events (`Type === 1`) are always skipped. High = InfoType/lesson
 * note; medium = homework text/assignment title; low = "leren voor" only.
 */
export function detectTest(
  input: TestDetectionInput,
  signals: TestSignals = getTestSignals(),
): TestDetection {
  if ((input.Type ?? 0) === 1) return result(null, null, null);
  const opmerking = trimmedOrNull(input.Opmerking);
  const aantekening = trimmedOrNull(input.Aantekening);
  if (signals.infoTypes.includes(input.InfoType ?? 0)) {
    return result("high", "infotype", opmerking ?? aantekening ?? null);
  }
  if (opmerking !== null) {
    const s = textSignal(opmerking, signals);
    if (s.kind === "signal") return result("high", "opmerking", s.hint);
  }
  if (aantekening !== null) {
    const s = textSignal(aantekening, signals);
    if (s.kind === "signal") return result("high", "aantekening", s.hint);
  }
  const mediumFields: Array<[TestSource, string | null]> = [
    ["inhoud", trimmedOrNull(input.Inhoud)],
    ["omschrijving", trimmedOrNull(input.Omschrijving)],
    ["titel", trimmedOrNull(input.Titel)],
  ];
  for (const [source, text] of mediumFields) {
    if (text === null) continue;
    const s = textSignal(text, signals);
    if (s.kind === "signal") return result("medium", source, s.hint);
  }
  for (const [source, text] of [
    ...mediumFields,
    ["opmerking", opmerking] as [TestSource, string | null],
    ["aantekening", aantekening] as [TestSource, string | null],
  ]) {
    if (text === null) continue;
    const s = textSignal(text, signals);
    if (s.kind === "low") return result("low", source, s.hint);
  }
  return result(null, null, null);
}
