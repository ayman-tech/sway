"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useTaskData } from "@/components/task-data-provider";
import { useAfterFirstTaskLoad } from "@/components/use-task-load-order";
import { useWorklogView } from "@/components/use-worklog-view";
import { api } from "@/lib/api";
import { parseDay, windowDays, worklogProgress } from "@/lib/worklog";

export function OverviewSummary({ today, timezone, pendingToday }: {
  today: string; timezone: string; pendingToday?: number;
}) {
  const { session } = useTaskData();
  const ready = useAfterFirstTaskLoad();
  const { view, workQuery } = useWorklogView(today, timezone, ready);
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
        {(completed.isError || workQuery.isError) && <button className="btn btn-secondary mt-2" onClick={() => {
          if (completed.isError) void completed.refetch();
          if (workQuery.isError) void workQuery.refetch();
        }}>Retry progress</button>}
      </div>
    </header>
  );
}
