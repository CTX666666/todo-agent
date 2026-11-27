import { effortLabels, priorityLabels, taskDetails, type Task } from "../shared/task.ts";

const priorities = { high: 0, medium: 1, low: 2 };
const workloads = { small: 0, medium: 1, large: 2 };

export function todayPlan(tasks: Task[], today: string) {
  const pending = tasks.filter(({ done }) => !done);
  if (!pending.length) return "目前没有待办任务。";
  const ranked = pending
    .map((task) => {
      const { dueDate, priority, effort } = taskDetails(task);
      const overdue = Boolean(dueDate && dueDate < today);
      const urgent = priority === "high";
      const group = overdue && urgent ? 1 : dueDate === today ? 2 : overdue || urgent ? 3 : 4;
      return {
        task,
        group,
        priority: priority ? priorities[priority] : 3,
        date: dueDate ?? "9999-99-99",
        effort: effort ? workloads[effort] : 3,
        reasons: [
          overdue
            ? "已逾期（" + dueDate + "）"
            : dueDate === today
              ? "今天到期"
              : dueDate && "截止 " + dueDate,
          priority && "优先级" + priorityLabels[priority],
          effort && "工作量" + effortLabels[effort],
        ].filter(Boolean),
      };
    })
    .filter(({ group }) => group < 4)
    .sort(
      (a, b) =>
        a.group - b.group ||
        a.priority - b.priority ||
        a.date.localeCompare(b.date) ||
        a.effort - b.effort ||
        a.task.id.localeCompare(b.task.id),
    )
    .slice(0, 3);
  if (!ranked.length) return "目前没有逾期、今日到期或紧急的待办。";
  return (
    "今天可以先处理这 " +
    ranked.length +
    " 项：\n" +
    ranked
      .map(
        ({ task, reasons }, index) =>
          index + 1 + ". 「" + task.title + "」 · " + reasons.join(" · "),
      )
      .join("\n")
  );
}
