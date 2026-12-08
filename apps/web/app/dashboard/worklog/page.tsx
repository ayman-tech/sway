"use client";

import { format } from "date-fns";
import { Check, ChevronLeft, ChevronRight, Copy } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api";
import type { UserSettings } from "@/lib/types";
import { useReleaseTasksWhen } from "@/components/use-task-load-order";
import { WorklogSlot } from "@/components/worklog-slot";
import { useTaskData } from "@/components/task-data-provider";
import { beginSnapshotMutation, finishSnapshotMutation, quarantineSnapshots } from "@/lib/task-snapshots";
import { useWorklogView } from "@/components/use-worklog-view";
import { useNow } from "@/components/use-now";
import { useWorklogSave } from "@/components/use-worklog-save";
import { DashboardWarning } from "@/components/dashboard-warning";
import { WorklogProgress } from "@/components/worklog-progress";
import {
  currentShiftDay, dayAsText, dayIso, dayLayout, loggedCount, parseDay, scheduleSlots,
  windowDays, worklogProgress,
} from "@/lib/worklog";

export default function WorklogPage() {
  const qc = useQueryClient();
  const { session } = useTaskData();
  const userId = session.user.id;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const now = useNow();
  const today = dayIso(now);
  const days = useMemo(() => windowDays(today), [today]);
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    setPicked(new URLSearchParams(window.location.search).get("day"));
  }, []);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [celebration, setCelebration] = useState(false);
  const celebrated = useRef(new Set<string>());
  useEffect(() => { if (!celebration) return; const timer = setTimeout(() => setCelebration(false), 4500); return () => clearTimeout(timer); }, [celebration]);

  // Shares the cache entry the dashboard shell fills, so settings load once.
  const { workQuery, settingsQuery, view, online, setSnapshot } = useWorklogView(today, timezone);
  // This page's data goes first; the task list loads once it has arrived (or failed).
  useReleaseTasksWhen(workQuery.isFetched);
  const start = view?.start;
  const end = view?.end;
  const ready = Boolean(view);
  const canEditNotes = ready && online;
  const canEditGoal = Boolean(settingsQuery.data && !settingsQuery.error && online);

  const shiftDay = start !== undefined && end !== undefined ? currentShiftDay(now, start, end) : today;
  const day = picked && days.includes(picked) ? picked : shiftDay;
  const dayIndex = days.indexOf(day);

  const { saveEntry, statusFor, pendingNoteFor, retryFailedSaves, hasFailedSaves } = useWorklogSave(userId, today, timezone, canEditNotes, setSnapshot, (previous, entries) => {
      const goal = view?.goal;
      const badge = `${userId}:${today}:${goal}`;
      if (goal && worklogProgress(days, previous).total < goal && worklogProgress(days, entries).total >= goal && !celebrated.current.has(badge)) {
        celebrated.current.add(badge); setCelebration(true);
      }
  });

  const notes = useMemo(() => {
    const map = new Map<number, string>();
    for (const entry of view?.entries ?? []) {
      if (entry.entry_date < days[0] || entry.entry_date > today) continue;
      if (entry.entry_date === day) map.set(entry.hour_slot, entry.note);
    }
    return map;
  }, [view?.entries, day, days, today]);
  const slots = useMemo(() => (start !== undefined && end !== undefined ? scheduleSlots(start, end) : []), [start, end]);
  const layout = dayLayout(slots, notes);
  const logged = loggedCount(slots, notes);
  const dayLabel = format(parseDay(day), "EEEE, MMM d");
  const progress = useMemo(() => worklogProgress(days, view?.entries ?? []), [days, view?.entries]);

  const [jumpHour, setJumpHour] = useState(false);
  useEffect(() => {
    if (!jumpHour) return;
    document.getElementById(`worklog-${shiftDay}-${now.getHours()}`)?.closest(".worklog-slot")?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    setJumpHour(false);
  }, [jumpHour, shiftDay, now]);
  const saveGoal = async (goal: number | null) => {
    if (!canEditGoal || !navigator.onLine) throw new Error("Refresh your work log before changing the goal.");
    const ticket = await beginSnapshotMutation(userId, "worklog").catch(() => { quarantineSnapshots(); return null; });
    try {
      const settings = await api<UserSettings>("/settings", { method: "PATCH", body: JSON.stringify({ work_weekly_goal_hours: goal }) }, { expectedUserId: userId });
      qc.setQueryData(["settings"], settings);
      setCelebration(false);
    } finally {
      if (ticket) await finishSnapshotMutation(ticket).catch(quarantineSnapshots);
      void qc.invalidateQueries({ queryKey: ["worklog"] });
    }
  };

  const copyDay = async () => {
    setCopyError("");
    try {
      await navigator.clipboard.writeText(dayAsText(`Work log - ${dayLabel}`, layout, notes));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyError("Unable to copy. Check clipboard permission and try again.");
    }
  };

  const notesFailed = workQuery.isError && workQuery.fetchStatus === "idle";
  const settingsFailed = settingsQuery.isError && settingsQuery.fetchStatus === "idle";
  const error = notesFailed ? workQuery.error : settingsFailed ? settingsQuery.error : null;
  const waitingForNetwork = !online || workQuery.fetchStatus === "paused";
  const retrying = workQuery.isFetching || settingsQuery.isFetching;
  const syncFailure = hasFailedSaves
    ? "Some work log changes weren’t saved."
    : error
      ? ready ? "Couldn’t refresh the work log." : error instanceof ApiError ? error.message : "Unable to load your work log."
      : null;
  const retry = () => {
    if (settingsFailed) void settingsQuery.refetch({ cancelRefetch: false });
    if (!(canEditNotes && retryFailedSaves()) && notesFailed) void workQuery.refetch({ cancelRefetch: false });
  };

  const renderSlot = (hour: number) => (
    <WorklogSlot
      current={day === shiftDay && hour === now.getHours()}
      day={day}
      hour={hour}
      key={`${day}-${hour}`}
      onSave={saveEntry}
      serverNote={notes.get(hour) ?? ""}
      status={statusFor(day, hour)}
      pendingNote={pendingNoteFor(day, hour)}
      readOnly={!canEditNotes}
    />
  );

  return (
    <section className="worklog-page space-y-4 lg:space-y-5">
      <div className="hidden lg:block">
        <h1 className="text-3xl font-black">Work log</h1>
        <p className="mt-1 text-[var(--muted)]">A little progress, made visible.</p>
      </div>

      <div className="worklog-layout">
      {ready ? <WorklogProgress days={days} day={day} logged={logged} scheduled={slots.length} extra={layout.extra.length} progress={progress} goal={view?.goal ?? null} canEdit={canEditGoal} onSelect={setPicked} onGoal={saveGoal} celebration={celebration} /> : null}
      <div className="worklog-editor space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 truncate text-lg font-bold text-[var(--foreground)]">{dayLabel}</p>
        <div className="flex gap-2">
          <button
            aria-label="Previous day"
            className="btn btn-secondary min-w-11 px-2"
            disabled={dayIndex <= 0}
            onClick={() => setPicked(days[dayIndex - 1])}
          >
            <ChevronLeft size={18} />
          </button>
          <button
            aria-label="Next day"
            className="btn btn-secondary min-w-11 px-2"
            disabled={dayIndex < 0 || dayIndex >= days.length - 1}
            onClick={() => setPicked(days[dayIndex + 1])}
          >
            <ChevronRight size={18} />
          </button>
        </div>
      </div>

      {syncFailure ? (
        <DashboardWarning message={syncFailure} onRetry={retry} disabled={!online} />
      ) : null}
      {ready && (waitingForNetwork || retrying) ? (
        <p role="status" className="text-xs text-[var(--muted)]">
          {waitingForNetwork ? "Saved work log · Waiting for connection…" : "Syncing work log…"} · Last sync: {new Date(view!.fetchedAt).toLocaleString()}
        </p>
      ) : null}

      {!ready && !error ? (
        <div aria-busy="true" aria-live="polite" className="space-y-3" role="status">
          <p className="text-sm font-medium text-[var(--muted)]">
            {waitingForNetwork ? "Waiting for connection…" : "Loading work log..."}
          </p>
          {[0, 1, 2, 3].map((item) => (
            <div
              aria-hidden="true"
              className="panel h-[96px] animate-pulse bg-[var(--nav-hover)] motion-reduce:animate-none"
              key={item}
            />
          ))}
        </div>
      ) : null}

      {ready ? (
        <>
          <div className="grid gap-2 sm:flex sm:items-center sm:justify-between sm:gap-3">
            <p className="shrink-0 text-sm text-[var(--muted)]" role="status">
              {logged} of {slots.length} {slots.length === 1 ? "hour" : "hours"} logged
            </p>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:justify-end">
            <button className="btn btn-secondary" disabled={!ready} onClick={() => { setPicked(shiftDay); setJumpHour(true); }} type="button">Current hour</button>
            <button className="btn btn-secondary" disabled={!logged && !layout.extra.length} onClick={() => void copyDay()} type="button">
              {copied ? <Check size={17} /> : <Copy size={17} />} {copied ? "Copied" : "Copy day"}
            </button>
            </div>
          </div>
          {copyError ? <DashboardWarning message={copyError} onRetry={() => void copyDay()} /> : null}
          <div className="space-y-2.5 lg:space-y-3">{layout.scheduled.map(renderSlot)}</div>
          {layout.extra.length ? (
            <section>
              <h2 className="mb-1 text-lg font-bold lg:text-xl lg:font-black">Outside your work schedule</h2>
              <p className="mb-2.5 text-sm text-[var(--muted)] lg:mb-3">
                These hours have notes but are no longer in your schedule.
              </p>
              <div className="space-y-2.5 lg:space-y-3">{layout.extra.map(renderSlot)}</div>
            </section>
          ) : null}
        </>
      ) : null}
      </div>
      </div>
    </section>
  );
}
