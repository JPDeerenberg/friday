import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decodeSyncChunks,
  deriveSyncKey,
  describeLargestSyncEntries,
  encodeSyncDoc,
  measureSyncBudget,
  parseSyncChunk,
  SYNC_HARD_BUDGET_CHARS,
  SYNC_HARD_CHUNKS,
  SYNC_SOFT_BUDGET_CHARS,
  SYNC_SOFT_CHUNKS,
} from "./sync-codec.ts";
import {
  compactCalendarOverrides,
  compactFriendsStateForSync,
  MAX_SYNC_FRIENDS,
  MAX_SHARED_LESSONS_SYNC,
} from "./sync-merge.ts";
import {
  collectSyncedSettings,
  type SyncDoc,
  type SyncEntry,
} from "./sync-types.ts";
import { DEFAULT_SETTINGS } from "./stores.ts";
import type { FriendsState } from "./friends-state.ts";

function noise(seed: number, length: number): string {
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += String.fromCharCode(33 + (s % 90));
  }
  return out;
}

function entry(
  key: string,
  category: SyncEntry["category"],
  value: unknown,
): SyncEntry {
  return {
    key,
    category,
    rev: 1,
    updatedAt: 1_700_000_000_000,
    device: "device-a",
    clock: 1,
    value,
  };
}

function demoDoc(): SyncDoc {
  const entries: SyncEntry[] = [];
  const settings = collectSyncedSettings(
    DEFAULT_SETTINGS as unknown as Record<string, unknown>,
  );
  for (const [key, value] of Object.entries(settings)) {
    entries.push(entry(`settings.${key}`, "settings", value));
  }
  for (let i = 0; i < 8; i++) {
    entries.push(
      entry(`plan.plan-item-${i}`, "plan", {
        id: `plan-item-${i}`,
        title: `Blok ${i}: Wiskunde leren`,
        description: "Opgaven maken en samenvatting lezen",
        item_type: "study_block",
        start: `2026-12-${String(10 + i).padStart(2, "0")}T16:00:00`,
        end: `2026-12-${String(10 + i).padStart(2, "0")}T16:45:00`,
        status: "planned",
        urgency: 3,
        related_assignment_id: 1000 + i,
        related_calendar_event_id: null,
        related_subject: "Wiskunde",
        estimated_minutes: 45,
        duration_source: "subject_average",
        source: "auto",
        created_at: "2026-12-01T09:00:00",
        updated_at: "2026-12-01T09:00:00",
        completed_at: null,
      }),
    );
  }
  entries.push(
    entry("friends.state", "friends", {
      version: 1,
      myId: "me123456",
      myName: "Demo",
      lastShared: {
        signature: "sig",
        at: 1_700_000_000_000,
        windowStart: "2026-12-14",
        lessons: Array.from({ length: 40 }, (_, i) => ({
          day: i % 7,
          start: 510 + (i % 5) * 60,
          end: 570 + (i % 5) * 60,
          subject: "Wiskunde",
          teacher: "M. de Wit",
          room: "B2.14",
        })),
      },
      friends: Array.from({ length: 5 }, (_, idx) => ({
        id: `friend0${idx}`,
        name: `Vriend ${idx}`,
        nickname: "",
        enabled: true,
        importedAt: 1_700_000_000_000,
        snapshot: {
          id: `friend0${idx}`,
          name: `Vriend ${idx}`,
          createdAt: 1_700_000_000_000,
          windowStart: "2026-12-14",
          days: 14,
          lessons: Array.from({ length: 30 }, (_, i) => ({
            day: i % 14,
            start: 510 + (i % 5) * 60,
            end: 570 + (i % 5) * 60,
            subject: "Nederlands",
            teacher: "R. Jansen",
            room: "A1.06",
            homework: "Lezen blz. 20",
          })),
        },
      })),
    }),
  );
  entries.push(
    entry("chats.state", "chats", {
      conversations: Array.from({ length: 3 }, (_, c) => ({
        conversation: {
          id: `conv-${c}`,
          title: `Gesprek ${c}`,
          created_at: 1_700_000_000_000,
          updated_at: 1_700_000_000_000 + c,
        },
        messages: Array.from({ length: 12 }, (_, m) => ({
          id: `${c}-${m}`,
          conversation_id: `conv-${c}`,
          role: m % 2 ? "assistant" : "user",
          content: `Kun je me helpen met mijn planning voor week ${c}-${m}?`,
          created_at: 1_700_000_000_000 + m,
        })),
      })),
    }),
  );
  entries.push(
    entry("notes.state", "notes", {
      content: "Wiskunde: hoofdstuk 4 en 5 herhalen. "
        .repeat(100)
        .slice(0, 6000),
    }),
  );
  entries.push(
    entry(
      "xp.ledger.device-a",
      "quests",
      Array.from({ length: 100 }, (_, i) => ({
        id: `mission:dev-a:${i}`,
        t: 1_700_000_000_000 + i * 60_000,
        device: "device-a",
        seq: i + 1,
        kind: "mission",
        delta: 10,
        ref: "agenda_checked",
        prevHash: i === 0 ? "" : `prev${i}`,
        hash: `hash${i}`,
      })),
    ),
  );
  entries.push(
    entry("stocks.trades.device-a", "stocks", [
      {
        id: "trade:buy-1",
        kind: "buy",
        device: "device-a",
        t: 1_700_000_000_000,
        ticker: "KPN",
        qtyMicro: 50_000_000,
        priceMicro: 1_000_000,
        date: "2026-12-10",
        amountMicro: 50_000_000,
      },
    ]),
  );
  return {
    version: 2,
    docId: "friday-1-demo",
    schoolYear: "2026",
    device: "device-a",
    updatedAt: 1_700_000_000_000,
    entries,
  };
}

describe("S-6 sync document budget + compaction", () => {
  it("keeps demo-shaped documents comfortably under the 120/160 chunk budget, plain and encrypted", async () => {
    const doc = demoDoc();
    const plainChunks = await encodeSyncDoc(doc);
    const plain = measureSyncBudget(plainChunks);
    assert.equal(
      plain.totalChars,
      plainChunks.reduce((sum, c) => sum + c.length, 0),
    );
    assert.equal(plain.softExceeded, false, JSON.stringify(plain));
    assert.equal(plain.hardExceeded, false);
    const decoded = await decodeSyncChunks(
      plainChunks
        .map(parseSyncChunk)
        .filter((c): c is NonNullable<typeof c> => c !== null),
    );
    assert.deepEqual(decoded, doc);

    const key = await deriveSyncKey("budget-test-password");
    const encryptedChunks = await encodeSyncDoc(doc, key);
    const encrypted = measureSyncBudget(encryptedChunks);
    assert.equal(
      encrypted.totalChars,
      encryptedChunks.reduce((sum, c) => sum + c.length, 0),
    );
    assert.ok(
      encrypted.totalChars > plain.totalChars,
      "encrypted chunk length must be counted",
    );
    assert.ok(encrypted.maxChunkChars > plain.maxChunkChars);
    assert.equal(encrypted.hardExceeded, false, JSON.stringify(encrypted));
    assert.equal(SYNC_HARD_CHUNKS > SYNC_SOFT_CHUNKS, true);
    assert.equal(SYNC_HARD_BUDGET_CHARS > SYNC_SOFT_BUDGET_CHARS, true);
    const encryptedDecoded = await decodeSyncChunks(
      encryptedChunks
        .map(parseSyncChunk)
        .filter((c): c is NonNullable<typeof c> => c !== null),
      key,
    );
    assert.deepEqual(encryptedDecoded, doc);
  });

  it("detects soft/hard budget overflow and names the largest entries", async () => {
    const soft = measureSyncBudget(
      Array.from({ length: SYNC_SOFT_CHUNKS + 1 }, () => "x".repeat(1200)),
    );
    assert.equal(soft.softExceeded, true);
    assert.equal(soft.hardExceeded, false);
    const hard = measureSyncBudget(
      Array.from({ length: SYNC_HARD_CHUNKS + 1 }, () => "x".repeat(1200)),
    );
    assert.equal(hard.hardExceeded, true);

    const entries: SyncEntry[] = Array.from({ length: 260 }, (_, i) =>
      entry(`chats.big${i}`, "chats", noise(i + 1, 1000)),
    );
    const doc: SyncDoc = {
      version: 2,
      docId: "friday-1-big",
      schoolYear: "2026",
      device: "device-a",
      updatedAt: 1,
      entries,
    };
    const chunks = await encodeSyncDoc(doc);
    const report = measureSyncBudget(chunks);
    assert.equal(report.hardExceeded, true);
    const largest = describeLargestSyncEntries(entries, 2);
    assert.match(largest, /chats\.big/);
    assert.match(largest, /tekens/);
  });

  it("compacts friends/calendar blobs without mutating local state", () => {
    const friends = Array.from({ length: 30 }, (_, i) => ({
      id: `f${i}`,
      name: `Vriend ${i}`,
      nickname: "",
      enabled: true,
      importedAt: i,
      snapshot: {
        id: `f${i}`,
        name: `Vriend ${i}`,
        createdAt: i,
        windowStart: "2026-12-14",
        days: 14,
        lessons: Array.from({ length: 260 }, (_, j) => ({
          day: j % 14,
          start: 510,
          end: 570,
          subject: "Vak",
        })),
      },
    })) as unknown as FriendsState["friends"];
    const state: FriendsState = {
      version: 1,
      myId: "me000001",
      myName: "Ik",
      lastShared: {
        signature: "s",
        at: 1,
        windowStart: "2026-12-14",
        lessons: Array.from({ length: 260 }, (_, j) => ({
          day: j % 14,
          start: 510,
          end: 570,
          subject: "Vak",
        })),
      },
      friends,
    };
    const compact = compactFriendsStateForSync(state);
    assert.equal(compact?.friends.length, MAX_SYNC_FRIENDS);
    assert.equal(compact?.lastShared?.lessons.length, MAX_SHARED_LESSONS_SYNC);
    assert.equal(state.friends.length, 30, "input is not mutated");
    assert.equal(state.lastShared?.lessons.length, 260);

    const overrides: Record<string, string> = {};
    for (let i = 0; i < 800; i++) overrides[`event-${i}`] = `override-${i}`;
    const compactOverrides = compactCalendarOverrides(overrides);
    assert.ok(Object.keys(compactOverrides).length <= 500);
    assert.ok(JSON.stringify(compactOverrides).length <= 12_000);
    assert.ok(Object.keys(compactOverrides).length > 0);
    assert.equal(Object.keys(overrides).length, 800);
  });
});
