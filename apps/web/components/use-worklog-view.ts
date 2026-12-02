"use client";

import { useState, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTaskData } from "@/components/task-data-provider";
import { api, ApiError } from "@/lib/api";
import type { UserSettings, WorkLogEntry } from "@/lib/types";
import { loadWorklogSnapshot, readSnapshotTicket, saveWorklogSnapshot, type WorklogSnapshot } from "@/lib/task-snapshots";
import { shouldRetryTaskRead, taskRetryDelay } from "@/lib/task-recovery";
import { windowDays } from "@/lib/worklog";

export function useWorklogView(today: string, timezone: string, deferRefresh = false) {
  const qc = useQueryClient();
  const { session, cacheEnabled } = useTaskData();
  const userId = session.user.id;
  const days = windowDays(today);
  const [snapshot, setSnapshot] = useState<WorklogSnapshot | null>(null);
  const [snapshotChecked, setSnapshotChecked] = useState(false);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update(); window.addEventListener("online", update); window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);
  useEffect(() => {
    let active = true;
    setSnapshot(null);
    setSnapshotChecked(false);
    if (cacheEnabled) {
      void loadWorklogSnapshot(userId, timezone).then((value) => {
        if (active) setSnapshot(value);
      }).catch(() => {}).finally(() => {
        if (active) setSnapshotChecked(true);
      });
    }
    return () => { active = false; };
  }, [userId, timezone, cacheEnabled]);
  const workQuery = useQuery({
    enabled: !deferRefresh || !cacheEnabled || (snapshotChecked && !snapshot),
    queryKey: ["worklog", userId, timezone, days[0], today],
    retry: shouldRetryTaskRead, retryDelay: taskRetryDelay,
    queryFn: async ({ signal }) => {
      const ticket = await readSnapshotTicket(userId, "worklog").catch(() => null);
      const [settings, entries] = await Promise.all([
        qc.fetchQuery({ queryKey: ["settings"], queryFn: () => api<UserSettings>("/settings", {}, { expectedUserId: userId }), staleTime: 30_000 }),
        api<WorkLogEntry[]>(`/worklog?today=${today}`, { signal }, { expectedUserId: userId }),
      ]);
      signal.throwIfAborted();
      const value: WorklogSnapshot = { version: 1, userId, timezone, today, fetchedAt: Date.now(), start: settings.work_start_hour, end: settings.work_end_hour, goal: settings.work_weekly_goal_hours ?? null, entries };
      if (ticket) await saveWorklogSnapshot(ticket, value).catch(() => {});
      return value;
    },
  });
  const rejected = workQuery.error instanceof ApiError && (workQuery.error.status === 401 || workQuery.error.status === 403);
  const view = rejected ? null : workQuery.data ?? (cacheEnabled && snapshot?.userId === userId && snapshot.timezone === timezone ? snapshot : null);
  return { workQuery, view, online, setSnapshot };
}
