"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ApiError } from "@/lib/api";
import type { Task } from "@/lib/types";
import { useTaskData } from "@/components/task-data-provider";
import { TaskCard } from "@/components/task-card";
import { OverviewSummary } from "@/components/overview-summary";
import { LaterTasks } from "@/components/later-tasks";
import { CompleteOverdueButton } from "@/components/complete-overdue-button";
import { TaskEditorModal, type TaskEditorPayload } from "@/components/task-editor-modal";
import { formatLastSync, localDay, regroupSavedTasks } from "@/lib/task-view";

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
  // The provider refreshes the task list and related views once after the last queued change.
  const complete = useMutation({
    mutationFn: (task: Task) => taskData.mutate<Task>(`/tasks/${task.id}/complete`, { method: "POST" }),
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
    onSuccess: refresh,
  });
  const hasData = data !== undefined;
  const reconnecting = isFetching && failureCount > 0;
  const errorMessage = error instanceof ApiError ? error.message : "Unable to load tasks.";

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
        {error && !isFetching && !waitingForNetwork ? <button className="btn btn-secondary min-h-11 gap-2" onClick={refetch} type="button"><RefreshCw size={16} aria-hidden="true" />Retry</button> : null}
      </div> : null}
      {syncing ? <div role="status" aria-live="polite" className="sync-pill"><RefreshCw size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />Syncing…</div> : null}
      {complete.error || remove.error ? <p role="alert" className="panel p-3 text-sm">{complete.error?.message || remove.error?.message} No change has been confirmed. Refresh to check the latest task state.</p> : null}
      {error && !hasData && !isFetching && !waitingForNetwork ? (
        <div aria-live="polite" className="rounded-xl border border-[#f2c6a8] bg-[#fff2e8] p-4 text-[#9a3412]" role="alert">
          <p className="font-bold">{errorMessage}</p>
          <button
            className="btn btn-secondary mt-3 min-h-11"
            disabled={isFetching}
            onClick={() => void refetch()}
            type="button"
          >
            <RefreshCw className={isFetching ? "animate-spin motion-reduce:animate-none" : ""} size={17} />
            {isFetching ? "Retrying..." : "Retry"}
          </button>
        </div>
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
                  compact={overview}
                  task={task}
                  completeDisabled={!canQueue || bulkBusy}
                  disabled={!canWrite}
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
