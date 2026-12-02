"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { TriangleAlert } from "lucide-react";

export const DASHBOARD_WARNINGS_ID = "dashboard-warnings";

export function DashboardWarning({ message, onRetry, disabled, href, action = "Retry" }: {
  message: string;
  onRetry?: () => void;
  disabled?: boolean;
  href?: string;
  action?: string;
}) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => setTarget(document.getElementById(DASHBOARD_WARNINGS_ID)), []);

  if (!target) return null;
  return createPortal(
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-[#f2c6a8] bg-[#fff2e8] p-3 text-sm text-[#9a3412]">
      <TriangleAlert size={17} aria-hidden="true" className="shrink-0" />
      <p className="min-w-0 flex-1 font-semibold">{message}</p>
      {href ? <Link className="btn btn-secondary shrink-0" href={href}>{action}</Link> : onRetry ? (
        <button className="btn btn-secondary shrink-0" disabled={disabled} onClick={onRetry} type="button">{action}</button>
      ) : null}
    </div>,
    target,
  );
}
