import { z } from "zod";
import type { TaskGroup } from "./types";

export const SNAPSHOT_TTL = 7 * 24 * 60 * 60 * 1000;
export const SNAPSHOT_LIMIT = 2 * 1024 * 1024;
export const IDLE_LIMIT = 5 * 60 * 1000;
const DB = "sway-task-snapshots-v1";
const quarantineKey = "sway-task-snapshots-quarantined";
const nullable = z.string().nullable();
const taskSchema = z.object({
  id: z.string(), title: z.string(), description: nullable, project_id: nullable,
  priority: z.number(), status: z.enum(["pending", "completed"]), due_at: nullable, due_date: nullable,
  start_at: nullable, end_at: nullable, end_date: nullable, reminder_minutes_before: z.number().nullable(),
  recurrence_rule: nullable, recurrence_timezone: nullable, recurrence_parent_id: nullable,
  google_event_id: nullable, source: z.enum(["sway", "google"]), completed_at: nullable,
  created_at: z.string(), updated_at: z.string(), deleted_at: nullable, is_preview: z.boolean(),
}).strict();
const schema = z.object({
  version: z.literal(1), userId: z.string(), timezone: z.string(), fetchedAt: z.number(),
  groups: z.array(z.object({ label: z.string(), overdue: z.boolean(), tasks: z.array(taskSchema), has_more: z.boolean().optional() }).strict()),
}).strict();
export type TaskSnapshot = z.infer<typeof schema>;
const worklogSchema = z.object({
  version: z.literal(1), userId: z.string(), timezone: z.string(), fetchedAt: z.number(),
  today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.number().int().min(0).max(23), end: z.number().int().min(1).max(24),
  goal: z.number().int().min(1).max(168).nullable().default(null),
  entries: z.array(z.object({ entry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), hour_slot: z.number().int().min(0).max(23), note: z.string().max(2000) }).strict()),
}).strict();
export type WorklogSnapshot = z.infer<typeof worklogSchema>;
export function validWorklogSnapshot(value: unknown, userId: string, timezone: string): WorklogSnapshot | null {
  try {
    if (new TextEncoder().encode(JSON.stringify(value)).length > SNAPSHOT_LIMIT) return null;
    const result = worklogSchema.safeParse(value);
    if (!result.success) return null;
    const item = result.data;
    return item.userId === userId && item.timezone === timezone && item.fetchedAt <= Date.now() && Date.now() - item.fetchedAt < SNAPSHOT_TTL ? item : null;
  } catch { return null; }
}
type Fence = { revision: number; pendingUntil: number };
type SnapshotKind = "tasks" | "worklog";
type Meta = Fence & { owner: string | null; enabled: boolean; worklog?: Fence };
export type SnapshotTicket = { userId: string; revision: number; kind: SnapshotKind };
const initialMeta: Meta = { owner: null, revision: 0, enabled: true, pendingUntil: 0 };

export function validSnapshot(value: unknown, userId: string, timezone: string, now = Date.now()): TaskSnapshot | null {
  try {
    if (new TextEncoder().encode(JSON.stringify(value)).length > SNAPSHOT_LIMIT) return null;
    const result = schema.safeParse(value);
    if (!result.success) return null;
    const item = result.data;
    return item.userId === userId && item.timezone === timezone && item.fetchedAt <= now && now - item.fetchedAt < SNAPSHOT_TTL ? item : null;
  } catch { return null; }
}

function quarantined() {
  try { return localStorage.getItem(quarantineKey) === "true"; } catch { return true; }
}
export function quarantineSnapshots() {
  try { localStorage.setItem(quarantineKey, "true"); } catch { /* Storage is inaccessible; no saved view is loaded. */ }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => { expired = true; reject(new Error("Saved task storage is unavailable.")); }, 1000);
    let request: IDBOpenDBRequest;
    try { request = indexedDB.open(DB, 1); }
    catch (error) { clearTimeout(timer); reject(error); return; }
    request.onupgradeneeded = () => {
      request.result.createObjectStore("meta");
      request.result.createObjectStore("snapshots");
    };
    request.onerror = request.onblocked = () => { clearTimeout(timer); expired = true; reject(new Error("Saved task storage is unavailable.")); };
    request.onsuccess = () => {
      clearTimeout(timer);
      if (expired) request.result.close(); else resolve(request.result);
    };
  });
}

async function transaction<T>(work: (meta: Meta, saveMeta: (value: Meta) => void, snapshots: IDBObjectStore, finish: (value: T) => void) => void): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(["meta", "snapshots"], "readwrite");
      let result: T;
      const timer = setTimeout(() => { tx.abort(); }, 1000);
      tx.oncomplete = () => { clearTimeout(timer); resolve(result); };
      tx.onerror = tx.onabort = () => { clearTimeout(timer); reject(new Error("Unable to access saved tasks.")); };
      const metaStore = tx.objectStore("meta");
      const request = metaStore.get("state");
      request.onsuccess = () => {
        try { work(request.result ?? { ...initialMeta }, (value) => metaStore.put(value, "state"), tx.objectStore("snapshots"), (value) => { result = value; }); }
        catch { tx.abort(); }
      };
    });
  } finally { db.close(); }
}

function reconcileOwner(meta: Meta, userId: string | null, save: (value: Meta) => void, snapshots: IDBObjectStore, blocked: boolean) {
  if (meta.owner === userId && userId !== null && !blocked) return meta;
  snapshots.clear();
  const updated = { ...resetSnapshotFences(meta), owner: userId };
  save(updated);
  return updated;
}

export function claimSnapshotOwner(userId: string | null) {
  return transaction<boolean>((meta, save, snapshots, done) => {
    const blocked = quarantined();
    meta = reconcileOwner(meta, userId, save, snapshots, blocked);
    // Do not re-enable a quarantined cache until a deliberate Settings toggle.
    const cursor = snapshots.openCursor();
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      if (!userId || !(entry.key === "worklog" ? validWorklogSnapshot(entry.value, userId, entry.value?.timezone) : validSnapshot(entry.value, userId, entry.value?.timezone))) entry.delete();
      entry.continue();
    };
    done(meta.enabled && !blocked);
  });
}

function snapshotFence(meta: Meta, kind: SnapshotKind): Fence {
  return kind === "worklog" ? meta.worklog ?? initialMeta : meta;
}

function updateSnapshotFence(meta: Meta, kind: SnapshotKind, fence: Fence): Meta {
  return kind === "worklog" ? { ...meta, worklog: fence } : { ...meta, ...fence };
}

function resetSnapshotFences(meta: Meta): Meta {
  return {
    ...meta,
    revision: meta.revision + 1,
    pendingUntil: 0,
    worklog: { revision: snapshotFence(meta, "worklog").revision + 1, pendingUntil: 0 },
  };
}

export function readSnapshotTicket(userId: string, kind: SnapshotKind = "tasks") {
  return transaction<SnapshotTicket | null>((meta, _save, _snapshots, done) => {
    const { revision, pendingUntil } = snapshotFence(meta, kind);
    done(meta.owner === userId && meta.enabled && pendingUntil <= Date.now() && !quarantined() ? { userId, revision, kind } : null);
  });
}

function canStoreSnapshot(meta: Meta, ticket: SnapshotTicket, kind: SnapshotKind) {
  const { revision, pendingUntil } = snapshotFence(meta, kind);
  return ticket.kind === kind && ticket.userId === meta.owner && ticket.revision === revision
    && meta.enabled && pendingUntil <= Date.now() && !quarantined();
}

// Independent of the cache preference: this fence also protects live data
// against another tab changing tasks while a request is in flight.
export function readTaskFence() {
  return transaction<Meta>((meta, _save, _snapshots, done) => done(meta));
}

function readSavedTasks(snapshots: IDBObjectStore, userId: string, timezone: string, done: (snapshot: TaskSnapshot | null, result: "hit" | "missing" | "rejected") => void) {
  const key = JSON.stringify([userId, timezone]);
  const request = snapshots.get(key);
  request.onsuccess = () => {
    const item = validSnapshot(request.result, userId, timezone);
    if (!item && request.result !== undefined) snapshots.delete(key);
    done(item, item ? "hit" : request.result === undefined ? "missing" : "rejected");
  };
}

type TaskSnapshotRestore = {
  enabled: boolean;
  snapshot: TaskSnapshot | null;
  result: "hit" | "missing" | "rejected" | "disabled" | "quarantined" | "owner-changed";
};

export function restoreTaskSnapshot(userId: string, timezone: string) {
  return transaction<TaskSnapshotRestore>((meta, save, snapshots, done) => {
    const blocked = quarantined();
    const ownerChanged = meta.owner !== userId;
    meta = reconcileOwner(meta, userId, save, snapshots, blocked);
    if (blocked || !meta.enabled || ownerChanged) {
      done({ enabled: meta.enabled && !blocked, snapshot: null, result: blocked ? "quarantined" : !meta.enabled ? "disabled" : "owner-changed" });
      return;
    }
    readSavedTasks(snapshots, userId, timezone, (snapshot, result) => done({ enabled: true, snapshot, result }));
  });
}

export function loadTaskSnapshot(userId: string, timezone: string) {
  return transaction<TaskSnapshot | null>((meta, _save, snapshots, done) => {
    if (meta.owner !== userId || !meta.enabled || quarantined()) { done(null); return; }
    readSavedTasks(snapshots, userId, timezone, done);
  });
}

export function saveTaskSnapshot(ticket: SnapshotTicket, timezone: string, groups: TaskGroup[], fetchedAt: number) {
  const value = validSnapshot({ version: 1, userId: ticket.userId, timezone, groups, fetchedAt }, ticket.userId, timezone);
  return transaction<boolean>((meta, _save, snapshots, done) => {
    if (!value || !canStoreSnapshot(meta, ticket, "tasks")) { done(false); return; }
    const key = JSON.stringify([ticket.userId, timezone]);
    // Retain only the latest timezone's view, bounding total stored task data.
    const keys = snapshots.getAllKeys();
    keys.onsuccess = () => {
      for (const previous of keys.result) if (previous !== "worklog") snapshots.delete(previous);
      snapshots.put(value, key);
    };
    done(true);
  });
}

export function beginSnapshotMutation(userId: string, kind: SnapshotKind = "tasks") {
  return transaction<SnapshotTicket>((meta, save, _snapshots, done) => {
    if (meta.owner !== userId) throw new Error("Account changed.");
    const revision = snapshotFence(meta, kind).revision + 1;
    // Keep the last confirmed copy for display while fencing out stale responses.
    save(updateSnapshotFence(meta, kind, { revision, pendingUntil: Date.now() + 60_000 }));
    done({ userId, revision, kind });
  });
}

export function finishSnapshotMutation(ticket: SnapshotTicket) {
  return transaction<void>((meta, save, _snapshots, done) => {
    if (meta.owner === ticket.userId && snapshotFence(meta, ticket.kind).revision === ticket.revision) {
      save(updateSnapshotFence(meta, ticket.kind, { revision: ticket.revision + 1, pendingUntil: 0 }));
    }
    done();
  });
}

export function setSnapshotPreference(enabled: boolean) {
  return transaction<void>((meta, save, snapshots, done) => {
    snapshots.clear();
    save({ ...meta, enabled, revision: meta.revision + 1 });
    done();
  }).then(() => { try { localStorage.removeItem(quarantineKey); } catch { /* Optional. */ } });
}

export function loadWorklogSnapshot(userId: string, timezone: string) {
  return transaction<WorklogSnapshot | null>((meta, _save, snapshots, done) => {
    if (meta.owner !== userId || !meta.enabled || quarantined()) { done(null); return; }
    const request = snapshots.get("worklog");
    request.onsuccess = () => {
      const value = validWorklogSnapshot(request.result, userId, timezone);
      if (!value) snapshots.delete("worklog");
      done(value);
    };
  });
}

export function saveWorklogSnapshot(ticket: SnapshotTicket, value: WorklogSnapshot) {
  const valid = validWorklogSnapshot(value, ticket.userId, value.timezone);
  return transaction<boolean>((meta, _save, snapshots, done) => {
    if (!valid || !canStoreSnapshot(meta, ticket, "worklog")) { done(false); return; }
    snapshots.put(valid, "worklog");
    done(true);
  });
}
