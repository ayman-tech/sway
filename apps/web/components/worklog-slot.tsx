"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Check, Loader2 } from "lucide-react";
import { slotLabel } from "@/lib/worklog";

export type SlotStatus = "idle" | "saving" | "saved" | "error";

const AUTOSAVE_DELAY_MS = 800;
export const NOTE_LIMIT = 2000;

type Props = {
  day: string;
  hour: number;
  serverNote: string;
  pendingNote?: string;
  status: SlotStatus;
  current: boolean;
  readOnly?: boolean;
  placeholder?: string;
  labelPrefix?: string;
  onSave: (day: string, hour: number, note: string) => void;
};

export function WorklogSlot({ day, hour, serverNote, pendingNote, status, current, onSave, labelPrefix, placeholder = "What did you work on?", readOnly = false }: Props) {
  const [draft, setDraft] = useState(pendingNote ?? serverNote);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const unsent = useRef(false);
  const [editing, setEditing] = useState(false);
  // Latest values for the flush callbacks below, which run from timers and cleanups.
  const latest = useRef({ draft, serverNote, onSave, readOnly });
  latest.current = { draft, serverNote, onSave, readOnly };
  const submitted = useRef<string | null>(null);
  const holdDraft = status === "saving" || status === "error";

  // A refresh can finish between a keystroke and its debounced PUT.
  // Only adopt remote text once our latest edit has been acknowledged.
  useEffect(() => {
    if (unsent.current || holdDraft) return;
    if (submitted.current !== null && serverNote !== submitted.current) return;
    submitted.current = null;
    setDraft(serverNote);
  }, [serverNote, holdDraft]);

  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    if (latest.current.readOnly) return;
    const text = latest.current.draft.trim();
    if (!unsent.current) return;
    submitted.current = text;
    unsent.current = false;
    setEditing(false);
    latest.current.onSave(day, hour, text);
  }, [day, hour]);

  useEffect(() => {
    if (!readOnly && unsent.current) flush();
  }, [readOnly, flush]);

  // Save pending edits when the tab is hidden, and when leaving the day/slot.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") flush(); };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onHide);
      flush();
    };
  }, [flush]);

  const id = `worklog-${day}-${hour}`;

  return (
    <div className={`worklog-slot panel p-3 lg:p-4 ${current ? "worklog-slot-current" : ""}`}>
      <div className="worklog-slot-head">
        <label className="text-sm font-black tabular-nums lg:text-base" htmlFor={id}>
          {labelPrefix}{slotLabel(hour)}
          {current && !labelPrefix ? <span className="worklog-now-badge">Now</span> : null}
        </label>
        <span aria-live="polite" className="worklog-slot-status" role="status">
          {editing ? "Unsaved" : null}
          {!editing && status === "saving" ? <><Loader2 className="animate-spin motion-reduce:animate-none" size={14} /> Saving…</> : null}
          {!editing && status === "saved" ? <><Check size={14} /> Saved</> : null}
          {status === "error" ? (
            <>
              <AlertCircle size={14} /> Not saved
            </>
          ) : null}
        </span>
      </div>
      <textarea
        className="field worklog-note"
        id={id}
        maxLength={NOTE_LIMIT}
        onBlur={() => flush()}
        onChange={(event) => {
          unsent.current = true;
          latest.current.draft = event.target.value;
          setEditing(true);
          setDraft(event.target.value);
          clearTimeout(timer.current);
          timer.current = setTimeout(flush, AUTOSAVE_DELAY_MS);
        }}
        placeholder={placeholder}
        ref={textarea}
        rows={1}
        readOnly={readOnly}
        value={draft}
      />
    </div>
  );
}
