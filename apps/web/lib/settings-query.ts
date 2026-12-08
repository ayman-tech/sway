import { api } from "@/lib/api";
import { shouldRetryTaskRead, taskRetryDelay } from "@/lib/task-recovery";
import type { UserSettings } from "@/lib/types";

export function settingsQueryOptions(userId: string) {
  return {
    queryKey: ["settings"],
    queryFn: ({ signal }: { signal: AbortSignal }) => api<UserSettings>("/settings", { signal }, { expectedUserId: userId }),
    staleTime: 30_000,
    retry: shouldRetryTaskRead,
    retryDelay: taskRetryDelay,
  };
}
