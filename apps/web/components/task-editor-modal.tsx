"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { addTaskDays, localDay } from "@/lib/task-view";
import type { Task } from "@/lib/types";
import { useDialogBehavior } from "@/components/use-dialog-behavior";
import { useTaskData } from "@/components/task-data-provider";

export type TaskEditorPayload = {
  title: string;
  description?: string | null;
  due_at?: string | null;
  due_date?: string | null;
  end_at?: string | null;
  end_date?: string | null;
  reminder_minutes_before?: number | null;
  recurrence_rule?: string | null;
  recurrence_timezone?: string | null;
};

const reminderOptions = [
  ["No heads up", ""],
  ["15 min before", "15"],
  ["30 min before", "30"],
  ["1 hr before", "60"],
  ["3 hr before", "180"],
  ["1 day early", "1440"],
] as const;

const durationOptions = [
  ["No duration", ""],
  ["30 min", "30"],
  ["1 hr", "60"],
  ["2 hr", "120"],
  ["3 hr", "180"],
] as const;

const repeatOptions = [
  ["Don't repeat", ""],
  ["Daily", "FREQ=DAILY"],
  ["Weekly", "FREQ=WEEKLY"],
  ["Every 2 weeks", "FREQ=WEEKLY;INTERVAL=2"],
  ["Monthly", "FREQ=MONTHLY"],
  ["Yearly", "FREQ=YEARLY"],
] as const;

function dateValue(task?: Task | null) {
  if (task?.due_date) return task.due_date;
  if (!task?.due_at) return "";
  return formatInTimeZone(task.due_at, task.recurrence_timezone || deviceTimezone(), "yyyy-MM-dd");
}

function timeValue(value?: string | null, timezone?: string | null) {
  if (!value) return "";
  return formatInTimeZone(value, timezone || deviceTimezone(), "HH:mm");
}

function deviceTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function zonedDateTimeIso(date: string, time: string, timezone: string) {
  return fromZonedTime(`${date}T${time}:00`, timezone).toISOString();
}

function durationFromTask(task?: Task | null) {
  if (!task?.due_at || !task.end_at) return "";
  const minutes = Math.round((new Date(task.end_at).getTime() - new Date(task.due_at).getTime()) / 60000);
  return durationOptions.some(([, value]) => value === String(minutes)) ? String(minutes) : "";
}

function repeatBase(rule: string | null | undefined) {
  if (!rule) return "";
  return rule
    .split(";")
    .filter((part) => !part.startsWith("UNTIL="))
    .join(";");
}

function repeatUntilValue(rule: string | null | undefined, timezone?: string | null) {
  const until = rule?.split(";").find((part) => part.startsWith("UNTIL="))?.split("=")[1];
  if (!until) return "";
  const normalized = until.replace("Z", "");
  const year = normalized.slice(0, 4);
  const month = normalized.slice(4, 6);
  const day = normalized.slice(6, 8);
  if (normalized.includes("T")) {
    const hour = normalized.slice(9, 11);
    const minute = normalized.slice(11, 13);
    const second = normalized.slice(13, 15);
    return formatInTimeZone(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`, timezone || deviceTimezone(), "yyyy-MM-dd");
  }
  return year && month && day ? `${year}-${month}-${day}` : "";
}

function withRepeatUntil(rule: string, untilDate: string, timed: boolean, timezone: string) {
  if (!rule || !untilDate) return rule || null;
  if (!timed) return `${rule};UNTIL=${untilDate.replaceAll("-", "")}`;
  const until = fromZonedTime(`${untilDate}T23:59:59`, timezone).toISOString();
  const stamp = `${until.replaceAll("-", "").replaceAll(":", "").split(".")[0]}Z`;
  return `${rule};UNTIL=${stamp}`;
}

export function TaskEditorModal({
  mode,
  task,
  open,
  onClose,
  onSave,
}: {
  mode: "create" | "edit";
  task?: Task | null;
  open: boolean;
  onClose: () => void;
  onSave: (payload: Partial<TaskEditorPayload>) => Promise<unknown>;
}) {
  const readOnly = Boolean(task?.is_preview || task?.source === "google");
  const { canWrite } = useTaskData();
  const allowReminderOnly = Boolean(task?.source === "google" && task?.due_at && !task?.is_preview);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [duration, setDuration] = useState("");
  const [reminder, setReminder] = useState("");
  const [repeat, setRepeat] = useState("");
  const [repeatUntil, setRepeatUntil] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const scheduleId = useId();
  const overlayRef = useRef<HTMLDivElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const dialogRef = useDialogBehavior<HTMLFormElement>(open, onClose);

  useEffect(() => {
    if (!open) return;
    setTitle(task?.title ?? "");
    setDescription(task?.description ?? "");
    setDate(dateValue(task));
    setTime(task?.due_at ? timeValue(task.due_at, task.recurrence_timezone) : "");
    setDuration(durationFromTask(task));
    setReminder(task?.due_at ? task.reminder_minutes_before?.toString() ?? "" : "15");
    setRepeat(repeatBase(task?.recurrence_rule));
    setRepeatUntil(repeatUntilValue(task?.recurrence_rule, task?.recurrence_timezone));
    setError("");
    setSaving(false);
  }, [open, task]);

  useEffect(() => {
    const overlay = overlayRef.current;
    const viewport = window.visualViewport;
    if (!open || !overlay || !viewport) return;

    const fitEditor = () => {
      overlay.style.setProperty("--task-viewport-top", `${viewport.offsetTop}px`);
      overlay.style.setProperty("--task-viewport-height", `${viewport.height}px`);
      if (!window.matchMedia("(width < 1024px)").matches) return;
      const fields = fieldsRef.current;
      const focused = document.activeElement;
      if (!fields || !focused || !fields.contains(focused)) return;
      const field = focused.getBoundingClientRect();
      const bounds = fields.getBoundingClientRect();
      if (field.top < bounds.top + 4) fields.scrollTop += field.top - bounds.top - 4;
      else if (field.bottom > bounds.bottom - 4) fields.scrollTop += field.bottom - bounds.bottom + 4;
    };
    fitEditor();
    viewport.addEventListener("resize", fitEditor);
    viewport.addEventListener("scroll", fitEditor);
    return () => {
      viewport.removeEventListener("resize", fitEditor);
      viewport.removeEventListener("scroll", fitEditor);
    };
  }, [open]);

  if (!open) return null;

  const today = localDay(new Date(), deviceTimezone());
  const tomorrow = addTaskDays(today, 1);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError("");
    if (!canWrite) { setError("Reconnect and refresh tasks before saving. Your draft has not been submitted."); return; }
    if (readOnly && !allowReminderOnly) {
      onClose();
      return;
    }
    if (!readOnly && !title.trim()) {
      setError("Task title cannot be empty.");
      return;
    }
    setSaving(true);
    try {
      if (allowReminderOnly) {
        await onSave({ reminder_minutes_before: reminder ? Number(reminder) : null });
      } else {
        const timed = Boolean(date && time);
        const recurrenceTimezone = timed && repeat ? task?.recurrence_timezone || deviceTimezone() : null;
        const interpretationTimezone = task?.recurrence_timezone || recurrenceTimezone || deviceTimezone();
        const dueAt = timed ? zonedDateTimeIso(date, time, interpretationTimezone) : null;
        const endAt =
          dueAt && duration
            ? new Date(new Date(dueAt).getTime() + Number(duration) * 60000).toISOString()
            : null;
        await onSave({
          title: title.trim(),
          description: description.trim() || null,
          due_at: dueAt,
          due_date: date && !timed ? date : null,
          end_at: endAt,
          end_date: null,
          reminder_minutes_before: timed && reminder ? Number(reminder) : null,
          recurrence_rule: date && repeat ? withRepeatUntil(repeat, repeatUntil, timed, interpretationTimezone) : null,
          recurrence_timezone: recurrenceTimezone,
        });
      }
      onClose();
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : "Unable to save task.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="responsive-dialog-overlay task-editor-overlay"
      ref={overlayRef}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <form
        aria-labelledby="task-editor-title"
        aria-modal="true"
        className="responsive-dialog-surface task-editor max-w-[460px] p-5"
        onSubmit={submit}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <div className="task-editor-heading mb-3 flex flex-wrap items-center justify-between gap-1 lg:gap-3">
          <div>
            <h2 className="text-base font-black lg:text-xl" id="task-editor-title">
              {mode === "create" ? "New Task" : readOnly ? "Google Calendar event" : "Edit Task"}
            </h2>
            {task?.source === "google" ? (
              <p className="mt-1 text-sm text-[var(--muted)]">
                Google Calendar tasks are read-only, but you can set an extra reminder.
              </p>
            ) : null}
          </div>
          {mode === "create" && (
            <div aria-label="Quick due dates" className="task-editor-quick-dates ml-auto flex shrink-0 gap-1 lg:gap-2" role="group">
              {[["Today", today], ["Tomorrow", tomorrow]].map(([label, value]) => (
                <button
                  aria-pressed={date === value}
                  className={`btn ${date === value ? "btn-primary" : "btn-secondary"}`}
                  key={label}
                  onClick={() => setDate(value)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button aria-label="Close task editor" className="icon-button shrink-0" onClick={onClose} type="button">
            <X size={18} />
          </button>
        </div>

        <div className="task-editor-fields space-y-2" ref={fieldsRef}>
          <label className="block">
            <input
              aria-label="Task title"
              className="field"
              data-dialog-initial-focus={!readOnly ? true : undefined}
              disabled={readOnly}
              enterKeyHint="next"
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || !window.matchMedia("(width < 1024px)").matches) return;
                event.preventDefault();
                notesRef.current?.focus();
              }}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Title"
              required={!readOnly}
              value={title}
            />
          </label>
          <label className="block">
            <textarea
              aria-label="Task notes"
              className="field task-editor-notes resize-y"
              ref={notesRef}
              rows={2}
              disabled={readOnly}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="Notes"
              value={description}
            />
          </label>
          <div className="task-editor-grid grid grid-cols-2 items-end gap-x-2 gap-y-3">
            <div className="min-w-0">
              <label className="mb-1 block text-sm font-medium text-[var(--muted)]" htmlFor={`${scheduleId}-due-date`}>Due date</label>
              <input id={`${scheduleId}-due-date`} className="field" disabled={readOnly} onChange={(event) => setDate(event.target.value)} type="date" value={date} />
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-sm font-medium text-[var(--muted)]" htmlFor={`${scheduleId}-due-time`}>Due time</label>
              <input id={`${scheduleId}-due-time`} className="field" disabled={readOnly || !date} onChange={(event) => setTime(event.target.value)} type="time" value={time} />
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-sm font-medium text-[var(--muted)]" htmlFor={`${scheduleId}-duration`}>Duration</label>
              <select id={`${scheduleId}-duration`} className="field" disabled={readOnly || !date || !time} onChange={(event) => setDuration(event.target.value)} value={duration}>
                {durationOptions.map(([label, value]) => (
                  <option key={label} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-sm font-medium text-[var(--muted)]" htmlFor={`${scheduleId}-reminder`}>Reminder</label>
              <select id={`${scheduleId}-reminder`} className="field" disabled={(!date || !time) && !allowReminderOnly} onChange={(event) => setReminder(event.target.value)} value={(date && time) || allowReminderOnly ? reminder : ""}>
                {reminder && !reminderOptions.some(([, value]) => value === reminder) ? (
                  <option value={reminder}>{reminder} min before</option>
                ) : null}
                {reminderOptions.map(([label, value]) => (
                  <option key={label} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-sm font-medium text-[var(--muted)]" htmlFor={`${scheduleId}-repeat`}>Repeat</label>
              <select id={`${scheduleId}-repeat`} className="field" disabled={readOnly || !date} onChange={(event) => setRepeat(event.target.value)} value={repeat}>
                {repeatOptions.map(([label, value]) => (
                  <option key={label} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label className="mb-1 block text-sm font-medium text-[var(--muted)]" htmlFor={`${scheduleId}-repeat-until`}>Repeat until</label>
              <input
                id={`${scheduleId}-repeat-until`}
                className="field"
                disabled={readOnly || !repeat}
                onChange={(event) => setRepeatUntil(event.target.value)}
                type="date"
                value={repeatUntil}
              />
            </div>
          </div>
          {error ? <p role="alert" className="mt-4 rounded-lg bg-[#fff2e8] p-3 text-sm font-bold text-[#9a3412]">{error}</p> : null}
        </div>

        <div className="dialog-actions flex flex-wrap justify-end gap-3">
          {!canWrite ? <p role="status" className="w-full text-sm text-[var(--muted)]">Task changes are paused until a fresh API response arrives. Your draft stays here.</p> : null}
          <button className="btn btn-secondary" onClick={onClose} type="button">
            Cancel
          </button>
          {readOnly && !allowReminderOnly ? null : (
            <button className="btn btn-primary" disabled={saving || !canWrite} type="submit">
              {saving ? <Loader2 className="animate-spin" size={18} /> : null}
              {mode === "create" ? "Add task" : "Save changes"}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
