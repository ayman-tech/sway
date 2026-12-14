import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { beginSnapshotMutation, claimSnapshotOwner, finishSnapshotMutation, loadTaskSnapshot,
  quarantineSnapshots, readSnapshotTicket, restoreTaskSnapshot, saveTaskSnapshot, setSnapshotPreference,
  validSnapshot, SNAPSHOT_TTL, SNAPSHOT_LIMIT } from "../lib/task-snapshots.ts";
import { withDeadline } from "../lib/request-deadline.ts";
import { worklogProgress, windowDays } from "../lib/worklog.ts";

test("weekly progress counts unique nonblank slots, including outside schedule, within the rolling window", () => {
  const days = windowDays("2026-11-16");
  const entries = [
    { entry_date: "2026-11-16", hour_slot: 9, note: "Work" },
    { entry_date: "2026-11-16", hour_slot: 9, note: "Updated" },
    { entry_date: "2026-11-16", hour_slot: 23, note: "Late" },
    { entry_date: "2026-11-15", hour_slot: 10, note: " " },
    { entry_date: "2026-11-10", hour_slot: 0, note: "Night shift" },
    { entry_date: "2026-11-09", hour_slot: 9, note: "Expired" },
  ];
  const result = worklogProgress(days, entries);
  assert.equal(result.total, 3);
  assert.equal(result.activeDays, 2);
  assert.equal(result.counts[6].count, 2);
  assert.equal(worklogProgress(days, []).total, 0);
});

test("old worklog snapshots load with no goal; new goals are bounded", () => {
  assert.equal(validWorklogSnapshot(worklogValue(), "a", "UTC").goal, null);
  assert.equal(validWorklogSnapshot({ ...worklogValue(), goal: 25 }, "a", "UTC").goal, 25);
  assert.equal(validWorklogSnapshot({ ...worklogValue(), goal: 169 }, "a", "UTC"), null);
});
import { loadWorklogSnapshot, saveWorklogSnapshot, validWorklogSnapshot } from "../lib/task-snapshots.ts";

const worklogValue = () => ({ version: 1, userId: "a", timezone: "UTC", today: "2026-11-16", fetchedAt: Date.now(), start: 9, end: 24, entries: [{ entry_date: "2026-11-16", hour_slot: 9, note: "Worked" }] });
test("worklog and task snapshots coexist across task refresh and owner revalidation", async () => {
  const taskTicket = await seed();
  const worklogTicket = await readSnapshotTicket("a", "worklog");
  assert.equal(await saveWorklogSnapshot(worklogTicket, worklogValue()), true);
  const mutation = await beginSnapshotMutation("a");
  assert.ok(await readSnapshotTicket("a", "worklog"));
  assert.ok(await loadWorklogSnapshot("a", "UTC"));
  await finishSnapshotMutation(mutation);
  const refreshed = await readSnapshotTicket("a");
  assert.notEqual(refreshed.revision, taskTicket.revision);
  await saveTaskSnapshot(refreshed, "UTC", [], Date.now());
  await claimSnapshotOwner("a");
  assert.equal((await loadWorklogSnapshot("a", "UTC")).entries[0].note, "Worked");
  assert.deepEqual((await loadTaskSnapshot("a", "UTC")).groups, []);
  assert.equal(await loadWorklogSnapshot("b", "UTC"), null);
  assert.equal(await loadWorklogSnapshot("a", "America/New_York"), null);
});
test("worklog writes preserve saved views but fence stale refreshes", async () => {
  const taskTicket = await seed();
  const ticket = await readSnapshotTicket("a", "worklog");
  await saveWorklogSnapshot(ticket, worklogValue());
  const mutation = await beginSnapshotMutation("a", "worklog");
  assert.ok(await loadWorklogSnapshot("a", "UTC"));
  assert.ok(await loadTaskSnapshot("a", "UTC"));
  assert.equal(await readSnapshotTicket("a", "worklog"), null);
  assert.equal(await saveTaskSnapshot(taskTicket, "UTC", groups, Date.now()), true);
  assert.equal(await saveWorklogSnapshot(ticket, worklogValue()), false);
  await finishSnapshotMutation(mutation);
  assert.ok(await loadWorklogSnapshot("a", "UTC"));
  assert.equal(await saveWorklogSnapshot(ticket, worklogValue()), false);
  const fresh = await readSnapshotTicket("a", "worklog");
  assert.equal(await saveWorklogSnapshot(fresh, worklogValue()), true);
  await setSnapshotPreference(false);
  assert.equal(await loadWorklogSnapshot("a", "UTC"), null);
  assert.equal(await saveWorklogSnapshot(fresh, worklogValue()), false);
  await setSnapshotPreference(true);
  await claimSnapshotOwner(null);
  assert.equal(await saveWorklogSnapshot(fresh, worklogValue()), false);
});
test("worklog validation excludes invalid schedules, old snapshots and unknown fields", () => {
  assert.ok(validWorklogSnapshot(worklogValue(), "a", "UTC"));
  for (const override of [{ start: -1 }, { end: 25 }, { fetchedAt: Date.now() - SNAPSHOT_TTL }, { token: "secret" }, { entries: [{ entry_date: "2026-11-16", hour_slot: 24, note: "x" }] }]) {
    assert.equal(validWorklogSnapshot({ ...worklogValue(), ...override }, "a", "UTC"), null);
  }
});
import { QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query";
import { resumeTaskRead, shouldRetryTaskRead, taskRetryDelay } from "../lib/task-recovery.ts";

function failure(kind, status) {
  return Object.assign(new Error("test failure"), { name: "ApiError", kind, status });
}

test("task reads retry timeout/network/429/5xx twice, never auth/client/cancellation errors", () => {
  for (const error of [failure("timeout"), failure("network"), failure("http", 429), failure("http", 502)]) {
    assert.equal(shouldRetryTaskRead(0, error), true);
    assert.equal(shouldRetryTaskRead(1, error), true);
    assert.equal(shouldRetryTaskRead(2, error), false);
  }
  for (const error of [failure("aborted"), failure("http", 401), failure("http", 403), failure("http", 400), new Error("other")]) {
    assert.equal(shouldRetryTaskRead(0, error), false);
  }
  assert.equal(taskRetryDelay(0), 2000);
  assert.equal(taskRetryDelay(1), 5000);
});

test("task query succeeds automatically after two failed reads and keeps old data", async () => {
  const client = new QueryClient();
  const queryKey = ["task-groups", "recovery"];
  client.setQueryData(queryKey, ["saved"]);
  let calls = 0;
  try {
    const result = await client.fetchQuery({ queryKey, retry: shouldRetryTaskRead, retryDelay: 0,
      queryFn: async () => {
        assert.deepEqual(client.getQueryData(queryKey), ["saved"]);
        if (++calls < 3) throw failure("timeout");
        return ["fresh"];
      },
    });
    assert.deepEqual(result, ["fresh"]);
    assert.equal(calls, 3);
  } finally { client.clear(); }
});

test("repeated resume events do not abort or restart an active read", async () => {
  const client = new QueryClient();
  const queryKey = ["task-groups", "resume"];
  let calls = 0, release, signal;
  const observer = new QueryObserver(client, { queryKey, queryFn: (context) => {
    calls++; signal = context.signal;
    return new Promise((resolve) => { release = resolve; });
  } });
  const unsubscribe = observer.subscribe(() => {});
  try {
    await Promise.all([resumeTaskRead(client, queryKey), resumeTaskRead(client, queryKey), resumeTaskRead(client, queryKey)]);
    assert.equal(calls, 1);
    assert.equal(signal.aborted, false);
    release([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally { unsubscribe(); client.clear(); }
});

test("offline task reads pause and resume on connectivity without duplicate requests", async () => {
  const client = new QueryClient();
  client.mount();
  onlineManager.setOnline(false);
  const queryKey = ["task-groups", "offline"];
  let calls = 0;
  try {
    const pending = client.fetchQuery({ queryKey, networkMode: "online", retry: shouldRetryTaskRead,
      queryFn: async () => { calls++; return []; },
    });
    await resumeTaskRead(client, queryKey);
    assert.equal(calls, 0);
    assert.equal(client.getQueryState(queryKey).fetchStatus, "paused");
    onlineManager.setOnline(true);
    await pending;
    assert.equal(calls, 1);
  } finally { onlineManager.setOnline(true); client.unmount(); client.clear(); }
});

test("exhausted recovery stops after three attempts and preserves previously loaded data", async () => {
  const client = new QueryClient();
  const queryKey = ["task-groups", "exhausted"];
  client.setQueryData(queryKey, ["saved"]);
  let calls = 0;
  try {
    await assert.rejects(client.fetchQuery({ queryKey, retry: shouldRetryTaskRead, retryDelay: 0,
      queryFn: async () => { calls++; throw failure("timeout"); },
    }));
    assert.equal(calls, 3);
    assert.deepEqual(client.getQueryData(queryKey), ["saved"]);
  } finally { client.clear(); }
});
import { formatLastSync, localDay, regroupSavedTasks } from "../lib/task-view.ts";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  } });
});

const task = {
  id: "task", title: "Example", description: null, project_id: null,
  priority: 0, status: "pending", due_at: null, due_date: null, start_at: null,
  end_at: null, end_date: null, reminder_minutes_before: null, recurrence_rule: null,
  recurrence_timezone: null, recurrence_parent_id: null, google_event_id: null,
  source: "sway", completed_at: null, created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z", deleted_at: null, is_preview: false,
};
const groups = [{ label: "Today", overdue: false, tasks: [task], has_more: false }];
const snapshot = () => ({ version: 1, userId: "a", timezone: "UTC", fetchedAt: Date.now(), groups });

test("saved tasks regroup against today without changing the saved response", () => {
  const original = [{ label: "Today", overdue: false, tasks: [
    { ...task, id: "yesterday", due_date: "2026-10-06" },
    { ...task, id: "today", due_date: "2026-10-07" },
    { ...task, id: "tomorrow", due_date: "2026-10-08" },
    { ...task, id: "week-end", due_date: "2026-10-14" },
    { ...task, id: "later", due_date: "2026-10-15" },
    { ...task, id: "untimed" },
  ] }];
  const before = structuredClone(original);
  const result = regroupSavedTasks(original, "2026-10-07", "America/New_York");
  assert.deepEqual(result.map((group) => [group.label, group.tasks[0].id]), [
    ["Overdue", "yesterday"], ["Today", "today"], ["Tomorrow", "tomorrow"], ["Untimed", "untimed"], ["Next 7 Days", "week-end"],
  ]);
  assert.equal(result[0].overdue, true);
  assert.deepEqual(original, before);
});
test("timed tasks use local dates; date-only tasks never shift across timezones", () => {
  const input = [{ label: "Today", overdue: false, tasks: [
    { ...task, id: "utc-today-local-yesterday", due_at: "2026-10-07T01:00:00Z" },
    { ...task, id: "date-only", due_date: "2026-10-07" },
    { ...task, id: "earlier-today", due_at: "2026-10-07T04:00:00Z" },
  ] }];
  const result = regroupSavedTasks(input, "2026-10-07", "America/New_York");
  assert.equal(result[0].tasks[0].id, "utc-today-local-yesterday");
  assert.deepEqual(result[1].tasks.map((item) => item.id), ["earlier-today", "date-only"]);
});
test("calendar-day week boundary survives DST and year rollover", () => {
  const group = (dates) => [{ label: "Later", overdue: false, tasks: dates.map((due_date) => ({ ...task, due_date })) }];
  const dst = regroupSavedTasks(group(["2026-11-07", "2026-11-08"]), "2026-10-31", "America/New_York");
  assert.deepEqual(dst.map((item) => item.label), ["Next 7 Days"]);
  const year = regroupSavedTasks(group(["2027-01-06", "2027-01-07"]), "2026-12-30", "UTC");
  assert.deepEqual(year.map((item) => item.label), ["Next 7 Days"]);
});
test("sorts timed tasks chronologically and untimed tasks newest-first", () => {
  const input = [{ label: "old", overdue: false, tasks: [
    { ...task, id: "late", due_at: "2026-10-07T16:00:00Z" },
    { ...task, id: "early", due_at: "2026-10-07T08:00:00Z" },
    { ...task, id: "old" },
    { ...task, id: "new", created_at: "2026-10-06T00:00:00Z" },
  ] }];
  const result = regroupSavedTasks(input, "2026-10-07", "UTC");
  assert.deepEqual(result[0].tasks.map((item) => item.id), ["early", "late"]);
  assert.deepEqual(result[1].tasks.map((item) => item.id), ["new", "old"]);
});
test("retains known recurring previews without generating new occurrences", () => {
  const input = [{ label: "Today", overdue: false, tasks: [
    { ...task, due_date: "2026-10-06", recurrence_rule: "FREQ=DAILY" },
    { ...task, due_date: "2026-10-07", recurrence_rule: "FREQ=DAILY", is_preview: true },
  ] }];
  const result = regroupSavedTasks(input, "2026-10-07", "UTC");
  assert.equal(result.flatMap((group) => group.tasks).length, 2);
  assert.equal(result[1].tasks[0].is_preview, true);
  assert.deepEqual(regroupSavedTasks([], "2026-10-07", "UTC"), []);
});
test("formats last sync with explicit local DD/MM/YYYY and 24-hour seconds", () => {
  assert.equal(formatLastSync(Date.parse("2026-10-07T13:30:15Z"), "America/New_York"), "07/10/2026 09:30:15");
  assert.equal(formatLastSync(Date.parse("2026-10-07T00:00:00Z"), "UTC"), "07/10/2026 00:00:00");
  assert.equal(localDay(new Date("2026-10-07T01:00:00Z"), "America/New_York"), "2026-10-06");
});
async function seed() {
  await claimSnapshotOwner("a");
  const ticket = await readSnapshotTicket("a");
  assert.ok(ticket);
  assert.equal(await saveTaskSnapshot(ticket, "UTC", groups, Date.now()), true);
  return ticket;
}

test("validates schema, size, timestamp, account and timezone", () => {
  const value = snapshot();
  assert.ok(validSnapshot(value, "a", "UTC"));
  assert.equal(validSnapshot(value, "b", "UTC"), null);
  assert.equal(validSnapshot(value, "a", "America/New_York"), null);
  assert.equal(validSnapshot({ ...value, version: 2 }, "a", "UTC"), null);
  assert.equal(validSnapshot({ ...value, token: "not permitted" }, "a", "UTC"), null);
  assert.equal(validSnapshot({ ...value, fetchedAt: Date.now() + 60_000 }, "a", "UTC"), null);
  assert.equal(validSnapshot({ ...value, fetchedAt: Date.now() - SNAPSHOT_TTL }, "a", "UTC"), null);
  assert.equal(validSnapshot({ ...value, groups: [{ label: "x".repeat(SNAPSHOT_LIMIT), overdue: false, tasks: [] }] }, "a", "UTC"), null);
});
test("stores only a valid account-scoped snapshot; repeated opening retains it", async () => {
  await seed();
  await claimSnapshotOwner("a");
  assert.deepEqual((await loadTaskSnapshot("a", "UTC")).groups, groups);
  assert.equal(await loadTaskSnapshot("b", "UTC"), null);
  assert.equal(await loadTaskSnapshot("a", "America/New_York"), null);
});
test("startup restores a two-day-old snapshot for the same account", async () => {
  const ticket = await seed();
  const fetchedAt = Date.now() - 2 * 24 * 60 * 60 * 1000;
  await saveTaskSnapshot(ticket, "UTC", groups, fetchedAt);
  assert.deepEqual(await restoreTaskSnapshot("a", "UTC"), {
    enabled: true, snapshot: { ...snapshot(), fetchedAt }, result: "hit",
  });
  assert.equal((await restoreTaskSnapshot("a", "America/New_York")).result, "missing");
  assert.deepEqual(await restoreTaskSnapshot("b", "UTC"), {
    enabled: true, snapshot: null, result: "owner-changed",
  });
  assert.equal((await restoreTaskSnapshot("a", "UTC")).snapshot, null);
});

test("startup honors disabled and quarantined storage", async () => {
  await seed();
  await setSnapshotPreference(false);
  assert.deepEqual(await restoreTaskSnapshot("a", "UTC"), {
    enabled: false, snapshot: null, result: "disabled",
  });
  await setSnapshotPreference(true);
  quarantineSnapshots();
  assert.deepEqual(await restoreTaskSnapshot("a", "UTC"), {
    enabled: false, snapshot: null, result: "quarantined",
  });
});
test("an empty authoritative result replaces old tasks", async () => {
  const ticket = await seed();
  await saveTaskSnapshot(ticket, "UTC", [], Date.now());
  assert.deepEqual((await loadTaskSnapshot("a", "UTC")).groups, []);
});
test("logout clears data and rejects a late response", async () => {
  const ticket = await seed();
  await claimSnapshotOwner(null);
  assert.equal(await saveTaskSnapshot(ticket, "UTC", groups, Date.now()), false);
  await claimSnapshotOwner("a");
  assert.equal(await loadTaskSnapshot("a", "UTC"), null);
});
test("switching accounts invalidates old requests, even after switching back", async () => {
  const ticket = await seed();
  await claimSnapshotOwner("b");
  await claimSnapshotOwner("a");
  assert.equal(await saveTaskSnapshot(ticket, "UTC", groups, Date.now()), false);
  assert.equal(await loadTaskSnapshot("a", "UTC"), null);
});
test("task mutation retains the last confirmed snapshot and fences refreshes", async () => {
  const before = await seed();
  const mutation = await beginSnapshotMutation("a");
  assert.deepEqual((await loadTaskSnapshot("a", "UTC")).groups, groups);
  assert.equal(await readSnapshotTicket("a"), null);
  assert.equal(await saveTaskSnapshot(before, "UTC", groups, Date.now()), false);
  await finishSnapshotMutation(mutation);
  assert.equal(await saveTaskSnapshot(mutation, "UTC", groups, Date.now()), false);
  assert.deepEqual((await loadTaskSnapshot("a", "UTC")).groups, groups);
  const fresh = await readSnapshotTicket("a");
  assert.equal(await saveTaskSnapshot(fresh, "UTC", [], Date.now()), true);
});
test("an old mutation finishing cannot delete a new account's data", async () => {
  await seed();
  const mutation = await beginSnapshotMutation("a");
  await claimSnapshotOwner("b");
  const fresh = await readSnapshotTicket("b");
  await saveTaskSnapshot(fresh, "UTC", [], Date.now());
  await finishSnapshotMutation(mutation);
  assert.ok(await loadTaskSnapshot("b", "UTC"));
});
test("opt-out persists across accounts, clears snapshots, and rejects in-flight writes", async () => {
  const ticket = await seed();
  await setSnapshotPreference(false);
  assert.equal(await readSnapshotTicket("a"), null);
  assert.equal(await loadTaskSnapshot("a", "UTC"), null);
  assert.equal(await saveTaskSnapshot(ticket, "UTC", groups, Date.now()), false);
  assert.equal(await claimSnapshotOwner("b"), false);
  await setSnapshotPreference(true);
  assert.ok(await readSnapshotTicket("b"));
});
test("quarantine prevents stale data exposure after a failed purge", async () => {
  await seed();
  quarantineSnapshots();
  assert.equal(await loadTaskSnapshot("a", "UTC"), null);
  assert.equal(await claimSnapshotOwner("a"), false);
  await setSnapshotPreference(true);
  assert.equal(await loadTaskSnapshot("a", "UTC"), null);
});
test("only the latest timezone snapshot is retained", async () => {
  const ticket = await seed();
  await saveTaskSnapshot(ticket, "America/New_York", groups, Date.now());
  assert.equal(await loadTaskSnapshot("a", "UTC"), null);
  assert.ok(await loadTaskSnapshot("a", "America/New_York"));
});
test("unavailable IndexedDB fails without retaining task data", async () => {
  globalThis.indexedDB = { open() { throw new Error("Denied"); } };
  await assert.rejects(claimSnapshotOwner("a"));
});
test("deadline bounds non-abortable SDK work and aborts its signal", async () => {
  let signal;
  await assert.rejects(withDeadline((value) => {
    signal = value;
    return new Promise(() => {});
  }, 10), { name: "TimeoutError" });
  assert.equal(signal.aborted, true);
});
test("caller abort interrupts pending work", async () => {
  const controller = new AbortController();
  const result = withDeadline(() => new Promise(() => {}), 5000, controller.signal);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
});
test("already-aborted requests never start work", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(withDeadline(async () => { called = true; }, 1000, controller.signal), { name: "AbortError" });
  assert.equal(called, false);
});
test("completed work cleans up its timeout and caller listener", async () => {
  const controller = new AbortController();
  let signal;
  assert.equal(await withDeadline(async (value) => { signal = value; return 42; }, 10, controller.signal), 42);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(signal.aborted, false);
});
