/**
 * Model profiles: hard context budgets per provider/model class.
 *
 * Single source of truth is `shared/ai-spec/profiles.json`; Rust reads the
 * same file (`src-tauri/src/ai/profile.rs`) and `ai-profile.test.ts` keeps
 * the two loaders in step. Small Groq/8B-class models get `lite`, everything
 * else `standard` unless the user overrides the mode.
 */

import PROFILES_JSON from "../../shared/ai-spec/profiles.json" with { type: "json" };

export type AiProfileName = "lite" | "standard" | "full";
export type AiMode = "auto" | AiProfileName;

export interface AiProfile {
  name: AiProfileName;
  /** Target for system + tools + history + user message; 0 = unchanged. */
  inputTargetTokens: number;
  historyTokens: number;
  toolResultMaxChars: number;
  turnMaxChars: number;
  maxTokens: number;
  maxTools: number;
  maxRounds: number;
  /** Default per-minute token budget; null = unlimited/unknown. */
  tpm: number | null;
  temperature: number;
  /** false = force sequential; null = provider default (full profile). */
  parallelToolCalls: boolean | null;
  prompt: "core" | "packs" | "full";
  historySummary: "deterministic" | "llm";
}

interface ProfilesFile {
  version: number;
  default: AiProfileName;
  profiles: Record<AiProfileName, AiProfile>;
  auto: {
    providers: Record<string, AiProfileName>;
    modelPattern: string;
    default: AiProfileName;
  };
}

const SPEC = PROFILES_JSON as ProfilesFile;

export function getProfile(name: AiProfileName): AiProfile {
  return SPEC.profiles[name] ?? SPEC.profiles[SPEC.default];
}

export function isAiMode(value: unknown): value is AiMode {
  return (
    value === "auto" ||
    value === "lite" ||
    value === "standard" ||
    value === "full"
  );
}

/**
 * Resolve the active profile. `userSetting` is the AI-mode override
 * ("auto" by default); auto uses the provider map, then the model regex.
 */
export function pickProfile(
  provider: string,
  model: string,
  userSetting: string = "auto",
): AiProfile {
  if (isAiMode(userSetting) && userSetting !== "auto") {
    return getProfile(userSetting);
  }
  const byProvider = SPEC.auto.providers[provider.toLowerCase()];
  if (byProvider) return getProfile(byProvider);
  if (SPEC.auto.modelPattern) {
    try {
      if (new RegExp(SPEC.auto.modelPattern, "i").test(model)) {
        return getProfile("lite");
      }
    } catch {
      // A malformed pattern must never break chat; fall back to the default.
    }
  }
  return getProfile(SPEC.auto.default);
}

/** One step leaner on context overflow; `lite` is the floor. */
export function downgrade(profile: AiProfile): AiProfile {
  if (profile.name === "full") return getProfile("standard");
  if (profile.name === "standard") return getProfile("lite");
  return profile;
}

export function profileNames(): AiProfileName[] {
  return ["lite", "standard", "full"];
}

/** Persisted user preference (localStorage); missing/invalid means auto. */
export function loadAiMode(): AiMode {
  try {
    const raw = globalThis.localStorage?.getItem("friday-ai-mode");
    return isAiMode(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

export function saveAiMode(mode: AiMode): void {
  try {
    globalThis.localStorage?.setItem("friday-ai-mode", mode);
  } catch {
    // Private mode — auto mode still applies this session.
  }
}
