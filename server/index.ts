import { join } from "node:path";
import { createAgentReply } from "./agent.ts";
import { createApp } from "./app.ts";
import { createTaskActions } from "./task-actions.ts";
import { createJsonTaskStore } from "./task-store.ts";

const tasks = createJsonTaskStore(join("data", "tasks.json"));
const actions = createTaskActions(tasks);
const now = () => new Date();
const app = createApp({
  reply: createAgentReply(tasks, undefined, actions, now),
  tasks,
  actions,
  now,
});
const port = Number(process.env.PORT || 3000);
app.listen(port, "127.0.0.1", () => console.log(`小明智能体已启动：http://127.0.0.1:${port}`));
