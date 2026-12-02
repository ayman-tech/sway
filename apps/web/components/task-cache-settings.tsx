"use client";

import { DashboardWarning } from "@/components/dashboard-warning";

import { useState } from "react";
import { useTaskData } from "@/components/task-data-provider";

export function TaskCacheSettings() {
  const { cacheEnabled, cacheWarning, setCacheEnabled } = useTaskData();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <section className="panel p-4 lg:p-5">
    <h2 className="text-xl font-black">Saved views</h2>
    <label className="mt-3 flex min-h-11 items-center gap-3">
      <input type="checkbox" checked={cacheEnabled} disabled={busy} onChange={async (event) => {
        const enabled = event.target.checked;
        setBusy(true); setError("");
        try { await setCacheEnabled(enabled); }
        catch { setError("Unable to update device storage. Clear this site’s browser data if you need to remove all local content."); }
        finally { setBusy(false); }
      }} />
      <span>Keep saved Tasks and Work Log views on this device</span>
    </label>
    <p className="mt-2 text-sm text-[var(--muted)]">Tasks, work notes, and your work schedule are stored in this browser for up to seven days to make reopening faster. Saved tasks stay read-only until refreshed. You can edit saved work notes while online. Disable this on shared devices. Signing out clears saved views; your actual data is never deleted.</p>
    <p role="status" className="mt-2 text-sm text-[var(--muted)]">{busy ? "Updating…" : cacheWarning}</p>
    {error ? <DashboardWarning message={error} /> : null}
  </section>;
}
