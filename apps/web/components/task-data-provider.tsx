"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { api, ApiError, boundedSession } from "@/lib/api";
import { resumeTaskRead, shouldRetryTaskRead, taskRetryDelay } from "@/lib/task-recovery";
import type { TaskGroup } from "@/lib/types";
import { measureTaskTiming } from "@/lib/request-deadline";
import { SwayLogo } from "@/components/sway-logo";
import { beginSnapshotMutation, claimSnapshotOwner, finishSnapshotMutation, IDLE_LIMIT, loadTaskSnapshot,
  quarantineSnapshots, readSnapshotTicket, readTaskFence, restoreTaskSnapshot, saveTaskSnapshot, setSnapshotPreference,
  type TaskSnapshot, type SnapshotTicket } from "@/lib/task-snapshots";

type TaskData = {
  session: Session; groups: TaskGroup[] | undefined; saved: boolean; fetchedAt: number | null;
  canWrite: boolean; canQueue: boolean; syncing: boolean; fetching: boolean; firstLoadSettled: boolean; releaseTasks: (path: string) => void; waitingForNetwork: boolean; error: Error | null; failureCount: number;
  retry: () => void; mutate: <T>(path: string, init: RequestInit) => Promise<T>;
  cacheEnabled: boolean; cacheWarning: string; setCacheEnabled: (enabled: boolean) => Promise<void>;
  beforeSignOut: () => Promise<void>;
  signOutFailed: () => void;
};
const Context = createContext<TaskData | null>(null);
const channelName = "sway-task-view";
// Pages whose own data loads first; the task list waits for them (or the fallback) before fetching.
const HOLD_PATHS = new Set(["/dashboard/worklog"]);
const HOLD_FALLBACK_MS = 8_000;
// Safety net so the "syncing" state can't stick if the follow-up refresh never starts.
const SETTLE_FALLBACK_MS = 15_000;
type Notice = "logout" | "changed" | "mutation-start" | "mutation-end" | "preference";
function notify(notice: Notice) {
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(channelName); channel.postMessage(notice); channel.close();
  }
  try { localStorage.setItem("sway-task-view-event", JSON.stringify({ notice, nonce: Math.random() })); } catch { /* BroadcastChannel still works. */ }
}

function SessionLoader() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 300);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="grid min-h-dvh place-items-center" role="status">
      {visible ? (
        <div className="flex flex-col items-center gap-5">
          <div className="session-loader-mark">
            <SwayLogo size={48} />
          </div>
          <p className="text-sm font-medium text-[var(--muted)]">Restoring your session…</p>
        </div>
      ) : null}
    </div>
  );
}

export function TaskDataProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [session, setSession] = useState<Session | null>(null);
  const [authPending, setAuthPending] = useState(true);
  const [authError, setAuthError] = useState("");
  const [snapshot, setSnapshot] = useState<TaskSnapshot | null>(null);
  const restoredTimezone = useRef<string | null>(null);
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  const [locked, setLocked] = useState(true);
  const [online, setOnline] = useState(true);
  const [cacheEnabled, setCacheEnabledState] = useState(true);
  const [cacheWarning, setCacheWarning] = useState("");
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const identity = useRef<string | null>(null);
  const generation = useRef(0);
  const authSequence = useRef(0);
  const writable = useRef(false);
  const busy = useRef(false);
  // Mutations this tab started and hasn't finished; further changes queue behind them.
  const ownPending = useRef(0);
  const [pendingCount, setPendingCount] = useState(0);
  const mutationStarted = useRef(false);
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  // True from the last own mutation finishing until the refresh that follows lands.
  const settlingRef = useRef(false);
  const [settling, setSettlingState] = useState(false);
  const setSettling = useCallback((value: boolean) => { settlingRef.current = value; setSettlingState(value); }, []);
  const loggingOut = useRef(false);
  const mounted = useRef(true);
  const hiddenAt = useRef<number | null>(null);
  const lastActivity = useRef(Date.now());
  const openedAt = useRef(performance.now());
  const queryKey = ["task-groups", session?.user.id, timezone];
  const pathname = usePathname();
  const [releasedPath, setReleasedPath] = useState<string | null>(null);
  const holdTasks = HOLD_PATHS.has(pathname) && releasedPath !== pathname;
  useEffect(() => {
    if (!holdTasks) return;
    const timer = setTimeout(() => setReleasedPath(pathname), HOLD_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [holdTasks, pathname]);
  const releaseTasks = useCallback((path: string) => setReleasedPath(path), []);

  const lock = useCallback(() => { writable.current = false; setLocked(true); }, []);
  const storageWarning = useCallback(() => setCacheWarning("Saved task storage is unavailable. Online task loading still works."), []);

  const acceptSession = useCallback(async (next: Session | null) => {
    if (!mounted.current) return;
    const nextId = next?.user.id ?? null;
    const previousId = identity.current;
    const epoch = ++generation.current;
    identity.current = nextId;
    restoredTimezone.current = null;
    lock(); setSession(null); setSnapshot(null); setFetchedAt(null);
    await qc.cancelQueries();
    if (!mounted.current || epoch !== generation.current) return;
    qc.clear();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const started = performance.now();
    try {
      if (nextId) {
        const restored = await restoreTaskSnapshot(nextId, zone);
        if (!mounted.current || epoch !== generation.current) return;
        restoredTimezone.current = zone;
        setCacheEnabledState(restored.enabled);
        setSnapshot(restored.snapshot);
        setCacheWarning(restored.result === "quarantined" ? "Saved views were paused after a storage error. Enable them again to save a fresh copy." : "");
        measureTaskTiming(`task-snapshot-${restored.result}`, started);
      } else {
        await claimSnapshotOwner(null);
      }
    } catch {
      if (!mounted.current || epoch !== generation.current) return;
      // A failed privacy purge still blocks saved views. An ordinary read failure is retryable.
      if (!nextId || (previousId && previousId !== nextId)) quarantineSnapshots();
      storageWarning();
      measureTaskTiming("task-snapshot-storage-error", started);
    }
    if (!mounted.current || epoch !== generation.current) return;
    loggingOut.current = false;
    setTimezone(zone);
    setSession(next); setAuthPending(false);
    setAuthError(next ? "" : "Sign in to view your tasks.");
  }, [lock, qc, storageWarning]);

  const restoreSession = useCallback(async () => {
    const sequence = ++authSequence.current;
    const started = performance.now();
    setAuthPending(true); setAuthError("");
    try {
      const { data, error } = await boundedSession();
      if (sequence !== authSequence.current || !mounted.current) return;
      if (error) throw error;
      await acceptSession(data.session);
      measureTaskTiming("session-ready", started);
    } catch {
      if (sequence === authSequence.current && mounted.current) {
        setAuthPending(false); setAuthError("Couldn’t restore your session. Retry, or sign in again.");
      }
    }
  }, [acceptSession]);

  useEffect(() => {
    mounted.current = true;
    void restoreSession();
    const { data } = supabase.auth.onAuthStateChange((event, next) => {
      if (event === "INITIAL_SESSION" || next?.user.id === identity.current && event !== "SIGNED_OUT") return;
      const sequence = ++authSequence.current;
      // Invalidate request callbacks immediately, outside SDK async work.
      if (!next || next.user.id !== identity.current) { generation.current++; writable.current = false; setSession(null); setSnapshot(null); }
      setTimeout(() => { if (mounted.current && sequence === authSequence.current) void acceptSession(next); }, 0);
    });
    return () => { mounted.current = false; ++authSequence.current; ++generation.current; data.subscription.unsubscribe(); };
  }, [acceptSession, restoreSession]);

  const tasks = useQuery<TaskGroup[], Error>({
    queryKey,
    enabled: Boolean(session) && !authError && !loggingOut.current && !holdTasks,
    staleTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
    networkMode: "online",
    retry: shouldRetryTaskRead, retryDelay: taskRetryDelay,
    queryFn: async ({ signal }) => {
      const userId = session!.user.id;
      const epoch = generation.current;
      // Capture the persistent write fence before starting the request. Storage
      // access is bounded independently and failure never prevents online use.
      const [fence, ticket] = await Promise.all([
        readTaskFence().catch(() => null),
        readSnapshotTicket(userId).catch(() => null),
      ]);
      signal.throwIfAborted();
      let groups: TaskGroup[];
      try {
        groups = await api<TaskGroup[]>(`/tasks/groups?timezone_name=${encodeURIComponent(timezone)}&horizon_days=7`, { signal }, { expectedUserId: userId });
      } catch (error) {
        if (!signal.aborted && epoch === generation.current) lock();
        throw error;
      }
      signal.throwIfAborted();
      const currentFence = await readTaskFence().catch(() => null);
      signal.throwIfAborted();
      if (fence && currentFence && (currentFence.owner !== userId || currentFence.revision !== fence.revision || currentFence.pendingUntil > Date.now())) {
        lock();
        throw new ApiError("Tasks changed in another tab. Refresh to get the latest view.", "aborted");
      }
      if (epoch !== generation.current || identity.current !== userId || busy.current || loggingOut.current) throw new ApiError("Request superseded.", "aborted");
      const stamp = Date.now();
      writable.current = navigator.onLine;
      setLocked(!navigator.onLine); setFetchedAt(stamp); setSnapshot(null);
      measureTaskTiming("tasks-unlocked", openedAt.current);
      if (ticket && mounted.current && epoch === generation.current && !busy.current && identity.current === userId) {
        void saveTaskSnapshot(ticket, timezone, groups, stamp).catch(storageWarning);
      }
      return groups;
    },
  });

  useEffect(() => {
    if (!session || restoredTimezone.current === timezone) return;
    const epoch = generation.current;
    const started = performance.now();
    let active = true;
    void loadTaskSnapshot(session.user.id, timezone).then((saved) => {
      if (active && epoch === generation.current && !writable.current) {
        setSnapshot(saved);
        measureTaskTiming(saved ? "task-snapshot-hit" : "task-snapshot-missing", started);
      }
    }).catch(storageWarning);
    return () => { active = false; };
  }, [session?.user.id, timezone, storageWarning]);

  useEffect(() => {
    if (!tasks.error) return;
    lock();
    if (tasks.error instanceof ApiError && tasks.error.status === 401) {
      generation.current++;
      setSnapshot(null); setAuthError("Your session could not be verified. Sign in again to continue.");
      void claimSnapshotOwner(null).catch(quarantineSnapshots);
      void qc.cancelQueries().then(() => qc.clear());
    }
  }, [tasks.error, lock, qc]);

  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => setSettling(false), SETTLE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [settling, setSettling]);
  useEffect(() => { if (settlingRef.current && ownPending.current === 0) setSettling(false); }, [fetchedAt, tasks.error, setSettling]);

  const revalidate = useCallback((mustLock = false) => {
    if (mustLock) { lock(); generation.current++; }
    if (identity.current && !loggingOut.current) {
      void qc.cancelQueries({ queryKey: ["task-groups"] }).then(() => qc.invalidateQueries({ queryKey: ["task-groups"] }));
    }
  }, [lock, qc]);

  useEffect(() => {
    setOnline(navigator.onLine);
    onlineManager.setOnline(navigator.onLine);
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleResume = (mustLock = false) => {
      if (mustLock) lock();
      clearTimeout(resumeTimer);
      const userId = identity.current;
      const state = qc.getQueryState(["task-groups", userId, timezone]);
      if (state && state.fetchStatus !== "idle") return;
      resumeTimer = setTimeout(() => {
        if (!mounted.current || !userId || identity.current !== userId || loggingOut.current || busy.current || !navigator.onLine) return;
        void resumeTaskRead(qc, ["task-groups", userId, timezone]);
      }, 200);
    };
    const resume = () => {
      if (document.hidden) return;
      const now = Date.now();
      const idle = now - (hiddenAt.current ?? lastActivity.current) >= IDLE_LIMIT;
      hiddenAt.current = null; lastActivity.current = now;
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      if (zone !== timezone) {
        lock(); generation.current++; restoredTimezone.current = null;
        setSnapshot(null); setFetchedAt(null); setTimezone(zone);
        return;
      }
      scheduleResume(idle);
    };
    const visibility = () => { if (document.hidden) hiddenAt.current = Date.now(); else resume(); };
    const activity = () => {
      if (Date.now() - lastActivity.current >= IDLE_LIMIT) scheduleResume(true);
      lastActivity.current = Date.now();
    };
    const offline = () => { setOnline(false); lock(); onlineManager.setOnline(false); };
    const reconnect = () => { setOnline(true); lock(); onlineManager.setOnline(true); scheduleResume(); };
    const notice = (value: Notice) => {
      if (value === "logout") { generation.current++; lock(); setSession(null); setSnapshot(null); setAuthError("Signed out in another tab. Sign in again to continue."); void qc.cancelQueries().then(() => qc.clear()); }
      else if (value === "preference") {
        setSnapshot(null);
        if (identity.current) void claimSnapshotOwner(identity.current).then(setCacheEnabledState).catch(storageWarning);
      } else if (value === "mutation-start") { setSnapshot(null); lock(); generation.current++; void qc.cancelQueries({ queryKey: ["task-groups"] }); void qc.cancelQueries({ queryKey: ["task-later"] }); }
      else revalidate(true);
    };
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(channelName) : null;
    if (channel) channel.onmessage = (event) => notice(event.data);
    const storage = (event: StorageEvent) => {
      if (event.key === "sway-task-view-event" && event.newValue && !channel) {
        try { notice(JSON.parse(event.newValue).notice); } catch { /* Ignore malformed events. */ }
      }
    };
    window.addEventListener("focus", resume); window.addEventListener("online", reconnect); window.addEventListener("offline", offline);
    // Capture before a task control can dispatch a mutation on an idle page.
    window.addEventListener("pointerdown", activity, { passive: true, capture: true }); window.addEventListener("keydown", activity, true);
    window.addEventListener("storage", storage); document.addEventListener("visibilitychange", visibility);
    return () => {
      clearTimeout(resumeTimer);
      channel?.close(); window.removeEventListener("focus", resume); window.removeEventListener("online", reconnect); window.removeEventListener("offline", offline);
      window.removeEventListener("pointerdown", activity, true); window.removeEventListener("keydown", activity, true);
      window.removeEventListener("storage", storage); document.removeEventListener("visibilitychange", visibility);
    };
  }, [lock, qc, revalidate, storageWarning, timezone]);

  const mutate = async <T,>(path: string, init: RequestInit): Promise<T> => {
    const userId = identity.current;
    // Our own unfinished change (or its refresh) is what holds the lock, so more changes may queue.
    const queued = ownPending.current > 0 || settlingRef.current;
    if (!queued && Date.now() - lastActivity.current >= IDLE_LIMIT) revalidate(true);
    if (!userId || !navigator.onLine || loggingOut.current || (!queued && (!writable.current || busy.current))) throw new Error("Task changes are available after refreshing from Sway. Retry the connection first.");
    ownPending.current++; setPendingCount(ownPending.current);
    const work = async () => {
      if (identity.current !== userId || !navigator.onLine || loggingOut.current || (!queued && (!writable.current || busy.current))) throw new Error("Task data needs a fresh connection before saving.");
      mutationStarted.current = true; setSettling(false);
      busy.current = true; lock(); generation.current++; setSnapshot(null);
      notify("mutation-start");
      await qc.cancelQueries({ queryKey: ["task-groups"] });
      await qc.cancelQueries({ queryKey: ["task-later"] });
      let ticket: SnapshotTicket | null = null;
      try { ticket = await beginSnapshotMutation(userId); } catch { quarantineSnapshots(); storageWarning(); }
      try {
        return await api<T>(path, init, { expectedUserId: userId });
      } finally {
        if (ticket) await finishSnapshotMutation(ticket).catch(() => { quarantineSnapshots(); storageWarning(); });
        busy.current = false;
      }
    };
    const run = async () => {
      try { return await work(); } finally {
        ownPending.current--; setPendingCount(ownPending.current);
        // One refresh after the last queued change, not one per change.
        if (ownPending.current === 0 && mutationStarted.current && identity.current === userId && !loggingOut.current) {
          mutationStarted.current = false;
          setSettling(true);
          notify("mutation-end");
          revalidate(true);
          for (const key of ["calendar", "completed", "availability-calendar", "task-later"]) void qc.invalidateQueries({ queryKey: [key] });
        }
      }
    };
    if (navigator.locks) return navigator.locks.request("sway-task-mutation", run);
    const next = tail.current.catch(() => undefined).then(run);
    tail.current = next;
    return next;
  };

  const rejectedSession = tasks.error instanceof ApiError && tasks.error.status === 401;
  if (authPending) return <SessionLoader />;
  if (!session || authError || rejectedSession) return <div className="mx-auto max-w-lg p-6" role="status">
      <div className="rounded-xl border border-[#f2c6a8] bg-[#fff2e8] p-3 text-sm text-[#9a3412]">
        <p className="font-semibold">{authError || "Sign in to continue."}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn btn-secondary" type="button" onClick={() => void restoreSession()}>Retry</button>
          <Link className="btn btn-primary" href="/auth">Sign in</Link>
        </div>
      </div>
  </div>;

  const tasksForbidden = tasks.error instanceof ApiError && tasks.error.status === 403;
  return <Context.Provider value={{ session, groups: tasksForbidden ? undefined : tasks.data ?? snapshot?.groups, saved: !tasksForbidden && tasks.data === undefined && Boolean(snapshot),
    fetchedAt: tasks.data === undefined ? snapshot?.fetchedAt ?? null : fetchedAt,
    canWrite: !locked && online && !tasks.error && !busy.current,
    canQueue: online && !tasks.error && ((!locked && !busy.current) || pendingCount > 0 || settling),
    syncing: pendingCount > 0 || settling, fetching: tasks.isFetching, firstLoadSettled: tasks.isFetched, releaseTasks,
    waitingForNetwork: !online || tasks.fetchStatus === "paused",
    error: tasks.error, failureCount: tasks.failureCount, retry: () => revalidate(true), mutate,
    cacheEnabled, cacheWarning,
    setCacheEnabled: async (enabled) => {
      setSnapshot(null);
      if (!enabled) quarantineSnapshots();
      await setSnapshotPreference(enabled);
      setCacheEnabledState(enabled); setCacheWarning(""); notify("preference");
      if (enabled) revalidate(false);
    },
    beforeSignOut: async () => {
      loggingOut.current = true; generation.current++; lock(); setSnapshot(null);
      notify("logout");
      await qc.cancelQueries(); qc.clear();
      try { await claimSnapshotOwner(null); } catch { quarantineSnapshots(); }
    },
    signOutFailed: () => setAuthError("Sign-out did not finish. Retry restoring your session, then try again."),
  }}>{children}</Context.Provider>;
}

export function useTaskData() {
  const context = useContext(Context);
  if (!context) throw new Error("useTaskData requires TaskDataProvider");
  return context;
}
