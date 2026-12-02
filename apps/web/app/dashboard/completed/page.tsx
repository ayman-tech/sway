"use client";

import { DashboardWarning } from "@/components/dashboard-warning";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { api } from "@/lib/api";
import type { Task, TaskGroup } from "@/lib/types";
import { useTaskData } from "@/components/task-data-provider";

export default function CompletedPage() {
  const taskData = useTaskData();
  const qc = useQueryClient();
  const read = useQuery({
    queryKey: ["completed"],
    queryFn: () => api<TaskGroup[]>("/tasks/completed"),
  });
  const { data, isLoading } = read;
  const [stillCompleted, setStillCompleted] = useState(false);
  const uncomplete = useMutation({
    mutationFn: (task: Task) => taskData.mutate<Task>(`/tasks/${task.id}/uncomplete`, { method: "POST" }),
    onMutate: () => setStillCompleted(false),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["completed"] });
      qc.invalidateQueries({ queryKey: ["task-groups"] });
    },
  });

  return (
    <section className="space-y-5 lg:space-y-6">
      <div className="hidden lg:block">
        <h1 className="text-3xl font-black">Completed</h1>
        <p className="mt-1 text-[#667085]">Recently completed tasks are kept for 30 days.</p>
      </div>
      {isLoading ? <p className="text-[#667085]">Loading completed tasks...</p> : null}
      {read.isError && !read.isFetching ? <DashboardWarning message="Couldn’t load completed tasks." onRetry={() => void read.refetch()} /> : null}
      {uncomplete.error ? <DashboardWarning
        message={stillCompleted ? "The task is still completed. You can try restoring it again." : "Couldn’t confirm the task was restored."}
        action={stillCompleted ? "Restore task" : "Retry"}
        disabled={read.isFetching || (stillCompleted && !taskData.canWrite)}
        onRetry={() => {
          const task = uncomplete.variables;
          if (!task) return;
          if (stillCompleted) { uncomplete.mutate(task); return; }
          void read.refetch().then(result => {
            if (!result.isSuccess) return;
            if (result.data.some(group => group.tasks.some(item => item.id === task.id))) setStillCompleted(true);
            else uncomplete.reset();
          });
        }}
      /> : null}
      {(data ?? []).map((group) => (
        <section key={group.label}>
          <h2 className="mb-2.5 text-lg font-bold lg:mb-3 lg:text-xl lg:font-black">{group.label}</h2>
          <div className="space-y-2.5 lg:space-y-3">
            {group.tasks.map((task) => (
              <article className="rounded-xl border border-[#e6ded2] bg-white p-3 lg:p-4" key={task.id}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="font-black line-through decoration-[#98a2b3]">{task.title}</h3>
                    <p className="mt-1 text-sm text-[#667085]">
                      {task.completed_at ? new Date(task.completed_at).toLocaleString() : "Completed"}
                    </p>
                  </div>
                  <button disabled={!taskData.canWrite || uncomplete.isPending} aria-label={`Restore ${task.title}`} className="btn btn-secondary shrink-0" onClick={() => uncomplete.mutate(task)}>
                    <RotateCcw size={18} /> Restore
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
    </section>
  );
}
