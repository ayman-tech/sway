"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useTaskData } from "@/components/task-data-provider";
import { useAfterFirstTaskLoad } from "@/components/use-task-load-order";
import { useWorklogView } from "@/components/use-worklog-view";
import { api } from "@/lib/api";
import { WorklogSyncWarning } from "./worklog-sync-warning";
import { WorklogSlot } from "./worklog-slot";
import { useNow } from "./use-now";
import { useWorklogSave } from "./use-worklog-save";
import type { UserSettings } from "@/lib/types";
import { currentShiftDay, scheduleSlots, parseDay, windowDays, worklogProgress } from "@/lib/worklog";

export function OverviewSummary({ today, timezone, pendingToday }: {
  today: string; timezone: string; pendingToday?: number;
}) {
  const { session } = useTaskData();
  const ready = useAfterFirstTaskLoad();
  const { view, workQuery, online, setSnapshot } = useWorklogView(today, timezone, !ready);
  const now = useNow();
  const hour = now.getHours();
  // Observe the settings read already shared by the shell and work log. This
  // lets a first-time visitor type as soon as their schedule is available.
  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: ({ signal }) => api<UserSettings>("/settings", { signal }, { expectedUserId: session.user.id }),
    enabled: false,
  });
  const start = settings?.work_start_hour ?? view?.start;
  const end = settings?.work_end_hour ?? view?.end;
  const shift = start !== undefined && end !== undefined && scheduleSlots(start, end).includes(hour)
    ? currentShiftDay(now, start, end) : null;
  const { saveEntry, statusFor, pendingNoteFor, retryFailedSaves, hasFailedSaves } = useWorklogSave(session.user.id, today, timezone, online, setSnapshot);
  const completed = useQuery({
    queryKey: ["completed", "due-count", session.user.id, today, timezone],
    enabled: ready,
    queryFn: ({ signal }) => api<number>(`/tasks/completed/count?day=${today}&timezone_name=${encodeURIComponent(timezone)}`, { signal }, { expectedUserId: session.user.id }),
    staleTime: 30_000,
  });
  const done = completed.data;
  const total = pendingToday !== undefined && done !== undefined ? pendingToday + done : undefined;
  const days = windowDays(today);
  const { counts, total: weeklyHours } = worklogProgress(days, view?.entries ?? []);
  const hasFullWeek = view?.today === today;
  const goal = view?.goal;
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
                const known = view && day <= view.today && day >= windowDays(view.today)[0];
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
        {view && !workQuery.data && <small>Saved work log</small>}
      </div>
      {hasFailedSaves || (workQuery.isError && !workQuery.isFetching) || (completed.isError && !completed.isFetching) ? (
        <WorklogSyncWarning
          message={hasFailedSaves ? "Some work log changes weren’t saved." : "Couldn’t refresh progress."}
          disabled={!online}
          onRetry={() => {
            if (completed.isError) void completed.refetch();
            if (!retryFailedSaves() && workQuery.isError) void workQuery.refetch();
          }}
        />
      ) : null}
      {shift && (
        <div className="max-w-3xl">
          <WorklogSlot
            key={`${session.user.id}:${shift}:${hour}`}
            day={shift} hour={hour} current labelPrefix="Current hour · "
            serverNote={view?.entries.find(entry => entry.entry_date === shift && entry.hour_slot === hour)?.note ?? ""}
            pendingNote={pendingNoteFor(shift, hour)}
            status={statusFor(shift, hour)} readOnly={!online} onSave={saveEntry}
          />
          {!online && <p className="mt-1 text-xs text-[var(--muted)]">Reconnect to save changes.</p>}
        </div>
      )}
    </header>
  );
}
