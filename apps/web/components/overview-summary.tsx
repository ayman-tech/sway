"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useTaskData } from "@/components/task-data-provider";
import { useAfterFirstTaskLoad } from "@/components/use-task-load-order";
import { useWorklogView } from "@/components/use-worklog-view";
import { api, ApiError } from "@/lib/api";
import { DashboardWarning } from "./dashboard-warning";
import { WorklogSlot } from "./worklog-slot";
import { useNow } from "./use-now";
import { useWorklogSave } from "./use-worklog-save";
import { shouldRetryTaskRead, taskRetryDelay } from "@/lib/task-recovery";
import { currentShiftDay, scheduleSlots, parseDay, windowDays, worklogProgress } from "@/lib/worklog";

export function OverviewSummary({ today, timezone, pendingToday }: {
  today: string; timezone: string; pendingToday?: number;
}) {
  const tasks = useTaskData();
  const { session } = tasks;
  const ready = useAfterFirstTaskLoad();
  const { workQuery, settingsQuery, start, end, goal, entries, entriesDay, online, setSnapshot } = useWorklogView(today, timezone, !ready);
  const now = useNow();
  const hour = now.getHours();
  const shift = start !== undefined && end !== undefined && scheduleSlots(start, end).includes(hour)
    ? currentShiftDay(now, start, end) : null;
  const canEditNote = online && start !== undefined && end !== undefined && ![401, 403].some(
    status => workQuery.error instanceof ApiError && workQuery.error.status === status,
  );
  const { saveEntry, statusFor, pendingNoteFor, retryFailedSaves, hasFailedSaves } = useWorklogSave(session.user.id, today, timezone, canEditNote, setSnapshot);
  const completed = useQuery({
    queryKey: ["completed", "due-count", session.user.id, today, timezone],
    enabled: ready,
    queryFn: ({ signal }) => api<number>(`/tasks/completed/count?day=${today}&timezone_name=${encodeURIComponent(timezone)}`, { signal }, { expectedUserId: session.user.id }),
    staleTime: 30_000,
    retry: shouldRetryTaskRead,
    retryDelay: taskRetryDelay,
  });
  const done = completed.data;
  const total = pendingToday !== undefined && done !== undefined ? pendingToday + done : undefined;
  const days = windowDays(today);
  const { counts, total: weeklyHours } = worklogProgress(days, entries ?? []);
  const hasFullWeek = entriesDay === today;
  const firstKnownDay = entriesDay ? windowDays(entriesDay)[0] : undefined;
  const currentNoteKnown = shift && entriesDay && firstKnownDay && shift >= firstKnownDay && shift <= entriesDay;
  const tasksFailed = Boolean(tasks.error && !tasks.fetching && !tasks.waitingForNetwork);
  const failedReads = [settingsQuery, workQuery, completed].filter(query => query.isError && query.fetchStatus === "idle");
  const failureSources = [
    tasksFailed && "tasks",
    failedReads.includes(settingsQuery) && "work schedule",
    failedReads.includes(workQuery) && "work log",
    failedReads.includes(completed) && "completion count",
  ].filter(Boolean);
  const warning = [
    hasFailedSaves && "Some work log changes weren’t saved.",
    failureSources.length > 0 && `Couldn’t refresh: ${failureSources.join(", ")}.`,
  ].filter(Boolean).join(" ");
  const max = Math.max(1, ...counts.map(item => item.count));
  const date = parseDay(today);
  return (
    <header className="space-y-3">
      <h1 className="hidden text-3xl font-bold lg:block">Overview</h1>
      <p className="text-sm font-medium text-[var(--muted)]">{date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}</p>
      <div className="overview-summary panel">
        <div className="overview-charts">
          <Link href="/dashboard/tasks" className="overview-dial" aria-label={total === undefined ? "Open tasks" : `${done} of ${total} tasks due today completed. Open tasks`}>
            <h2>Today’s tasks</h2>
            <div className="worklog-ring">
              <svg viewBox="0 0 100 100" aria-hidden="true">
                <circle className="ring-track" cx="50" cy="50" r="44" />
                {!!total && !!done && <circle className="ring-value" cx="50" cy="50" r="44" pathLength="100" strokeDasharray={`${100 * done / total} 100`} />}
              </svg>
              <strong>{total === undefined ? "—" : `${done}/${total}`}</strong>
            </div>
          </Link>
          <div className="overview-week">
            <h2>Hours · last 7 days</h2>
            <div className="overview-bars">
              {counts.map(({ day, count }) => {
                const date = parseDay(day);
                const known = entriesDay && firstKnownDay && day <= entriesDay && day >= firstKnownDay;
                const label = date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
                const title = known ? `${label}, ${count} hours logged` : `${label}, hours unavailable`;
                return <Link href={`/dashboard/worklog?day=${day}`} key={day} title={title} aria-label={title}>
                  <span className="overview-column"><i style={{ height: known ? Math.max(3, 100 * count / max) + "%" : 0, background: day === today ? "var(--accent)" : undefined }} /></span>
                  <span>{date.toLocaleDateString(undefined, { weekday: "narrow" })}</span>
                </Link>;
              })}
            </div>
          </div>
        </div>
        <Link href="/dashboard/worklog" className="overview-hours">
          <span>Weekly hours logged <b>{hasFullWeek ? (goal ? `${weeklyHours} / ${goal} h` : `${weeklyHours} h`) : "—"}</b></span>
          {hasFullWeek && !!goal && (
            <span className="overview-track" aria-hidden="true">
              <i style={{ width: `${Math.min(100, 100 * weeklyHours / goal)}%` }} />
            </span>
          )}
        </Link>
        {entries && !workQuery.data && <small>Saved work log</small>}
      </div>
      {warning && (
        <DashboardWarning
          message={warning}
          disabled={!online}
          onRetry={() => {
            if (tasksFailed) tasks.retry();
            const saving = canEditNote && retryFailedSaves();
            for (const query of failedReads) {
              if (query === workQuery && saving) continue;
              void query.refetch({ cancelRefetch: false });
            }
          }}
        />
      )}
      {shift && (
        <div className="max-w-3xl">
          <WorklogSlot
            key={`${session.user.id}:${shift}:${hour}`}
            day={shift} hour={hour} current labelPrefix="Current hour · "
            serverNote={entries?.find(entry => entry.entry_date === shift && entry.hour_slot === hour)?.note ?? ""}
            pendingNote={pendingNoteFor(shift, hour)}
            status={statusFor(shift, hour)} readOnly={!canEditNote} onSave={saveEntry}
            placeholder={currentNoteKnown ? undefined : workQuery.isError ? "Couldn’t load this entry" : "Loading this entry…"}
          />
          {!online && <p className="mt-1 text-xs text-[var(--muted)]">Reconnect to save changes.</p>}
        </div>
      )}
    </header>
  );
}
