/**
 * End-to-end sync simulation harness: a fake Magister calendar plus simulated
 * Friday devices whose localStorage and IndexedDB persist to disk between
 * steps. Every device step runs in a fresh Node process (app stores are module
 * singletons). See sync-e2e-child.ts for the child side.
 */
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeSyncChunks,
  encodeSyncDoc,
  parseSyncChunk,
} from "./sync-codec.ts";
import { SYNC_DESCRIPTION } from "./sync-types.ts";
import type {
  SyncDoc,
  SyncEntry,
  SyncResult,
  SyncStatus,
} from "./sync-types.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const HOOK_REGISTER = path.join(HERE, "test-hooks-register.ts");
const CHILD = path.join(HERE, "sync-e2e-child.ts");

export const E2E_SYNC_DATE = (() => {
  const now = new Date();
  const year = now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
  return `${year}-09-01`;
})();

export interface FakeCalendarEvent {
  Id: number;
  Start: string;
  Einde: string;
  Omschrijving: string;
  Inhoud: string;
  Links: Array<{ Rel: string; Href: string }>;
}

export interface DeviceOptions {
  /** Harness handle (also the default sync + XP device id). */
  id: string;
  /** Sync document device id (tie-breaker); defaults to id. */
  syncDeviceId?: string;
  /** XP ledger / stock segment device id; defaults to id. */
  xpDeviceId?: string;
  syncDate?: string;
  categories?: Record<string, { enabled: boolean }>;
  /** Synced user settings seeded into user_settings (merged over defaults). */
  settings?: Record<string, unknown>;
  /** Extra raw localStorage entries seeded before the first step. */
  localStorage?: Record<string, string>;
}

export interface SyncRunResult {
  ok: boolean;
  error?: string;
  result?: SyncResult;
  status: SyncStatus;
  logAtOk?: boolean | null;
  meta: Record<string, unknown>;
}

export interface SnapshotResult {
  settings: Record<string, unknown>;
  notes: string;
  notesRevision: number;
  xp: number;
  ledger: unknown[];
  trades: unknown[];
  friends: any;
  cards: any;
  ownCardsMeta: any;
  casino: any;
  casinoOwn: any;
  casinoBase: any;
  questState: any;
  meta: Record<string, unknown>;
  syncSettings: Record<string, unknown> | null;
  backup: unknown;
  orphans: { version?: number; records?: unknown[] } | null;
  syncLog: any[];
}

export class SyncHarness {
  readonly root: string;
  readonly calendarFile: string;
  private devices = new Map<string, string>();

  constructor() {
    this.root = mkdtempSync(path.join(os.tmpdir(), "friday-sync-e2e-"));
    this.calendarFile = path.join(this.root, "calendar.json");
    writeFileSync(this.calendarFile, "[]");
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  createDevice(options: DeviceOptions): string {
    const dir = path.join(this.root, `device-${options.id}`);
    mkdirSync(dir, { recursive: true });
    const deviceId = options.syncDeviceId ?? options.id;
    const xpDeviceId = options.xpDeviceId ?? options.id;
    const ls: Record<string, string> = {};
    if (options.settings) {
      ls.user_settings = JSON.stringify(options.settings);
    }
    ls.friday_sync_settings_v1 = JSON.stringify({
      enabled: true,
      date: options.syncDate ?? E2E_SYNC_DATE,
      remoteDate: null,
      deviceId,
      encrypted: false,
      remoteEncrypted: false,
      categories: options.categories ?? {},
      lastSyncAt: null,
      lastError: null,
    });
    ls.friday_device_id_v1 = xpDeviceId;
    Object.assign(ls, options.localStorage ?? {});
    writeFileSync(path.join(dir, "localStorage.json"), JSON.stringify(ls));
    writeFileSync(path.join(dir, "indexeddb.json"), "[]");
    this.devices.set(options.id, dir);
    return options.id;
  }

  private run(
    device: string,
    op: string,
    args: Record<string, unknown> = {},
  ): any {
    const dir = this.devices.get(device);
    if (!dir) throw new Error(`onbekend testapparaat: ${device}`);
    const resultFile = path.join(dir, "result.json");
    try {
      rmSync(resultFile);
    } catch {
      // first run
    }
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        HOOK_REGISTER,
        CHILD,
        dir,
        JSON.stringify({ op, args, calendarFile: this.calendarFile }),
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    if (child.error) throw child.error;
    let parsed: { ok: boolean; result?: any; error?: string };
    try {
      parsed = JSON.parse(readFileSync(resultFile, "utf8"));
    } catch {
      throw new Error(
        `testapparaat ${device} gaf geen resultaat (exit ${child.status}):\n${child.stderr}\n${child.stdout}`,
      );
    }
    if (!parsed.ok) {
      throw new Error(
        `testapparaat ${device} (${op}) faalde:\n${parsed.error}`,
      );
    }
    return parsed.result;
  }

  sync(
    device: string,
    opts: {
      personId?: number;
      direction?: "both" | "push" | "pull";
      failCalendar?: string[];
      calendarFault?: {
        storeThenFailCreate?: boolean;
        failDelete?: boolean;
      };
    } = {},
  ): SyncRunResult {
    return this.run(device, "sync", opts);
  }

  updateSettings(device: string, patch: Record<string, unknown>): void {
    this.run(device, "updateSettings", { patch });
  }

  saveNotes(device: string, content: string): void {
    this.run(device, "saveNotes", { content });
  }

  awardXp(
    device: string,
    amount: number,
    opts: Record<string, unknown> = {},
  ): any {
    return this.run(device, "awardXp", { amount, opts });
  }

  buyStock(device: string, args: Record<string, unknown>): any {
    return this.run(device, "buyStock", args);
  }

  sellStock(device: string, args: Record<string, unknown>): any {
    return this.run(device, "sellStock", args);
  }

  snapshot(device: string, settingsKeys?: string[]): SnapshotResult {
    return this.run(device, "snapshot", { settingsKeys });
  }

  friendOp(
    device: string,
    op: string,
    args: Record<string, unknown> = {},
  ): any {
    return this.run(device, "friendOp", { op, ...args });
  }

  cardsOp(device: string, op: string, args: Record<string, unknown> = {}): any {
    return this.run(device, "cardsOp", { op, ...args });
  }

  casinoOp(
    device: string,
    hands: Array<{
      result: "win" | "lose" | "push" | "blackjack";
      totalWager: number;
      payout: number;
    }>,
  ): any {
    return this.run(device, "casinoOp", { hands });
  }

  questOp(device: string, op: string, args: Record<string, unknown> = {}): any {
    return this.run(device, "questOp", { op, ...args });
  }

  readCalendar(): FakeCalendarEvent[] {
    try {
      return JSON.parse(
        readFileSync(this.calendarFile, "utf8"),
      ) as FakeCalendarEvent[];
    } catch {
      return [];
    }
  }

  setCalendarEvents(events: FakeCalendarEvent[]): void {
    writeFileSync(this.calendarFile, JSON.stringify(events));
  }

  private nextEventId(events: FakeCalendarEvent[]): number {
    return events.reduce((max, e) => Math.max(max, e.Id), 0) + 1;
  }

  /** Replace the remote chunk events with raw chunks (no index event). */
  setRawSyncChunkEvents(chunks: string[], date: string = E2E_SYNC_DATE): void {
    const events = this.readCalendar().filter(
      (event) => event.Omschrijving !== SYNC_DESCRIPTION,
    );
    let id = this.nextEventId(events);
    const base = new Date(`${date}T04:00:00`);
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:00`;
    for (let i = 0; i < chunks.length; i++) {
      const start = new Date(base.getTime() + i * 60_000);
      const end = new Date(start.getTime() + 60_000);
      events.push({
        Id: id,
        Start: iso(start),
        Einde: iso(end),
        Omschrijving: SYNC_DESCRIPTION,
        Inhoud: chunks[i],
        Links: [{ Rel: "Self", Href: `/api/personen/1/afspraken/${id}` }],
      });
      id += 1;
    }
    writeFileSync(this.calendarFile, JSON.stringify(events));
  }

  /** Replace the remote chunk events with a document (used to seed tests). */
  async setRemoteDoc(
    entries: SyncEntry[],
    opts: {
      date?: string;
      device?: string;
      updatedAt?: number;
      payloadSize?: number;
    } = {},
  ): Promise<SyncDoc> {
    const date = opts.date ?? E2E_SYNC_DATE;
    const updatedAt = opts.updatedAt ?? Date.now();
    const doc: SyncDoc = {
      version: 2,
      docId: `friday-1-${updatedAt}-seed`,
      schoolYear: String(Number(date.slice(0, 4))),
      device: opts.device ?? "seed-device",
      updatedAt,
      entries,
    };
    const chunks = await encodeSyncDoc(doc, null, opts.payloadSize ?? 1200);
    const old = this.readCalendar().filter(
      (event) => event.Omschrijving !== SYNC_DESCRIPTION,
    );
    let id = this.nextEventId(old);
    const base = new Date(`${date}T04:00:00`);
    for (let i = 0; i < chunks.length; i++) {
      const start = new Date(base.getTime() + i * 60_000);
      const end = new Date(start.getTime() + 60_000);
      const iso = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:00`;
      old.push({
        Id: id,
        Start: iso(start),
        Einde: iso(end),
        Omschrijving: SYNC_DESCRIPTION,
        Inhoud: chunks[i],
        Links: [{ Rel: "Self", Href: `/api/personen/1/afspraken/${id}` }],
      });
      id += 1;
    }
    writeFileSync(this.calendarFile, JSON.stringify(old));
    return doc;
  }

  async readRemoteDoc(): Promise<SyncDoc | null> {
    const byDoc = new Map<string, ReturnType<typeof parseSyncChunk>[]>();
    for (const event of this.readCalendar()) {
      if (event.Omschrijving !== SYNC_DESCRIPTION) continue;
      const chunk = parseSyncChunk(event.Inhoud ?? "");
      if (!chunk) continue;
      const list = byDoc.get(chunk.docId) ?? [];
      list.push(chunk);
      byDoc.set(chunk.docId, list);
    }
    let best: SyncDoc | null = null;
    for (const chunks of byDoc.values()) {
      const valid = chunks.filter(
        (c): c is NonNullable<typeof c> => c !== null,
      );
      const doc = await decodeSyncChunks(valid, null);
      if (doc && (!best || doc.updatedAt > best.updatedAt)) best = doc;
    }
    return best;
  }
}
