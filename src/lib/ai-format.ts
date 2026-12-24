/**
 * Compact plain-text tool results for the in-app AI assistant (WP3).
 *
 * Mirrors `src-tauri/src/ai/format.rs`: the shared cases in
 * `shared/ai-spec/format-cases.json` are run by both test suites.
 */

const DEFAULT_MAX_CHARS = 6000;
const DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

function charLen(s: string): number {
  return Array.from(s).length;
}

function capText(s: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function sanitize(s: string): string {
  return s
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\|/g, " ")
    .trim();
}

function normalizeText(s: string): string {
  const t = s.trim();
  const m = DATETIME_RE.exec(t);
  if (m) return `${m[1]} ${m[2]}`;
  return sanitize(t);
}

function scalarText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return normalizeText(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const json = JSON.stringify(v);
  return json === undefined ? "" : sanitize(json);
}

// Column names ending in "id" (Id, id, OpdrachtId, vak_id, …) stay even when
// empty in every row.
function isIdColumn(key: string): boolean {
  return /id$/i.test(key);
}

interface TableData {
  header: string;
  rows: string[];
}

function tableFrom(items: Record<string, unknown>[]): TableData | null {
  const cols: string[] = [];
  const seen = new Set<string>();
  const maps: Map<string, string>[] = [];
  for (const item of items) {
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(item)) {
      if (isPlainObject(v)) {
        for (const [ck, cv] of Object.entries(v)) {
          const key = `${k}.${ck}`;
          if (!seen.has(key)) {
            seen.add(key);
            cols.push(key);
          }
          map.set(key, scalarText(cv));
        }
      } else {
        if (!seen.has(k)) {
          seen.add(k);
          cols.push(k);
        }
        map.set(k, scalarText(v));
      }
    }
    maps.push(map);
  }
  const keep = cols.filter(
    (c) => isIdColumn(c) || maps.some((m) => (m.get(c) ?? "") !== ""),
  );
  if (keep.length === 0) return null;
  return {
    header: keep.join("|"),
    rows: maps.map((m) => keep.map((c) => m.get(c) ?? "").join("|")),
  };
}

type Block =
  | { kind: "line"; text: string }
  | { kind: "table"; key: string | null; header: string; rows: string[] };

function renderTable(
  b: Extract<Block, { kind: "table" }>,
  kept: number,
): string {
  const lines: string[] = [];
  if (b.key !== null) lines.push(`${b.key}:`);
  lines.push(b.header);
  for (let i = 0; i < kept; i++) lines.push(b.rows[i]);
  const dropped = b.rows.length - kept;
  if (dropped > 0) lines.push(`(+${dropped} meer; gebruik offset)`);
  return lines.join("\n");
}

function renderBlocks(blocks: Block[], kept: number[]): string {
  return blocks
    .map((b, i) => (b.kind === "line" ? b.text : renderTable(b, kept[i])))
    .join("\n");
}

function trimBlocks(blocks: Block[], maxChars: number): string {
  const kept = blocks.map((b) => (b.kind === "table" ? b.rows.length : 0));
  if (charLen(renderBlocks(blocks, kept)) <= maxChars)
    return renderBlocks(blocks, kept);

  // Drop whole rows from the end (last table first), adding the offset hint.
  for (let idx = blocks.length - 1; idx >= 0; idx--) {
    if (charLen(renderBlocks(blocks, kept)) <= maxChars) break;
    const b = blocks[idx];
    if (b.kind !== "table" || kept[idx] === 0 || b.rows.length === 0) continue;
    const total = b.rows.length;
    kept[idx] = 0;
    if (charLen(renderBlocks(blocks, kept)) > maxChars) continue;
    let lo = 0;
    let hi = total - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      kept[idx] = mid;
      if (charLen(renderBlocks(blocks, kept)) <= maxChars) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    kept[idx] = best;
  }
  const out = renderBlocks(blocks, kept);
  return charLen(out) > maxChars ? capText(out, maxChars) : out;
}

function objectBlocks(obj: Record<string, unknown>): Block[] {
  const blocks: Block[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v) && v.length > 0 && v.every(isPlainObject)) {
      const table = tableFrom(v);
      if (table) {
        blocks.push({
          kind: "table",
          key: k,
          header: table.header,
          rows: table.rows,
        });
        continue;
      }
    }
    const txt = Array.isArray(v) && v.length === 0 ? "[]" : scalarText(v);
    blocks.push({
      kind: "line",
      text: txt === "" ? `${k}:` : `${k}: ${txt}`,
    });
  }
  return blocks;
}

export function formatResult(
  value: unknown,
  maxChars: number = DEFAULT_MAX_CHARS,
): string {
  if (value === null || value === undefined) {
    return value === null ? capText("null", maxChars) : "";
  }
  if (typeof value === "string") return capText(value, maxChars);
  if (typeof value !== "object") return capText(String(value), maxChars);

  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(isPlainObject)) {
      const table = tableFrom(value);
      if (table) {
        return trimBlocks(
          [
            {
              kind: "table",
              key: null,
              header: table.header,
              rows: table.rows,
            },
          ],
          maxChars,
        );
      }
    }
    return capText(JSON.stringify(value) ?? "[]", maxChars);
  }

  const obj = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, "error")) {
    return capText(JSON.stringify(value) ?? "", maxChars);
  }
  const blocks = objectBlocks(obj);
  if (blocks.length === 0) return capText("{}", maxChars);
  return trimBlocks(blocks, maxChars);
}
