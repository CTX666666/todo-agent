import { Router, type Response } from "express";
import { z } from "zod";
import type { ChangeReceipt } from "../shared/chat.ts";
import {
  createTaskSchema,
  localDate,
  titleSchema,
  updateSubtaskSchema,
  updateTaskSchema,
  type Task,
} from "../shared/task.ts";
import type { TaskActions } from "./task-actions.ts";
import type { TaskStore } from "./task-store.ts";

const taskNotFound = { error: "找不到这条任务。" };
const childNotFound = { error: "找不到该父任务下的子任务。" };

function mutationResponse(
  res: Response,
  scope: string | undefined,
  task: Task | undefined,
  change?: ChangeReceipt,
) {
  if (scope) return res.json({ task, change });
  if (task) return res.json(task);
  return res.sendStatus(204);
}

export function taskRouter(tasks: TaskStore, actions: TaskActions, now: () => Date) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.set("X-Local-Date", localDate(now())).json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success)
      return res.status(400).json({ error: "请提供有效的任务标题、日期或标签。" });
    const scope = req.get("X-Task-Scope");
    const { result, change } = actions.record(scope, () => tasks.create(input.data));
    mutationResponse(res.status(201), scope, result, change);
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请提供有效的更新字段。" });
    const scope = req.get("X-Task-Scope");
    const { result: updated, change } = actions.record(scope, () =>
      tasks.update(req.params.id, input.data),
    );
    if (updated === "pending_subtasks")
      return res.status(409).json({ error: "请先完成全部子任务。" });
    if (!updated) return res.status(404).json(taskNotFound);
    mutationResponse(res, scope, updated, change);
  });

  const deleteTarget = z.strictObject({ childId: z.string().min(1).optional() });
  router.post("/:id/delete-confirmation", (req, res) => {
    const scope = req.get("X-Task-Scope");
    const input = deleteTarget.safeParse(req.body);
    if (!scope || !input.success)
      return res.status(400).json({ error: "请提供有效的操作范围和任务编号。" });
    const task = tasks.list().find((item) => item.id === req.params.id);
    if (!task) return res.status(404).json(taskNotFound);
    const child = task.subtasks?.find((item) => item.id === input.data.childId);
    if (input.data.childId && !child) return res.status(404).json(childNotFound);
    res.json(actions.prepareDelete(task, scope, child));
  });

  router.delete("/:id", (req, res) => {
    const task = tasks.list().find((item) => item.id === req.params.id);
    if (!task) return res.status(404).json(taskNotFound);
    const scope = req.get("X-Task-Scope");
    const { result, change } = actions.record(scope, () => actions.requestDelete(task, scope));
    if (result.confirmation) return res.status(409).json({ error: result.reply, ...result });
    mutationResponse(res, scope, undefined, change);
  });

  const childTitle = z.strictObject({ title: titleSchema });
  router.post("/:id/subtasks", (req, res) => {
    const input = childTitle.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请提供有效的子任务标题。" });
    const scope = req.get("X-Task-Scope");
    const { result, change } = actions.record(scope, () =>
      tasks.changeSubtask(req.params.id, { action: "add", title: input.data.title }),
    );
    if (!result) return res.status(404).json(taskNotFound);
    mutationResponse(res.status(201), scope, result.parent, change);
  });

  router.patch("/:id/subtasks/:childId", (req, res) => {
    const input = updateSubtaskSchema.safeParse(req.body);
    if (!input.success)
      return res.status(400).json({ error: "请提供要修改的子任务名称或完成状态。" });
    const scope = req.get("X-Task-Scope");
    const { result, change } = actions.record(scope, () =>
      tasks.changeSubtask(req.params.id, {
        action: "update",
        id: req.params.childId,
        changes: input.data,
      }),
    );
    if (!result) return res.status(404).json(childNotFound);
    mutationResponse(res, scope, result.parent, change);
  });

  router.delete("/:id/subtasks/:childId", (req, res) => {
    const scope = req.get("X-Task-Scope");
    const { result, change } = actions.record(scope, () =>
      tasks.changeSubtask(req.params.id, { action: "delete", id: req.params.childId }),
    );
    if (!result) return res.status(404).json(childNotFound);
    mutationResponse(res, scope, scope ? result.parent : undefined, change);
  });

  return router;
}
