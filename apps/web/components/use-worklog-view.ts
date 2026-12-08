"use client";

import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTaskData } from "@/components/task-data-provider";
import { api, ApiError } from "@/lib/api";
import type { WorkLogEntry } from "@/lib/types";
import { loadWorklogSnapshot, readSnapshotTicket, saveWorklogSnapshot, type SnapshotTicket, type WorklogSnapshot } from "@/lib/task-snapshots";
import { shouldRetryTaskRead, taskRetryDelay } from "@/lib/task-recovery";
import { settingsQueryOptions } from "@/lib/settings-query";
import { windowDays } from "@/lib/worklog";

export type WorklogRead = { entries: WorkLogEntry[]; ticket: SnapshotTicket | null; fetchedAt: number };

export function worklogQueryKey(userId: string, timezone: string, today: string) {
  return ["worklog", userId, timezone, windowDays(today)[0], today] as const;
}

function accessDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function useWorklogView(today: string, timezone: string, deferRefresh = false) {
  const { session, cacheEnabled } = useTaskData();
  const userId = session.user.id;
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
  const enabled = !deferRefresh || !cacheEnabled || (snapshotChecked && !snapshot);
  const settingsQuery = useQuery({ ...settingsQueryOptions(userId), enabled });
  const workQuery = useQuery({
    enabled,
    queryKey: worklogQueryKey(userId, timezone, today),
    retry: shouldRetryTaskRead, retryDelay: taskRetryDelay,
    queryFn: async ({ signal }): Promise<WorklogRead> => {
      const ticket = await readSnapshotTicket(userId, "worklog").catch(() => null);
      signal.throwIfAborted();
      const entries = await api<WorkLogEntry[]>(`/worklog?today=${today}`, { signal }, { expectedUserId: userId });
      return { entries, ticket, fetchedAt: Date.now() };
    },
  });
  const notesDenied = accessDenied(workQuery.error);
  const scheduleDenied = accessDenied(settingsQuery.error);
  const saved = cacheEnabled && snapshot?.userId === userId && snapshot.timezone === timezone ? snapshot : null;
  const read = workQuery.data;
  const settings = settingsQuery.data;
  useEffect(() => {
    if (notesDenied || scheduleDenied || !read?.ticket || !settings) return;
    const { ticket, ...data } = read;
    void saveWorklogSnapshot(ticket, {
      ...data, version: 1, userId, timezone, today,
      start: settings.work_start_hour, end: settings.work_end_hour, goal: settings.work_weekly_goal_hours ?? null,
    }).catch(() => {});
  }, [read, notesDenied, scheduleDenied, settings, today, timezone, userId]);

  const start = scheduleDenied ? undefined : settings?.work_start_hour ?? saved?.start;
  const end = scheduleDenied ? undefined : settings?.work_end_hour ?? saved?.end;
  const goal = scheduleDenied ? null : settings ? settings.work_weekly_goal_hours ?? null : saved?.goal ?? null;
  const entries = notesDenied ? undefined : read?.entries ?? saved?.entries;
  const entriesDay = notesDenied ? undefined : read ? today : saved?.today;
  const fetchedAt = read?.fetchedAt ?? saved?.fetchedAt;
  const view: WorklogSnapshot | null = start !== undefined && end !== undefined && entries && entriesDay && fetchedAt !== undefined
    ? { version: 1, userId, timezone, today: entriesDay, fetchedAt, start, end, goal, entries }
    : null;
  return { workQuery, settingsQuery, view, start, end, goal, entries, entriesDay, online, setSnapshot };
}
