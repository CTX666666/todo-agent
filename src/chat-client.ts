import { z } from "zod";
import { changeReceiptSchema, chatReplySchema, type ChatMessage } from "../shared/chat.ts";
import {
  dateSchema,
  taskListSchema,
  taskSchema,
  type NewTask,
  type SubtaskEdit,
  type TaskChanges,
} from "../shared/task.ts";

async function readReply(response: Response) {
  const body: unknown = await response.json();
  const decoded = chatReplySchema.safeParse(body);
  if (response.ok && decoded.success) return decoded.data;
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string"
  ) {
    throw new Error(body.error);
  }
  throw new Error("服务暂时不可用。");
}

async function postReply(path: string, scope: string, body: object) {
  return readReply(
    await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Task-Scope": scope },
      body: JSON.stringify(body),
    }),
  );
}

export function requestReply(messages: ChatMessage[], scope: string, selectionId?: string) {
  return postReply("/api/chat", scope, { messages, selectionId });
}

export function confirmTask(id: string, taskId: string, scope: string) {
  return postReply("/api/confirmations/" + encodeURIComponent(id), scope, { taskId });
}

export function prepareDeletion(taskId: string, scope: string, childId?: string) {
  return postReply("/api/tasks/" + encodeURIComponent(taskId) + "/delete-confirmation", scope, {
    childId,
  });
}

export function undoChange(id: string, scope: string) {
  return postReply("/api/undo", scope, { id });
}

export function endTaskScope(scope: string) {
  return fetch("/api/task-scope", { method: "DELETE", headers: { "X-Task-Scope": scope } });
}

export async function cancelConfirmation(id: string, scope: string) {
  const response = await fetch("/api/confirmations/" + encodeURIComponent(id), {
    method: "DELETE",
    headers: { "X-Task-Scope": scope },
  });
  if (!response.ok) throw new Error("无法取消确认，请重试。");
}

export async function requestTasks(signal: AbortSignal) {
  const response = await fetch("/api/tasks", { signal, cache: "no-store" });
  if (!response.ok) throw new Error("任务清单刷新失败。");
  const list = taskListSchema.parse(await response.json());
  const today = dateSchema.parse(response.headers.get("X-Local-Date"));
  return { list, today };
}

const mutationSchema = z.object({ task: taskSchema, change: changeReceiptSchema.optional() });

async function taskMutation(path: string, method: "POST" | "PATCH", scope: string, data?: object) {
  const response = await fetch(path, {
    method,
    headers: { "X-Task-Scope": scope, ...(data && { "Content-Type": "application/json" }) },
    ...(data && { body: JSON.stringify(data) }),
  });
  const body: unknown = await response.json();
  if (response.ok) return mutationSchema.parse(body);
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string"
  ) {
    throw new Error(body.error);
  }
  throw new Error("未能保存任务，请重试。");
}

export function createTask(fields: NewTask, scope: string) {
  return taskMutation("/api/tasks", "POST", scope, fields);
}

export function updateTask(id: string, changes: TaskChanges, scope: string) {
  return taskMutation("/api/tasks/" + encodeURIComponent(id), "PATCH", scope, changes);
}

export function updateSubtask(parentId: string, change: SubtaskEdit, scope: string) {
  const collection = "/api/tasks/" + encodeURIComponent(parentId) + "/subtasks";
  if (change.action === "add")
    return taskMutation(collection, "POST", scope, { title: change.title });
  const path = collection + "/" + encodeURIComponent(change.id);
  return taskMutation(path, "PATCH", scope, change.changes);
}
