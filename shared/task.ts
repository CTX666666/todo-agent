import { z } from "zod";

export const titleSchema = z.string().trim().min(1).max(200);
export const dateSchema = z.iso.date();
export const prioritySchema = z.enum(["high", "medium", "low"]);
export const effortSchema = z.enum(["small", "medium", "large"]);
export const priorityLabels = { high: "紧急", medium: "重要", low: "可选" } as const;
export const effortLabels = { small: "小", medium: "中", large: "大" } as const;

export function normalizeTitle(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

export const metadataFields = {
  dueDate: dateSchema.nullable().optional(),
  priority: prioritySchema.optional(),
  effort: effortSchema.optional(),
};
export const createTaskSchema = z.strictObject({ title: titleSchema, ...metadataFields });
export const updateTaskSchema = createTaskSchema
  .partial()
  .extend({
    done: z.boolean().optional(),
    priority: prioritySchema.nullable().optional(),
    effort: effortSchema.nullable().optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0);

export const subtaskSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
});
export const updateSubtaskSchema = z
  .strictObject({ title: titleSchema.optional(), done: z.boolean().optional() })
  .refine((changes) => Object.keys(changes).length > 0);
export const taskSchema = subtaskSchema.extend({ subtasks: z.array(subtaskSchema).optional() });
export const taskListSchema = z.array(taskSchema);
export type Task = z.infer<typeof taskSchema>;
export type Subtask = z.infer<typeof subtaskSchema>;
export type SubtaskEdit =
  | { action: "add"; title: string }
  | { action: "update"; id: string; changes: z.infer<typeof updateSubtaskSchema> };
export type SubtaskChange = SubtaskEdit | { action: "delete"; id: string };
export type NewTask = z.infer<typeof createTaskSchema>;
export type TaskChanges = z.infer<typeof updateTaskSchema>;

export function taskDetails(task: Task) {
  return {
    dueDate: dateSchema.safeParse(task.dueDate).data,
    priority: prioritySchema.safeParse(task.priority).data,
    effort: effortSchema.safeParse(task.effort).data,
  };
}

export interface TaskFilter {
  status?: "pending" | "done";
  due?: "today" | "overdue";
  priority?: z.infer<typeof prioritySchema>;
}

export function matchesTaskFilter(task: Task, filter: TaskFilter, today: string) {
  if (filter.status && task.done !== (filter.status === "done")) return false;
  if (filter.priority && task.priority !== filter.priority) return false;
  if (!filter.due) return true;
  const { dueDate } = taskDetails(task);
  if (task.done || !dueDate) return false;
  return filter.due === "today" ? dueDate === today : dueDate < today;
}

export function localDate(now: Date, days = 0) {
  const date = new Date(now.getTime());
  date.setDate(date.getDate() + days);
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
