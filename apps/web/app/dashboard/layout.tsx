"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { DashboardShell } from "@/components/dashboard-shell";
import { PushProvider } from "@/components/push-provider";
import { TaskDataProvider } from "@/components/task-data-provider";
import { DASHBOARD_START_PATH, DEFAULT_START_VIEW, readStartView, startViewHref } from "@/lib/start-view";

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [showDefaultStart, setShowDefaultStart] = useState(false);

  useEffect(() => {
    if (pathname !== DASHBOARD_START_PATH) {
      setShowDefaultStart(false);
      return;
    }
    const preference = readStartView();
    if (preference === DEFAULT_START_VIEW) {
      setShowDefaultStart(true);
    } else {
      router.replace(startViewHref(preference));
    }
  }, [pathname, router]);

  if (pathname === DASHBOARD_START_PATH && !showDefaultStart) {
    return <p className="sr-only" role="status">Opening Sway…</p>;
  }

  return <TaskDataProvider><PushProvider><DashboardShell>{children}</DashboardShell></PushProvider></TaskDataProvider>;
}
