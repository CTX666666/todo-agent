import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chatReplySchema, changeReceiptSchema } from "../shared/chat.ts";
import { localDate, taskSchema } from "../shared/task.ts";
import { createAgentReply } from "./agent.ts";
import { createApp } from "./app.ts";
import { createTaskActions } from "./task-actions.ts";
import { createJsonTaskStore } from "./task-store.ts";

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-workflow-"));
  const filename = join(directory, "tasks.json");
  const tasks = createJsonTaskStore(filename);
  let time = new Date(2026, 10, 27, 23, 59);
  const clock = () => time;
  const advance = (minutes: number) => (time = new Date(time.getTime() + minutes * 60_000));
  const actions = createTaskActions(tasks, () => clock().getTime());
  let next = { name: "", args: {} as Record<string, unknown> };
  let modelCalls = 0;
  const reply = createAgentReply(
    tasks,
    async () => {
      modelCalls += 1;
      return {
        index: 0,
        finish_reason: "tool_calls",
        logprobs: null,
        message: {
          role: "assistant",
          content: null,
          refusal: null,
          tool_calls: [
            {
              id: "call",
              type: "function",
              function: { name: next.name, arguments: JSON.stringify(next.args) },
            },
          ],
        },
      };
    },
    actions,
    clock,
  );
  const server = createApp({ tasks, actions, reply, now: clock }).listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const scope = randomUUID();
  const other = randomUUID();
  async function request(method: string, path: string, body?: object, key: string = scope) {
    return fetch(base + path, {
      method,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(key && { "X-Task-Scope": key }),
      },
      body: JSON.stringify(body),
    });
  }
  async function chat(
    content: string,
    name = "",
    args: Record<string, unknown> = {},
    selectionId?: string,
  ) {
    next = { name, args };
    const response = await request("POST", "/api/chat", {
      messages: [{ role: "user", content }],
      selectionId,
    });
    assert.equal(response.status, 200);
    return chatReplySchema.parse(await response.json());
  }
  async function undo(id: string, key = scope) {
    return chatReplySchema.parse(await (await request("POST", "/api/undo", { id }, key)).json());
  }
  async function choose(id: string, taskId: string, key = scope) {
    return chatReplySchema.parse(
      await (await request("POST", "/api/confirmations/" + id, { taskId }, key)).json(),
    );
  }
  return {
    tasks,
    filename,
    advance,
    clock,
    other,
    request,
    chat,
    undo,
    choose,
    modelCalls: () => modelCalls,
  };
}

test("清单的删除按钮先生成确认，核对范围后仅删除所选任务并可撤销", async (t) => {
  const { tasks, filename, request, choose, undo, other, advance, modelCalls } = await setup(t);
  const parent = tasks.create("准备材料");
  const done = tasks.create("已归档");
  tasks.update(done.id, { done: true });
  const child = tasks.changeSubtask(parent.id, { action: "add", title: "打印" })!.item;
  const before = await readFile(filename);
  const route = "/api/tasks/" + parent.id + "/delete-confirmation";
  const prepare = async (path: string, fields: object = {}) => {
    const response = await request("POST", path, fields);
    assert.equal(response.status, 200);
    const { confirmation, change } = chatReplySchema.parse(await response.json());
    assert.equal(change, undefined);
    assert.equal(confirmation?.kind, "delete");
    return confirmation;
  };
  assert.equal((await request("POST", route, {}, "")).status, 400);
  assert.equal((await request("POST", route, { childId: "missing" })).status, 404);
  const cancelled = await prepare(route);
  assert.equal(cancelled.childCount, 1);
  await request("DELETE", "/api/confirmations/" + cancelled.id);
  assert.match((await choose(cancelled.id, parent.id)).reply, /失效/u);
  const expired = await prepare("/api/tasks/" + done.id + "/delete-confirmation");
  advance(5);
  assert.match((await choose(expired.id, done.id)).reply, /失效/u);
  const selected = await prepare(route, { childId: child.id });
  assert.equal(selected.parentTitle, parent.title);
  assert.match((await choose(selected.id, parent.id, other)).reply, /失效/u);
  assert.match((await choose(selected.id, done.id)).reply, /不匹配/u);
  assert.deepEqual(await readFile(filename), before);

  const removed = await choose(selected.id, parent.id);
  assert.equal(tasks.list().length, 2);
  assert.deepEqual(tasks.list()[0]?.subtasks, []);
  assert.match((await choose(selected.id, parent.id)).reply, /失效/u);
  assert.match((await undo(removed.change!.id)).reply, /已撤销/u);
  assert.deepEqual(await readFile(filename), before);
  const stale = await prepare(route);
  await request(
    "PATCH",
    "/api/tasks/" + parent.id + "/subtasks/" + child.id,
    { done: true },
    other,
  );
  assert.match((await choose(stale.id, parent.id)).reply, /范围已变化/u);
  const current = await prepare(route);
  assert.equal(current.pendingCount, 0);
  assert.equal(current.childCount, 1);
  assert.ok((await choose(current.id, parent.id)).change);
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    [done.id],
  );
  assert.equal(modelCalls(), 0);
});

test("右侧创建与编辑复用持久化、可选字段和作用域内单步撤销", async (t) => {
  const { request, tasks, chat, other, modelCalls, undo } = await setup(t);
  const response = await request("POST", "/api/tasks", { title: "寄材料" });
  assert.equal(response.status, 201);
  const created = await response.json();
  const task = taskSchema.parse(created.task);
  assert.deepEqual(task, { id: task.id, title: "寄材料", done: false });
  assert.equal(modelCalls(), 0);
  assert.equal((await request("POST", "/api/tasks", { title: "寄 材料" })).status, 409);
  const route = "/api/tasks/" + task.id;
  const changed = await (
    await request("PATCH", route, { title: "寄申请材料", priority: "high" })
  ).json();
  const receipt = changeReceiptSchema.parse(changed.change);
  assert.match(receipt.summary, /寄材料.*寄申请材料.*未设置 → 紧急/u);
  assert.match((await undo(receipt.id, other)).reply, /没有可撤销/u);
  assert.match((await undo(created.change.id)).reply, /没有可撤销/u);
  assert.match((await chat("撤销刚才那步")).reply, /已撤销/u);
  assert.deepEqual(tasks.list(), [task]);
  assert.equal(modelCalls(), 0);
  assert.match((await undo(receipt.id)).reply, /没有可撤销/u);
});

test("撤销拒绝任务 ABA、重名恢复和整批部分恢复；允许无关任务继续修改", async (t) => {
  const { request, tasks, chat, undo, other, filename } = await setup(t);
  const batch = await chat("帮我记一下买牛奶和取快递", "create_tasks", {
    titles: ["买牛奶", "取快递"],
  });
  const id = batch.change!.id;
  const [milk, parcel] = tasks.list();
  await request("PATCH", "/api/tasks/" + milk!.id, { done: true }, other);
  await request("PATCH", "/api/tasks/" + milk!.id, { done: false }, other);
  const before = await readFile(filename);
  assert.match((await undo(id)).reply, /后来有过变更/u);
  assert.deepEqual(await readFile(filename), before);
  const removal = await chat("把取快递删掉", "delete_task", { reference: "取快递" });
  const recreated = await request("POST", "/api/tasks", { title: parcel!.title }, other);
  assert.equal(recreated.status, 201);
  assert.match((await undo(removal.change!.id)).reply, /同名/u);
  const next = await chat("帮我记一下洗衣服和还书", "create_tasks", { titles: ["洗衣服", "还书"] });
  await request("PATCH", "/api/tasks/" + milk!.id, { done: true }, other);
  assert.match((await undo(next.change!.id)).reply, /已撤销/u);
  assert.deepEqual(
    tasks.list().map(({ title, done }) => [title, done]),
    [
      ["买牛奶", true],
      ["取快递", false],
    ],
  );
});

test("网页唯一模糊删除先确认，可用短编号选择且不在正文显示 UUID", async (t) => {
  const { tasks, chat, request, other, modelCalls } = await setup(t);
  const task = tasks.create("整理面试材料");
  const original = tasks.list();
  const proposed = await chat("面试材料删掉吧", "delete_task", { reference: "面试材料" });
  assert.equal(proposed.confirmation?.kind, "choose_delete");
  assert.deepEqual(
    proposed.confirmation.candidates.map((item) => item.id),
    [task.id],
  );
  assert.ok(!proposed.reply.includes(task.id));
  assert.deepEqual(tasks.list(), original);
  const unauthorized = await request(
    "POST",
    "/api/chat",
    {
      messages: [{ role: "user", content: "#1" }],
      selectionId: proposed.confirmation.id,
    },
    other,
  );
  assert.match(chatReplySchema.parse(await unauthorized.json()).reply, /失效/u);
  assert.deepEqual(tasks.list(), original);
  const invalid = await chat("#2", "", {}, proposed.confirmation.id);
  assert.match(invalid.reply, /不在本次候选/u);
  assert.deepEqual(tasks.list(), original);
  const removed = await chat("#1", "", {}, proposed.confirmation.id);
  assert.match(removed.reply, /已删除/u);
  assert.deepEqual(tasks.list(), []);
  assert.equal(modelCalls(), 1);
});

test("聊天接受明确的口语优先级，但否定、备选和缺少年份的日期需要核对", async (t) => {
  const { tasks, chat } = await setup(t);
  await chat("帮我记一下交报告，很急", "create_task", { title: "交报告", priority: "high" });
  await chat("帮我记一下归档，这事挺重要的", "create_task", { title: "归档", priority: "medium" });
  assert.deepEqual(
    tasks.list().map(({ title, priority }) => [title, priority]),
    [
      ["交报告", "high"],
      ["归档", "medium"],
    ],
  );
  for (const [text, title, priority] of [
    ["记下取快递，不太急", "取快递", "high"],
    ["记下洗衣服，很急，或者其实不急", "洗衣服", "high"],
    ["记一下5月1号交材料", "交材料", undefined],
    ["记一下周三买牛奶", "买牛奶", undefined],
  ] as const) {
    const answer = await chat(text, "create_task", { title, priority });
    assert.match(answer.reply, /核对/u);
  }
  assert.equal(tasks.list().length, 2);
});

test("歧义修改保留原参数，通过点选或文字精确选择，过期不重新调用模型", async (t) => {
  const { tasks, advance, choose, chat, other, modelCalls, request } = await setup(t);
  const a = tasks.create("买全脂牛奶");
  const b = tasks.create("买低脂牛奶");
  const answer = await chat("把牛奶那条改到明天", "update_task", {
    reference: "牛奶",
    dueDate: "明天",
  });
  const selection = answer.confirmation!;
  assert.equal(selection.kind, "choose_update");
  assert.deepEqual(tasks.list(), [a, b]);
  assert.match(answer.reply, /2026-11-28/u);
  assert.match((await choose(selection.id, a.id, other)).reply, /失效/u);
  advance(2);
  const wrong = await chat("#" + randomUUID(), "", {}, selection.id);
  assert.match(wrong.reply, /不在本次候选/u);
  assert.equal(wrong.confirmation?.id, selection.id);
  const chosen = await chat("买低脂牛奶", "", {}, selection.id);
  assert.ok(chosen.change);
  assert.deepEqual(tasks.list(), [a, { ...b, dueDate: "2026-11-28" }]);
  assert.equal(modelCalls(), 1);
  assert.match((await choose(selection.id, b.id)).reply, /失效/u);

  const rename = await chat("把牛奶那条改成买羊奶", "update_task", {
    reference: "牛奶",
    title: "买羊奶",
  });
  const renamed = await choose(rename.confirmation!.id, a.id);
  assert.match(renamed.reply, /买全脂牛奶.*买羊奶/u);
  const next = await chat("把买这条改到后天", "update_task", { reference: "买", dueDate: "后天" });
  assert.ok(next.confirmation);
  advance(5);
  assert.match((await chat("#" + a.id, "", {}, next.confirmation.id)).reply, /失效/u);
  assert.equal(modelCalls(), 3);
  assert.match(
    await request("POST", "/api/undo", { id: renamed.change!.id }).then(
      async (result) => (await result.json()).reply,
    ),
    /没有可撤销/u,
  );
});

test("删除候选与级联确认分两步，受影响子项变更会使旧确认失效，撤销恢复原树", async (t) => {
  const { tasks, choose, chat, undo, request } = await setup(t);
  const a = tasks.create("买全脂牛奶");
  const b = tasks.create("买低脂牛奶");
  tasks.changeSubtask(a.id, { action: "add", title: "看保质期" });
  const propose = () => chat("删除牛奶", "delete_task", { reference: "牛奶" });
  const first = await propose();
  assert.equal(first.confirmation?.kind, "choose_delete");
  const stage = await choose(first.confirmation!.id, a.id);
  assert.equal(stage.confirmation?.kind, "delete");
  assert.equal(tasks.list().length, 2);
  assert.equal(stage.change, undefined);
  const child = tasks.list()[0]!.subtasks![0]!;
  const path = "/api/tasks/" + a.id + "/subtasks/" + child.id;
  await request("PATCH", path, { title: "检查保质期" });
  assert.match((await choose(stage.confirmation!.id, a.id)).reply, /范围已变化/u);
  const before = tasks.list();
  const second = await propose();
  const warning = await choose(second.confirmation!.id, a.id);
  const deleted = await choose(warning.confirmation!.id, a.id);
  assert.match(deleted.change!.summary, /及 1 条子任务/u);
  assert.deepEqual(tasks.list(), [b]);
  assert.match((await undo(deleted.change!.id)).reply, /已撤销/u);
  assert.deepEqual(tasks.list(), before);
  assert.match(
    (await chat("删除买低脂牛奶的截止日", "delete_task", { reference: b.title })).reply,
    /请明确/u,
  );
  assert.deepEqual(tasks.list(), before);
});

test("子任务撤销恢复父任务状态，空变更不会覆盖回执，结束对话撤销与候选凭据失效", async (t) => {
  const { tasks, request, undo, chat, choose } = await setup(t);
  const a = tasks.create("买全脂牛奶");
  const b = tasks.create("买低脂牛奶");
  tasks.update(a.id, { done: true });
  const collection = "/api/tasks/" + a.id + "/subtasks";
  const added = await (await request("POST", collection, { title: "看保质期" })).json();
  assert.equal(added.task.done, false);
  const noop = await (await request("PATCH", "/api/tasks/" + b.id, { dueDate: null })).json();
  assert.equal(noop.change, undefined);
  assert.match((await undo(added.change.id)).reply, /已撤销/u);
  assert.equal(tasks.list()[0]!.done, true);
  const updated = await (await request("PATCH", "/api/tasks/" + a.id, { done: false })).json();
  const proposal = await chat("删除牛奶", "delete_task", { reference: "牛奶" });
  assert.equal((await request("DELETE", "/api/task-scope")).status, 204);
  assert.match((await choose(proposal.confirmation!.id, a.id)).reply, /失效/u);
  assert.match((await undo(updated.change.id)).reply, /没有可撤销/u);
  assert.equal(tasks.list().length, 2);
});

test("今日行动建议最多三项，排序可复验、写入为零，普通待办和空清单分别说明", async (t) => {
  const { tasks, clock, chat, filename, modelCalls } = await setup(t);
  assert.match((await chat("今天先做什么？")).reply, /没有待办/u);
  tasks.create("普通待办");
  assert.match((await chat("今天先做什么？")).reply, /没有逾期/u);
  tasks.create({
    title: "今日大任务",
    priority: "medium",
    dueDate: localDate(clock()),
    effort: "large",
  });
  tasks.create({
    title: "今日小任务",
    priority: "medium",
    dueDate: localDate(clock()),
    effort: "small",
  });
  tasks.create({ title: "逾期紧急任务", priority: "high", dueDate: localDate(clock(), -1) });
  const done = tasks.create({
    title: "已完成紧急任务",
    priority: "high",
    dueDate: localDate(clock(), -2),
  });
  tasks.update(done.id, { done: true });
  const before = await readFile(filename);
  const answer = await chat("今天先做什么？");
  assert.match(answer.reply, /1\. 「逾期紧急任务」.*2\. 「今日小任务」.*3\. 「今日大任务」/su);
  assert.doesNotMatch(answer.reply, /普通待办|已完成紧急任务/u);
  assert.equal((await chat("先做哪几项比较好？", "recommend_tasks")).reply, answer.reply);
  assert.deepEqual(await readFile(filename), before);
  assert.equal(modelCalls(), 1);
});

test("模型误把查询、假设或多目标指令当成单条写入时保持清单", async (t) => {
  const { tasks, chat, filename } = await setup(t);
  const first = "买全脂牛奶";
  const second = "买低脂牛奶";
  tasks.create(first);
  tasks.create(second);
  const before = await readFile(filename);
  for (const [text, name, args] of [
    [first + "明天到期吗", "update_task", { reference: first, dueDate: "明天" }],
    [first + "的截止改到明天了吗", "update_task", { reference: first, dueDate: "明天" }],
    ["如果把牛奶删掉会怎样？", "delete_task", { reference: "牛奶" }],
    ["我想知道删掉" + first + "会怎样", "delete_task", { reference: first }],
    ["删掉" + first + "会连子任务一起删吗", "delete_task", { reference: first }],
    ["请问怎么把" + first + "改到明天", "update_task", { reference: first, dueDate: "明天" }],
    ["把" + first + "改到明天有什么影响？", "update_task", { reference: first, dueDate: "明天" }],
    [
      "把" + first + "和" + second + "都改到明天",
      "update_task",
      { reference: first, dueDate: "明天" },
    ],
    ["删掉" + first + "和" + second, "delete_task", { reference: first }],
  ] as const) {
    const answer = await chat(text, name, args);
    assert.equal(answer.confirmation, undefined, text);
    assert.equal(answer.change, undefined, text);
    assert.deepEqual(await readFile(filename), before, text);
  }
  const rename = await chat("能帮我把" + first + "改成买羊奶吗", "update_task", {
    reference: first,
    title: "买羊奶",
  });
  assert.match(rename.reply, /已将.*改名/u);
  const removed = await chat("能帮我删掉" + second + "吗", "delete_task", { reference: second });
  assert.match(removed.reply, /已删除/u);
});

test("误选写入工具时，否定、状态询问和无关新增均不改任务文件", async (t) => {
  const { tasks, chat, filename } = await setup(t);
  const parent = tasks.create("出差");
  tasks.changeSubtask(parent.id, { action: "add", title: "订票" });
  tasks.create("买牛奶");
  const before = await readFile(filename);
  for (const [text, name, args] of [
    ["买牛奶别删", "delete_task", { reference: "买牛奶" }],
    ["买牛奶暂时不删", "delete_task", { reference: "买牛奶" }],
    ["买牛奶完成了吗？", "complete_task", { reference: "买牛奶" }],
    ["买牛奶是不是完成了", "complete_task", { reference: "买牛奶" }],
    [
      "出差的子任务订票删了吗？",
      "manage_subtask",
      { action: "delete", parent: "出差", subtask: "订票" },
    ],
    [
      "出差的子任务订票先别完成",
      "manage_subtask",
      { action: "complete", parent: "出差", subtask: "订票" },
    ],
    ["买牛奶删了吗？我想确认一下", "delete_task", { reference: "买牛奶" }],
    ["买牛奶别帮我把它删掉", "delete_task", { reference: "买牛奶" }],
    ["帮我记一下买牛奶", "complete_task", { reference: "买牛奶" }],
    [
      "查看出差的子任务订票",
      "manage_subtask",
      {
        action: "delete",
        parent: "出差",
        subtask: "订票",
      },
    ],
    [
      "出差的子任务订票尚未完成",
      "manage_subtask",
      {
        action: "complete",
        parent: "出差",
        subtask: "订票",
      },
    ],
    ["洗衣服是什么任务？", "create_task", { title: "洗衣服" }],
    ["能告诉我洗衣服是什么任务吗", "create_task", { title: "洗衣服" }],
    ["请问洗衣服是什么任务", "create_task", { title: "洗衣服" }],
    [
      "查看出差的子任务退酒店",
      "manage_subtask",
      {
        action: "add",
        parent: "出差",
        subtask: "退酒店",
      },
    ],
    ["帮我记一下洗衣服", "create_task", { title: "买洗衣液" }],
    ["帮我记一下洗衣服，不要买洗衣液", "create_task", { title: "买洗衣液" }],
  ] as const) {
    const answer = await chat(text, name, args);
    assert.equal(answer.confirmation, undefined, text);
    assert.equal(answer.change, undefined, text);
    assert.deepEqual(await readFile(filename), before, text);
  }
  const list = await chat("请问出差有哪些子任务？", "manage_subtask", {
    action: "list",
    parent: "出差",
  });
  assert.match(list.reply, /订票/u);
  assert.deepEqual(await readFile(filename), before);
  assert.match(
    (await chat("帮我记下「不要删除原文件」", "create_task", { title: "不要删除原文件" })).reply,
    /已添加待办「不要删除原文件」/u,
  );
  assert.match(
    (await chat("等会儿记得给牛奶退了", "create_task", { title: "退牛奶" })).reply,
    /已添加待办「退牛奶」/u,
  );
  assert.match(
    (
      await chat("能帮我完成出差的子任务订票吗？", "manage_subtask", {
        action: "complete",
        parent: "出差",
        subtask: "订票",
      })
    ).reply,
    /已完成/u,
  );
});
