/**
 * In-app "Nieuw in Friday" source (D7/D10).
 *
 * One Dutch changelog is the single source of truth; the release workflow
 * uses the same file for the GitHub release body and Fastlane. This module
 * only reads the newest section from the bundled raw file.
 */
export interface ChangelogEntry {
  version: string;
  body: string;
}

/** Return every `## x.y.z` section, newest first (file order). */
export function parseChangelog(text: string): ChangelogEntry[] {
  const lines = text.split(/\r?\n/);
  const entries: ChangelogEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^##\s+(\d+\.\d+\.\d+)\s*$/.exec(lines[i]);
    if (!match) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^##\s+/.test(lines[j])) {
        end = j;
        break;
      }
    }
    entries.push({
      version: match[1],
      body: lines
        .slice(i + 1, end)
        .join("\n")
        .trim(),
    });
  }
  return entries;
}

export function latestChangelog(text: string): ChangelogEntry | null {
  return parseChangelog(text)[0] ?? null;
}
