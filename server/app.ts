import { resolve } from "node:path";
import express, { type ErrorRequestHandler, type Request } from "express";
import { z } from "zod";
import { chatRequestSchema, type ChatMessage, type ChatReply } from "../shared/chat.ts";
import { createTaskActions } from "./task-actions.ts";
import { DuplicateTaskTitleError, type TaskStore } from "./task-store.ts";
import { taskRouter } from "./tasks.ts";

interface AppDependencies {
  reply(messages: ChatMessage[], scope?: string, selectionId?: string): Promise<string | ChatReply>;
  tasks: TaskStore;
  actions?: ReturnType<typeof createTaskActions>;
  now?: () => Date;
}

const confirmationInput = z.strictObject({ taskId: z.string().min(1) });
const undoInput = z.strictObject({ id: z.uuid() });
export const taskScope = (req: Request) => req.get("X-Task-Scope");

export function createApp({
  reply,
  tasks,
  now = () => new Date(),
  actions = createTaskActions(tasks, () => now().getTime()),
}: AppDependencies) {
  const app = express();
  app.use((_req, res, next) => {
    res.set(
      "Content-Security-Policy",
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const scope = taskScope(req);
    if (scope !== undefined && !z.uuid().safeParse(scope).success)
      return res.status(400).json({ error: "操作范围编号无效，请刷新页面。" });
    next();
  });

  app.post("/api/chat", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const input = chatRequestSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供对话记录，并以用户消息结尾。" });
    }
    const answer = await reply(input.data.messages, taskScope(req), input.data.selectionId);
    res.json(typeof answer === "string" ? { reply: answer } : answer);
  });

  app.post("/api/confirmations/:id", (req, res) => {
    const input = confirmationInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请提供候选的任务编号。" });
    res.json(actions.confirm(req.params.id, input.data.taskId, taskScope(req)));
  });

  app.delete("/api/confirmations/:id", (req, res) => {
    actions.cancel(req.params.id, taskScope(req));
    res.sendStatus(204);
  });

  app.post("/api/undo", (req, res) => {
    const input = undoInput.safeParse(req.body);
    if (!input.success || !taskScope(req))
      return res.status(400).json({ error: "请提供本次对话的变更编号。" });
    res.json(actions.undo(taskScope(req), input.data.id));
  });

  app.delete("/api/task-scope", (req, res) => {
    const scope = taskScope(req);
    if (scope) actions.endScope(scope);
    res.sendStatus(204);
  });

  app.use("/api/tasks", taskRouter(tasks, actions, now));
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在。" }));
  app.use(handleApiError);

  app.use(express.static(resolve("public")));
  app.get("/assets/chat.js", (_req, res) => res.sendFile(resolve("dist/chat.js")));
  return app;
}

const handleApiError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof DuplicateTaskTitleError) {
    return res.status(409).json({ error: error.message });
  }
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求需要使用有效的 JSON。" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "对话太长，请刷新后开始新的对话。" });
  }
  console.error(error);
  res.status(500).json({ error: "服务暂时无法处理请求，请稍后重试。" });
};
