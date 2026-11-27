import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import { createApp } from "./app.ts";
import { createJsonTaskStore } from "./task-store.ts";

async function startTestApp(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const conversations: ChatMessage[][] = [];
  const app = createApp({
    tasks: createJsonTaskStore(filename),
    async reply(messages) {
      conversations.push(messages);
      return "收到";
    },
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }

  return { request, conversations, filename };
}

test("任务 API 可以创建、列出、修改和删除任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  assert.deepEqual(await request("GET", collection), { status: 200, body: [] });

  const created = await request("POST", collection, { title: " 买牛奶 " });
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(typeof task.id, "string");
  assert.deepEqual(task, { id: task.id, title: "买牛奶", done: false });

  const item = collection + "/" + task.id;
  const completed = await request("PATCH", item, { done: true });
  assert.deepEqual(completed, { status: 200, body: { ...task, done: true } });
  const renamed = await request("PATCH", item, { title: "买面包" });
  assert.deepEqual(renamed, { status: 200, body: { ...task, title: "买面包", done: true } });
  assert.deepEqual((await request("GET", collection)).body, [renamed.body]);

  assert.deepEqual(await request("DELETE", item), { status: 204, body: null });
  assert.deepEqual((await request("GET", collection)).body, []);
});

test("任务 API 拒绝无效输入并区分不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: " " })).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", {})).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", { done: true })).status, 404);
  assert.equal((await request("DELETE", "/api/tasks/missing")).status, 404);
});

test("创建和改名不产生同名任务，手动恢复保留同一个编号", async (t) => {
  const { request } = await startTestApp(t);
  const root = "/api/tasks";
  const milk = (await request("POST", root, { title: "买牛奶", priority: "high", effort: "small" }))
    .body;
  const item = root + "/" + milk.id;
  await request("PATCH", item, { done: true });
  const other = (await request("POST", root, { title: "买面包" })).body;
  assert.equal((await request("POST", root, { title: "买　牛奶" })).status, 409);
  assert.equal(
    (await request("PATCH", root + "/" + other.id, { title: "买牛奶", done: true })).status,
    409,
  );
  assert.deepEqual((await request("GET", root)).body, [{ ...milk, done: true }, other]);
  const resumed = await request("PATCH", item, { done: false, priority: null, effort: null });
  assert.deepEqual(resumed, { status: 200, body: { id: milk.id, title: milk.title, done: false } });
});

test("旧重复任务有完整备份，等价记录合并，有独立数据的旧任务保留", async (t) => {
  const { filename } = await startTestApp(t);
  const original = [
    { id: "a", title: "取快递", done: true },
    { id: "b", title: "取快递", done: false },
    { id: "c", title: "取快递", done: false, dueDate: "2027-01-01" },
  ];
  await writeFile(filename, JSON.stringify(original));
  const expected = [original[1], { ...original[2], title: "取快递（历史 2）" }];
  assert.deepEqual(createJsonTaskStore(filename).list(), expected);
  assert.deepEqual(createJsonTaskStore(filename).list(), expected);
  const directory = dirname(filename);
  const backups = (await readdir(directory)).filter((name) => name.endsWith(".bak"));
  assert.equal(backups.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(directory, backups[0]!), "utf8")), original);
});

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const { request, filename } = await startTestApp(t);
  const first = { id: "a", title: "买牛奶", done: false, priority: 1 };
  const second = { id: "b", title: "取快递", done: false };
  await writeFile(filename, JSON.stringify([first, second]));

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(createJsonTaskStore(filename).list(), [{ ...first, done: true }, second]);
});

test("聊天 API 只将有效的完整对话传给智能体，并返回其回复", async (t) => {
  const { request, conversations } = await startTestApp(t);
  const messages = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！" },
    { role: "user", content: "今天有哪些待办？" },
  ];
  const valid = await request("POST", "/api/chat", { messages });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到" } });

  const invalid = await request("POST", "/api/chat", { messages: messages.slice(0, 2) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(conversations, [messages]);
});

test("B 版任务元数据严格校验，省略保留、清除日期且无效请求零写入", async (t) => {
  const { request } = await startTestApp(t);
  const created = await request("POST", "/api/tasks", {
    title: "整理资料",
    priority: "high",
    effort: "medium",
    dueDate: "2026-12-31",
  });
  assert.equal(created.status, 201);
  const path = "/api/tasks/" + created.body.id;
  assert.equal((await request("PATCH", path, { priority: "low", effort: "bad" })).status, 400);
  assert.equal((await request("PATCH", path, { dueDate: "2027-02-30" })).status, 400);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [created.body]);
  const updated = await request("PATCH", path, { dueDate: null, priority: "low" });
  assert.deepEqual(updated.body, { ...created.body, dueDate: null, priority: "low" });
});

test("父任务完成约束与子任务新增恢复状态从同一个 API 写入边界执行", async (t) => {
  const { request, filename } = await startTestApp(t);
  const task = (await request("POST", "/api/tasks", { title: "寄申请材料" })).body;
  const path = "/api/tasks/" + task.id;
  const children = path + "/subtasks";
  const other = (await request("POST", "/api/tasks", { title: "备份申请材料" })).body;
  const foreign = (
    await request("POST", "/api/tasks/" + other.id + "/subtasks", { title: "打印表格" })
  ).body.subtasks[0];
  const first = (await request("POST", children, { title: "打印表格" })).body.subtasks[0];
  const second = (await request("POST", children, { title: "装信封" })).body.subtasks[1];
  assert.equal((await request("PATCH", children + "/" + foreign.id, { done: true })).status, 404);
  assert.equal((await request("DELETE", children + "/" + foreign.id)).status, 404);
  assert.equal((await request("PATCH", path, { done: true })).status, 409);
  assert.deepEqual(createJsonTaskStore(filename).list()[0]?.subtasks, [first, second]);
  const afterComplete = (await request("PATCH", children + "/" + first.id, { done: true })).body;
  assert.equal(afterComplete.done, false);
  assert.deepEqual(afterComplete.subtasks, [{ ...first, done: true }, second]);
  assert.equal((await request("DELETE", children + "/" + second.id)).status, 204);
  assert.equal((await request("PATCH", path, { done: true })).body.done, true);
  const reopened = (await request("POST", children, { title: "复核地址" })).body;
  assert.equal(reopened.done, false);
  assert.deepEqual(reopened.subtasks[0], { ...first, done: true });
  assert.equal(reopened.subtasks[1].done, false);
  assert.deepEqual(createJsonTaskStore(filename).list()[0], reopened);
  assert.equal(createJsonTaskStore(filename).list()[1]?.subtasks?.[0]?.done, false);
});

test("任务 API 警告的确认绑定目标与当前子项，取消、过期和重放均零写入", async (t) => {
  const { request } = await startTestApp(t);
  const task = (await request("POST", "/api/tasks", { title: "寄申请材料" })).body;
  const other = (await request("POST", "/api/tasks", { title: "另一条任务" })).body;
  const path = "/api/tasks/" + task.id;
  const parentWithChild = (await request("POST", path + "/subtasks", { title: "装信封" })).body;
  const attempt = await request("DELETE", path);
  assert.equal(attempt.status, 409);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [parentWithChild, other]);
  assert.equal(attempt.body.confirmation.pendingCount, 1);
  const confirmationPath = "/api/confirmations/" + attempt.body.confirmation.id;
  assert.match(
    (await request("POST", confirmationPath, { taskId: other.id })).body.reply,
    /不匹配/u,
  );
  assert.equal((await request("DELETE", confirmationPath)).status, 204);
  assert.match((await request("POST", confirmationPath, { taskId: task.id })).body.reply, /失效/u);
  const stale = (await request("DELETE", path)).body.confirmation;
  const changed = (await request("POST", path + "/subtasks", { title: "检查邮编" })).body;
  assert.match(
    (await request("POST", "/api/confirmations/" + stale.id, { taskId: task.id })).body.reply,
    /变化/u,
  );
  assert.deepEqual((await request("GET", "/api/tasks")).body, [changed, other]);
  const valid = (await request("DELETE", path)).body.confirmation;
  const confirm = "/api/confirmations/" + valid.id;
  assert.match((await request("POST", confirm, { taskId: task.id })).body.reply, /已删除.*子任务/u);
  assert.match((await request("POST", confirm, { taskId: task.id })).body.reply, /已处理或失效/u);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [other]);
});

test("子任务可独立改名和恢复，重复名称与无效修改不写入父任务", async (t) => {
  const { request } = await startTestApp(t);
  const parent = (await request("POST", "/api/tasks", { title: "整理纸质资料" })).body;
  const path = "/api/tasks/" + parent.id;
  const children = path + "/subtasks";
  const first = (await request("POST", children, { title: "打印表格" })).body.subtasks[0];
  const both = (await request("POST", children, { title: "装信封" })).body;
  const child = children + "/" + first.id;
  assert.equal((await request("PATCH", child, { title: "装信封", done: true })).status, 409);
  assert.equal((await request("PATCH", child, {})).status, 400);
  assert.deepEqual((await request("GET", "/api/tasks")).body, [both]);
  const renamed = (await request("PATCH", child, { title: "打印签字表" })).body;
  assert.deepEqual(renamed.subtasks[0], { ...first, title: "打印签字表" });
  await request("PATCH", child, { done: true });
  await request("PATCH", children + "/" + both.subtasks[1].id, { done: true });
  assert.equal((await request("PATCH", path, { done: true })).body.done, true);
  const reopened = (await request("PATCH", child, { done: false })).body;
  assert.equal(reopened.done, false);
  assert.equal(reopened.subtasks[0].done, false);
  assert.equal(reopened.subtasks[1].done, true);
});

test("无未完成子任务时直接删除父任务及已完成子任务", async (t) => {
  const { request } = await startTestApp(t);
  const { id } = (await request("POST", "/api/tasks", { title: "父任务" })).body;
  const path = "/api/tasks/" + id;
  const child = (await request("POST", path + "/subtasks", { title: "完成的子任务" })).body
    .subtasks[0];
  await request("PATCH", path + "/subtasks/" + child.id, { done: true });
  assert.equal((await request("DELETE", path)).status, 204);
  assert.deepEqual((await request("GET", "/api/tasks")).body, []);
});
