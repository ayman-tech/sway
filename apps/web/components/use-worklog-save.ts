"use client";

import type { Dispatch, SetStateAction } from "react";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { WorkLogEntry } from "@/lib/types";
import { beginSnapshotMutation, finishSnapshotMutation, quarantineSnapshots, type WorklogSnapshot } from "@/lib/task-snapshots";
import { shouldRetryTaskRead, taskRetryDelay } from "@/lib/task-recovery";
import { worklogQueryKey, type WorklogRead } from "./use-worklog-view";
import { windowDays } from "@/lib/worklog";
import type { SlotStatus } from "./worklog-slot";

type SaveVars = { day: string; hour: number; note: string; today: string };

function failedSaves(saves: { status: string; vars?: SaveVars }[], today: string) {
  const latest = new Map<string, (typeof saves)[number]>();
  const firstDay = windowDays(today)[0];
  for (const save of saves) {
    const { vars } = save;
    if (vars && vars.day >= firstDay && vars.day <= today) latest.set(`${vars.day}:${vars.hour}`, save);
  }
  return [...latest.values()].flatMap(({ status, vars }) => status === "error" && vars ? [vars] : []);
}

function withEntry(entries: WorkLogEntry[] | undefined, entry: WorkLogEntry) {
  const rest = (entries ?? []).filter((e) => !(e.entry_date === entry.entry_date && e.hour_slot === entry.hour_slot));
  return entry.note ? [...rest, entry] : rest;
}

export function useWorklogSave(userId: string, today: string, timezone: string, canEdit: boolean,
  setSnapshot: Dispatch<SetStateAction<WorklogSnapshot | null>>,
  onUpdated?: (previous: WorkLogEntry[], entries: WorkLogEntry[]) => void,
) {
  const qc = useQueryClient();
  const mutationKey = ["worklog-save", userId];
  const worklogKey = ["worklog", userId];
  const saveFilter = { mutationKey, exact: true };
  const save = useMutation({
    mutationKey,
    networkMode: "always",
    scope: { id: `worklog-save:${userId}` },
    retry: shouldRetryTaskRead,
    retryDelay: taskRetryDelay,
    mutationFn: async (variables: SaveVars) => {
      const { day, hour, note, today } = variables;
      const latest = qc.getMutationCache().findAll(saveFilter).findLast(({ state }) => {
        const edit = state.variables as SaveVars | undefined;
        return edit?.day === day && edit.hour === hour;
      });
      // A newer edit can be queued while this one waits to retry.
      if (latest?.state.variables !== variables) throw new Error("Work log edit superseded.");
      if (!canEdit || !navigator.onLine) throw new Error("Refresh the work log before saving.");
      const ticket = await beginSnapshotMutation(userId, "worklog").catch(() => { quarantineSnapshots(); return null; });
      try { return await api<WorkLogEntry>(`/worklog/${day}/${hour}`, { method: "PUT", body: JSON.stringify({ note, today }) }, { expectedUserId: userId }); }
      finally { if (ticket) await finishSnapshotMutation(ticket).catch(quarantineSnapshots); }
    },
    // A fetch already in flight could return the note from before this save.
    onMutate: () => qc.cancelQueries({ queryKey: worklogKey }),
    onSuccess: async (entry, variables) => {
      await qc.cancelQueries({ queryKey: worklogKey });
      setSnapshot(old => old && old.userId === userId ? { ...old, entries: withEntry(old.entries, entry) } : old);
      const key = worklogQueryKey(userId, timezone, variables.today);
      const old = qc.getQueryData<WorklogRead>(key);
      if (!old) return;
      const entries = withEntry(old.entries, entry);
      onUpdated?.(old.entries, entries);
      qc.setQueryData(key, { ...old, entries });
    },
    onSettled: () => {
      // The current save still counts as pending inside onSettled.
      if (qc.isMutating(saveFilter) === 1) void qc.invalidateQueries({ queryKey: worklogKey });
    },
  });
  const saveEntry = (entryDay: string, hour: number, note: string) =>
    save.mutate({ day: entryDay, hour, note, today });

  const saves = useMutationState({
    filters: saveFilter,
    select: (mutation) => ({ status: mutation.state.status, vars: mutation.state.variables as SaveVars | undefined }),
  });
  const statusFor = (entryDay: string, hour: number): SlotStatus => {
    let result: SlotStatus = "idle";
    for (const { status, vars } of saves) {
      if (vars?.day !== entryDay || vars.hour !== hour) continue;
      result = status === "pending" ? "saving" : status === "error" ? "error" : status === "success" ? "saved" : result;
    }
    return result;
  };

  const pendingNoteFor = (day: string, hour: number) => {
    const latest = saves.findLast(({ vars }) => vars?.day === day && vars.hour === hour);
    return latest?.status === "error" || latest?.status === "pending" ? latest.vars?.note : undefined;
  };

  const retryFailedSaves = () => {
    // A blur immediately before the click may already have submitted a newer note.
    const current = qc.getMutationCache().findAll(saveFilter)
      .map(({ state }) => ({ status: state.status, vars: state.variables as SaveVars | undefined }));
    const failed = failedSaves(current, today);
    for (const edit of failed) save.mutate({ ...edit, today });
    return failed.length > 0;
  };

  return { saveEntry, statusFor, pendingNoteFor, retryFailedSaves, hasFailedSaves: failedSaves(saves, today).length > 0 };
}
