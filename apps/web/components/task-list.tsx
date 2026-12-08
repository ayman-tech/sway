"use client";

import { DashboardWarning } from "@/components/dashboard-warning";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import type { Task } from "@/lib/types";
import { useTaskData } from "@/components/task-data-provider";
import { TaskCard } from "@/components/task-card";
import { OverviewSummary } from "@/components/overview-summary";
import { LaterTasks } from "@/components/later-tasks";
import { CompleteOverdueButton } from "@/components/complete-overdue-button";
import { TaskEditorModal, type TaskEditorPayload } from "@/components/task-editor-modal";
import { addTaskDays, formatLastSync, localDay, regroupSavedTasks } from "@/lib/task-view";

function currentDateContext() {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return { timezone, today: localDay(new Date(), timezone) };
}

export function TaskList({ overview = false }: { overview?: boolean }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Task | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const taskData = useTaskData();
  const { groups: data, fetching: isFetching, waitingForNetwork, error, failureCount, retry: refetch, canWrite, saved, fetchedAt } = taskData;
  const [confirmedChanges, setConfirmedChanges] = useState<Set<string>>(() => new Set());
  const [checkedChange, setCheckedChange] = useState<{ key: string; status: "checking" | "active" } | null>(null);
  const { canQueue, syncing } = taskData;
  // Tasks completed by tap: collapsed right away, gone for good once the refresh lands.
  const [leaving, setLeaving] = useState<Set<string>>(() => new Set());
  const [dateContext, setDateContext] = useState(currentDateContext);
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: ["task-groups"] }, { cancelRefetch: false });
  }, [dateContext.today, qc]);
  useEffect(() => {
    const refreshDate = () => {
      const next = currentDateContext();
      setDateContext((previous) => previous.today === next.today && previous.timezone === next.timezone ? previous : next);
    };
    const timer = window.setInterval(refreshDate, 60_000);
    window.addEventListener("focus", refreshDate);
    document.addEventListener("visibilitychange", refreshDate);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshDate);
      document.removeEventListener("visibilitychange", refreshDate);
    };
  }, []);
  const displayGroups = useMemo(() => data
    ? regroupSavedTasks(data, dateContext.today, dateContext.timezone) : data,
  [data, saved, canWrite, dateContext]);
  const visibleGroups = overview
    ? displayGroups?.filter(group => ["Overdue", "Today", "Tomorrow"].includes(group.label))
    : displayGroups;
  const isPending = data === undefined && (!error || isFetching || waitingForNetwork);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["task-groups"] });
    qc.invalidateQueries({ queryKey: ["completed"] });
    qc.invalidateQueries({ queryKey: ["calendar"] });
  };
  const update = useMutation({
    mutationFn: ({ task, payload }: { task: Task; payload: Partial<TaskEditorPayload> }) =>
      taskData.mutate<Task>(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify(payload) }),
    onSuccess: refresh,
  });
  const moveToToday = useMutation({
    mutationFn: (task: Task) => {
      const { today, timezone } = currentDateContext();
      let payload: Partial<TaskEditorPayload>;
      if (task.due_at) {
        const time = formatInTimeZone(task.due_at, timezone, "HH:mm:ss.SSS");
        const due = fromZonedTime(`${today}T${time}`, timezone);
        const duration = task.end_at ? Date.parse(task.end_at) - Date.parse(task.due_at) : 0;
        payload = { due_at: due.toISOString(), end_at: duration > 0 ? new Date(due.getTime() + duration).toISOString() : null };
      } else if (task.due_date) {
        const daySpan = task.end_date ? (Date.parse(task.end_date) - Date.parse(task.due_date)) / 86_400_000 : 0;
        payload = { due_date: today, end_date: daySpan > 0 ? addTaskDays(today, daySpan) : null };
      } else {
        throw new Error("Choose a date for this task first.");
      }
      return taskData.mutate<Task>(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify(payload) });
    },
  });
  // The provider refreshes the task list and related views once after the last queued change.
  const complete = useMutation({
    mutationFn: (task: Task) => taskData.mutate<Task>(`/tasks/${task.id}/complete`, { method: "POST" }),
    onMutate: () => setCheckedChange(null),
  });
  const completeTask = (task: Task) => {
    if (!canQueue || bulkBusy || leaving.has(task.id)) return Promise.resolve();
    setLeaving((previous) => new Set(previous).add(task.id));
    return complete.mutateAsync(task).catch(() => {
      setLeaving((previous) => {
        const next = new Set(previous);
        next.delete(task.id);
        return next;
      });
    });
  };
  useEffect(() => {
    if (syncing || !data) return;
    const present = new Set(data.flatMap((group) => group.tasks.map((task) => task.id)));
    setLeaving((previous) => {
      const kept = [...previous].filter((id) => present.has(id));
      return kept.length === previous.size ? previous : new Set(kept);
    });
  }, [data, syncing]);
  const remove = useMutation({
    mutationFn: (task: Task) => taskData.mutate<void>(`/tasks/${task.id}`, { method: "DELETE" }),
    onMutate: () => setCheckedChange(null),
    onSuccess: refresh,
  });
  const hasData = data !== undefined;
  const reconnecting = isFetching && failureCount > 0;
  const keyFor = (change: typeof complete | typeof remove) =>
    `${change === remove ? "remove" : "complete"}:${change.variables?.id}:${change.submittedAt}`;
  const failedChange = [complete, remove]
    .filter(change => change.isError && change.variables && !confirmedChanges.has(keyFor(change)))
    .sort((a, b) => b.submittedAt - a.submittedAt)[0];
  const changeKey = failedChange ? keyFor(failedChange) : null;
  const taskCheck = checkedChange && checkedChange.key === changeKey ? checkedChange.status : null;
  const checkTaskChange = async () => {
    const task = failedChange?.variables;
    if (!task || !changeKey) return;
    setCheckedChange({ key: changeKey, status: "checking" });
    try {
      const active = await api<Task[]>("/tasks", {}, { expectedUserId: taskData.session.user.id });
      const matching = active.some(item => item.id === task.id && (
        failedChange === remove || (item.due_at === task.due_at && item.due_date === task.due_date)
      ));
      refetch();
      if (!matching) setConfirmedChanges(previous => new Set(previous).add(changeKey));
      setCheckedChange(current => current?.key === changeKey ? matching ? { key: changeKey, status: "active" } : null : current);
    } catch {
      setCheckedChange(current => current?.key === changeKey ? null : current);
    }
  };

  return (
    <section className="space-y-5 lg:space-y-6">
      {overview ? <OverviewSummary today={dateContext.today} timezone={dateContext.timezone} pendingToday={displayGroups ? displayGroups.find(group => group.label === "Today")?.tasks.length ?? 0 : undefined} /> : <div className="hidden lg:block">
        <h1 className="text-3xl font-black">Tasks</h1>
        <p className="mt-1 text-[var(--muted)]">Create, complete, and organize your active work.</p>
      </div>}
      {!hasData && isPending ? (
        <div aria-live="polite" aria-busy="true" className="space-y-3" role="status">
          <p className="text-sm font-medium text-[var(--muted)]">
            {waitingForNetwork ? "Waiting for connection…" : reconnecting ? "Reconnecting…" : "Loading tasks..."}
          </p>
          {[0, 1, 2].map((item) => (
            <div
              aria-hidden="true"
              className="panel h-[76px] animate-pulse bg-[var(--nav-hover)] motion-reduce:animate-none"
              key={item}
            />
          ))}
        </div>
      ) : null}
      {hasData && !syncing && (isFetching || !canWrite || error) ? <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--muted)]">
        <span>{waitingForNetwork ? "Saved tasks · Waiting for connection…" : reconnecting ? "Reconnecting…" : isFetching ? "Sync in progress" : error ? "Saved tasks · Couldn’t sync" : "Saved tasks · Waiting to sync"}</span>
        {fetchedAt !== null ? <span>· Last sync: <time dateTime={new Date(fetchedAt).toISOString()}>{formatLastSync(fetchedAt, dateContext.timezone)}</time></span> : null}
        {!canWrite ? <span className="sr-only">Tasks are read-only until refresh succeeds.</span> : null}
      </div> : null}
      {syncing ? <div role="status" aria-live="polite" className="sync-pill"><RefreshCw size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />Syncing…</div> : null}
      {moveToToday.isError && moveToToday.variables ? (
        <DashboardWarning
          message={`Couldn’t move ${moveToToday.variables.title} to today. ${moveToToday.error.message}`}
          disabled={!canWrite || syncing}
          onRetry={() => {
            const task = moveToToday.variables;
            if (task) moveToToday.mutate(task);
          }}
        />
      ) : null}
      {failedChange ? (
        <DashboardWarning
          message={taskCheck === "active"
            ? failedChange === remove ? "The task is still on your list. You can try deleting it again." : "The task is still active. You can try completing it again."
            : `${failedChange.error?.message} The task change could not be confirmed.`}
          action={taskCheck === "checking" ? "Checking…" : taskCheck === "active" ? failedChange === remove ? "Delete task" : "Complete task" : "Retry"}
          disabled={waitingForNetwork || syncing || taskCheck === "checking" || (taskCheck === "active" && !canWrite)}
          onRetry={() => {
            if (taskCheck !== "active" || !failedChange.variables) void checkTaskChange();
            else if (failedChange === remove) remove.mutate(failedChange.variables);
            else void completeTask(failedChange.variables);
          }}
        />
      ) : null}
      {hasData && !error && !(visibleGroups ?? []).some((group) => group.tasks.length) ? (
        <div className="panel px-5 py-8 text-center">
          <h2 className="text-lg font-bold">No tasks in your current view</h2>
          <p className="mt-1 text-sm text-[var(--muted)]">{canWrite ? "Use the + button to add your next task." : "This saved list is empty. Refresh before adding tasks."}</p>
        </div>
      ) : null}
      <div className="space-y-5 lg:space-y-6">
        {(visibleGroups ?? []).map((group) => (
          <section key={group.label}>
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 lg:mb-3">
              <h2 className={`text-lg font-bold lg:text-xl lg:font-black ${group.overdue ? "text-[var(--danger)]" : ""}`}>{group.label}</h2>
              {group.overdue ? <CompleteOverdueButton tasks={group.tasks} onBusyChange={setBulkBusy} /> : null}
            </div>
            <div className="-mb-2.5 lg:-mb-3">
              {group.tasks.map((task) => (
                <TaskCard
                  key={`${task.id}-${task.due_at ?? task.due_date ?? ""}-${task.is_preview}`}
                  onComplete={completeTask}
                  onDelete={(t) => remove.mutateAsync(t).catch(() => undefined)}
                  onOpen={setEditing}
                  onMoveToToday={group.overdue ? (item) => moveToToday.mutate(item) : undefined}
                  compact={overview}
                  task={task}
                  completeDisabled={!canQueue || bulkBusy}
                  disabled={!canWrite || moveToToday.isPending}
                  leaving={leaving.has(task.id)}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
      {!overview && <LaterTasks today={dateContext.today} timezone={dateContext.timezone} primaryTasks={(displayGroups ?? []).flatMap((group) => group.tasks)} onOpen={setEditing} onComplete={(task) => complete.mutateAsync(task).catch(() => undefined)} onDelete={(task) => remove.mutateAsync(task).catch(() => undefined)} />}
      <TaskEditorModal
        mode="edit"
        onClose={() => setEditing(null)}
        onSave={(payload) => {
          if (!editing) return Promise.resolve();
          return update.mutateAsync({ task: editing, payload });
        }}
        open={Boolean(editing)}
        task={editing}
      />
    </section>
  );
}
