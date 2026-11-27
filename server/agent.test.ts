import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatCompletion } from "openai/resources/chat/completions";
import type { ChatMessage } from "../shared/chat.ts";
import { createAgentReply as createReply } from "./agent.ts";
import { MissingModelKeyError } from "./model.ts";
import { createTaskActions } from "./task-actions.ts";
import { createJsonTaskStore } from "./task-store.ts";

function createAgentReply(...args: Parameters<typeof createReply>) {
  const reply = createReply(...args);
  return async (messages: ChatMessage[]) => {
    const answer = await reply(messages);
    return typeof answer === "string" ? answer : answer.reply;
  };
}

function toolCall(name: string, args: Record<string, unknown> = {}) {
  return {
    id: name,
    type: "function" as const,
    function: { name, arguments: JSON.stringify(args) },
  };
}

function toolChoice(...calls: ReturnType<typeof toolCall>[]): ChatCompletion.Choice {
  return {
    index: 0,
    finish_reason: "tool_calls",
    logprobs: null,
    message: { role: "assistant", content: null, refusal: null, tool_calls: calls },
  };
}

function createTestStore(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "todo-agent-reply-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  return { filename, tasks: createJsonTaskStore(filename) };
}

function singleTurn(content: string): ChatMessage[] {
  return [{ role: "user", content }];
}

test("较早但明确提到的任务会优先进入最多 60 条的模型参考清单", async (t) => {
  const { tasks } = createTestStore(t);
  tasks.createMany([
    { title: "归还借阅证" },
    { title: "早期无关任务" },
    ...Array.from({ length: 61 }, (_, index) => ({ title: "日常任务" + (index + 101) })),
  ]);
  const reply = createAgentReply(tasks, async ({ messages }) => {
    const system = messages[0]?.content;
    assert.ok(typeof system === "string");
    const catalog = JSON.parse(system.slice(system.lastIndexOf("\n") + 1));
    assert.equal(catalog.length, 60);
    assert.ok(catalog.some(({ title }: { title: string }) => title === "归还借阅证"));
    assert.ok(!catalog.some(({ title }: { title: string }) => title === "早期无关任务"));
    return toolChoice(toolCall("complete_task", { reference: "归还借阅证" }));
  });
  assert.match(await reply(singleTurn("归还借阅证完成了")), /标记为已完成/u);
});

test("官方六轮对话逐步修改同一清单，重新打开存储后保留最终状态", async (t) => {
  const { filename, tasks } = createTestStore(t);
  const cases = [
    {
      input: "帮我记一下买牛奶",
      call: toolCall("create_task", { title: " 买牛奶 " }),
      reply: /已添加.*买牛奶/u,
      state: [{ title: "买牛奶", done: false }],
    },
    {
      input: "再记一条取快递",
      call: toolCall("create_task", { title: "取快递" }),
      reply: /已添加.*取快递/u,
      state: [
        { title: "买牛奶", done: false },
        { title: "取快递", done: false },
      ],
    },
    {
      input: "我有哪些任务？",
      call: toolCall("list_tasks"),
      reply: /买牛奶.*待办[\s\S]*取快递.*待办/u,
      state: [
        { title: "买牛奶", done: false },
        { title: "取快递", done: false },
      ],
    },
    {
      input: "牛奶买好了",
      call: toolCall("complete_task", { reference: "牛奶" }),
      reply: /买牛奶.*已完成/u,
      state: [
        { title: "买牛奶", done: true },
        { title: "取快递", done: false },
      ],
    },
    {
      input: "取快递这条删掉吧",
      call: toolCall("delete_task", { reference: "取快递" }),
      reply: /已删除.*取快递/u,
      state: [{ title: "买牛奶", done: true }],
    },
    {
      input: "再给我看看清单",
      call: toolCall("list_tasks"),
      reply: /共.*1.*买牛奶.*已完成/su,
      state: [{ title: "买牛奶", done: true }],
    },
  ];
  const messages: ChatMessage[] = [];
  let modelCalls = 0;
  const reply = createAgentReply(tasks, async (input) => {
    assert.deepEqual(input.messages.slice(1), messages);
    assert.equal(input.thinking.type, "disabled");
    assert.equal(input.tool_choice, "required");
    assert.equal(input.tools?.length, 10);
    const current = cases[modelCalls++];
    assert.ok(current);
    return toolChoice(current.call);
  });

  for (const current of cases) {
    messages.push({ role: "user", content: current.input });
    const answer = await reply(messages);
    assert.match(answer, current.reply);
    assert.deepEqual(
      tasks.list().map(({ title, done }) => ({ title, done })),
      current.state,
    );
    messages.push({ role: "assistant", content: answer });
  }
  assert.equal(modelCalls, cases.length);
  assert.deepEqual(createJsonTaskStore(filename).list(), tasks.list());
});

test("目标包含多个相似任务时先追问，明确标题后只完成对应任务", async (t) => {
  const { tasks } = createTestStore(t);
  const whole = tasks.create("买全脂牛奶");
  const lowFat = tasks.create("买低脂牛奶");
  const reply = createAgentReply(tasks, async ({ messages }) =>
    toolChoice(
      toolCall("complete_task", {
        reference: messages.at(-1)?.content === "买全脂牛奶" ? "买全脂牛奶" : "牛奶",
      }),
    ),
  );

  const answer = await reply(singleTurn("牛奶买好了"));
  assert.match(answer, /多条.*买全脂牛奶.*买低脂牛奶/su);
  assert.deepEqual(tasks.list(), [whole, lowFat]);
  assert.match(
    await reply([
      ...singleTurn("牛奶买好了"),
      { role: "assistant", content: answer },
      { role: "user", content: "买全脂牛奶" },
    ]),
    /买全脂牛奶.*已完成/u,
  );
  assert.deepEqual(tasks.list(), [{ ...whole, done: true }, lowFat]);
});

test("相似任务可以用编号选定，空清单和不存在的目标都有明确反馈", async (t) => {
  const { tasks } = createTestStore(t);
  const list = createAgentReply(tasks, async () => toolChoice(toolCall("list_tasks")));
  assert.match(await list(singleTurn("看看清单")), /空的/u);
  const first = tasks.create("取普通快递");
  const second = tasks.create("取加急快递");
  const remove = (reference: string) =>
    createAgentReply(tasks, async () => toolChoice(toolCall("delete_task", { reference })));

  const answer = await remove("快递")(singleTurn("删除快递"));
  for (const task of [first, second]) assert.ok(answer.includes(`#${task.id}`));
  assert.deepEqual(tasks.list(), [first, second]);

  const selected = `#${second.id}`;
  assert.match(await remove(selected)(singleTurn(selected)), /已删除/u);
  assert.deepEqual(tasks.list(), [first]);
  assert.match(await remove(selected)(singleTurn(selected)), /找不到/u);
  assert.deepEqual(tasks.list(), [first]);
});

test("已经完成的任务可重复确认，模型虚构的目标片段不会修改任务", async (t) => {
  const { tasks } = createTestStore(t);
  const milk = tasks.create("买牛奶");
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("complete_task", { reference: "牛奶" })),
  );
  assert.match(await reply(singleTurn("把刚才那条完成")), /哪条任务/u);
  assert.deepEqual(tasks.list(), [milk]);
  assert.match(await reply(singleTurn("牛奶买好了")), /标记为已完成/u);
  assert.match(await reply(singleTurn("牛奶买好了")), /已经是已完成/u);
  assert.deepEqual(tasks.list(), [{ ...milk, done: true }]);
});

test("模型给出原任务名时仍能完成动宾倒装的中文表达", async (t) => {
  const { tasks } = createTestStore(t);
  const laundry = tasks.create("洗衣服");
  const parcel = tasks.create("取快递");
  const complete = (reference: string) =>
    createAgentReply(tasks, async () => toolChoice(toolCall("complete_task", { reference })));

  assert.match(await complete("洗衣服")(singleTurn("衣服洗好了")), /洗衣服.*已完成/u);
  assert.deepEqual(tasks.list(), [{ ...laundry, done: true }, parcel]);
  assert.match(await complete("取快递")(singleTurn("快递取完了")), /取快递.*已完成/u);
  assert.deepEqual(tasks.list(), [
    { ...laundry, done: true },
    { ...parcel, done: true },
  ]);
});

test("倒装完成仍需明确目标，且不扩展删除工具的匹配范围", async (t) => {
  const { tasks } = createTestStore(t);
  const regular = tasks.create("洗衣服");
  const wool = tasks.create("洗羊毛衣服");
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("complete_task", { reference: "洗衣服" })),
  );

  assert.match(await reply(singleTurn("衣服洗好了")), /多条.*洗衣服.*洗羊毛衣服/su);
  assert.match(await reply(singleTurn("碗洗完了")), /哪条任务/u);
  assert.deepEqual(tasks.list(), [regular, wool]);

  const remove = createAgentReply(tasks, async () =>
    toolChoice(toolCall("delete_task", { reference: "洗衣服" })),
  );
  assert.match(await remove(singleTurn("把衣服洗好的那条删掉")), /哪条任务/u);
  assert.deepEqual(tasks.list(), [regular, wool]);

  tasks.remove(regular.id);
  tasks.remove(wool.id);
  const hang = tasks.create("晾衣服");
  assert.match(await reply(singleTurn("衣服洗好了")), /哪条任务/u);
  assert.deepEqual(tasks.list(), [hang]);
});

const actionCases = [
  { user: "牛奶买好了", reference: "牛奶", matching: "买牛奶", other: "退牛奶" },
  { user: "衣服洗好了", reference: "衣服", matching: "洗衣服", other: "晾衣服" },
];

test("仅有同物品不同动作的任务时，不标记完成", async (t) => {
  const { tasks } = createTestStore(t);
  const unrelated = actionCases.map(({ other }) => tasks.create(other));
  for (const { user, reference } of actionCases) {
    const reply = createAgentReply(tasks, async () =>
      toolChoice(toolCall("complete_task", { reference })),
    );
    assert.match(await reply(singleTurn(user)), /找不到|哪条任务/u);
    assert.deepEqual(tasks.list(), unrelated);
  }
});

test("同物品的任务同时存在时，按用户明确说出的动作完成对应任务", async (t) => {
  const { tasks } = createTestStore(t);
  const unrelated = actionCases.map(({ other }) => tasks.create(other));
  const matching = actionCases.map(({ matching }) => tasks.create(matching));

  for (const { user, reference, matching: title } of actionCases) {
    const reply = createAgentReply(tasks, async () =>
      toolChoice(toolCall("complete_task", { reference })),
    );
    assert.equal(await reply(singleTurn(user)), `已将「${title}」标记为已完成。`);
  }
  assert.deepEqual(tasks.list(), [
    ...unrelated,
    ...matching.map((task) => ({ ...task, done: true })),
  ]);
});

test("无效参数、未知工具和一轮多个工具均不执行写入", async (t) => {
  const { tasks } = createTestStore(t);
  const cases = [
    { choice: toolChoice(toolCall("create_task", { title: " " })), answer: /标题/u },
    { choice: toolChoice(toolCall("create_task", { title: "啊".repeat(201) })), answer: /标题/u },
    {
      choice: toolChoice({
        id: "invalid-json",
        type: "function",
        function: { name: "create_task", arguments: "{" },
      }),
      answer: /完整的操作信息/u,
    },
    { choice: toolChoice(toolCall("remove_everything")), answer: /暂不支持/u },
    {
      choice: toolChoice(
        toolCall("create_task", { title: "甲" }),
        toolCall("create_task", { title: "乙" }),
      ),
      answer: /每次.*一条/u,
    },
  ];
  for (const { choice, answer } of cases) {
    const reply = createAgentReply(tasks, async () => choice);
    assert.match(await reply(singleTurn("添加任务")), answer);
    assert.deepEqual(tasks.list(), []);
  }
});

test("纯聊天不写清单，模型输出被截断时不执行附带的工具", async (t) => {
  const { tasks } = createTestStore(t);
  const chat = createAgentReply(tasks, async () =>
    toolChoice(toolCall("reply_without_action", { reason: "greeting" })),
  );
  assert.match(await chat(singleTurn("你好")), /^你好，我是小明/u);

  const truncated = createAgentReply(tasks, async () => ({
    ...toolChoice(toolCall("create_task", { title: "买牛奶" })),
    finish_reason: "length",
  }));
  assert.match(await truncated(singleTurn("帮我记一下买牛奶")), /没有得到完整/u);
  assert.deepEqual(tasks.list(), []);
});

test("真实模型仅输出成功文案而没有调用工具时，程序不声称任务已写入", async (t) => {
  const { tasks } = createTestStore(t);
  const reply = createAgentReply(tasks, async () => ({
    index: 0,
    finish_reason: "stop",
    logprobs: null,
    message: { role: "assistant", content: "已添加待办「取快递」。", refusal: null },
  }));
  assert.match(await reply(singleTurn("再记一条取快递")), /没有更改清单/u);
  assert.deepEqual(tasks.list(), []);
});

test("未配置密钥和上游模型异常均可说明，现有任务保持原样", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create("取快递");
  const missingKey = createAgentReply(tasks, async () => {
    throw new MissingModelKeyError();
  });
  assert.match(await missingKey(singleTurn("取快递删掉吧")), /DEEPSEEK_API_KEY/u);

  const unavailable = createAgentReply(tasks, async () => {
    throw new Error("simulated upstream failure");
  });
  assert.match(await unavailable(singleTurn("取快递删掉吧")), /没有执行待办操作/u);
  assert.deepEqual(tasks.list(), [task]);
});

test("按服务本地日期处理今天、明天、跨年、查询和清除", async (t) => {
  const { tasks } = createTestStore(t);
  let now = new Date(2026, 11, 31, 23, 59);
  const planned = [
    ["create_task", { title: "买药", dueDate: "今天", priority: "high", effort: "medium" }],
    ["create_task", { title: "寄文件", dueDate: "明天" }],
    ["create_task", { title: "取书", dueDate: "2027-01-05" }],
    ["list_tasks", { due: "today" }],
    ["list_tasks", { due: "today" }],
    ["update_task", { reference: "买药", dueDate: "明天" }],
    ["update_task", { reference: "买药", dueDate: null }],
  ] as const;
  let step = 0;
  const reply = createAgentReply(
    tasks,
    async () => {
      const next = planned[step++];
      assert.ok(next);
      return toolChoice(toolCall(next[0], next[1]));
    },
    undefined,
    () => now,
  );
  await reply(singleTurn("记一下今天买药，高优先级、中工作量"));
  await reply(singleTurn("记一下明天寄文件"));
  await reply(singleTurn("记下2027-01-05取书"));
  assert.deepEqual(
    tasks.list().map((task) => task.dueDate),
    ["2026-12-31", "2027-01-01", "2027-01-05"],
  );
  assert.match(await reply(singleTurn("今天有哪些任务到期？")), /买药/u);
  now = new Date(2027, 0, 1, 0, 1);
  assert.match(await reply(singleTurn("今天有哪些任务到期？")), /寄文件/u);
  await reply(singleTurn("把买药的截止日改成明天"));
  assert.equal(tasks.list()[0]?.dueDate, "2027-01-02");
  await reply(singleTurn("清除买药的截止日"));
  assert.equal(tasks.list()[0]?.dueDate, null);
  assert.equal(tasks.list()[0]?.priority, "high");
});

test("今日到期查询排除已完成、逾期、明日与未设日期的任务", async (t) => {
  const { tasks } = createTestStore(t);
  tasks.create({ title: "甲", dueDate: "2026-12-31" });
  const done = tasks.create({ title: "乙", dueDate: "2026-12-31" });
  tasks.update(done.id, { done: true });
  for (const [title, dueDate] of [
    ["丙", "2026-12-30"],
    ["丁", "2027-01-01"],
    ["戊", undefined],
  ] as const)
    tasks.create({ title, dueDate });
  const before = tasks.list();
  const reply = createAgentReply(
    tasks,
    async () => toolChoice(toolCall("list_tasks", { due: "today" })),
    undefined,
    () => new Date(2026, 11, 31),
  );
  const answer = await reply(singleTurn("今天有哪些任务到期？"));
  assert.match(answer, /甲/u);
  assert.doesNotMatch(answer, /乙|丙|丁|戊/u);
  assert.deepEqual(tasks.list(), before);
  tasks.update(before[0]!.id, { done: true });
  assert.equal(await reply(singleTurn("今天有哪些任务到期？")), "今天没有待办任务到期。");
});

test("无依据的日期、无效日期和部分标签均不触发创建或修改", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create({ title: "整理资料", priority: "high", dueDate: "2026-12-31" });
  const cases = [
    ["记一下下旬截止的买药", "create_task", { title: "买药" }],
    ["帮我记下明天寄文件", "create_task", { title: "寄文件" }],
    ["把整理资料的截止日改成今天或明天", "update_task", { reference: "整理资料", dueDate: "明天" }],
    [
      "把整理资料的截止日改成2027-01-011",
      "update_task",
      { reference: "整理资料", dueDate: "2027-01-01" },
    ],
    [
      "把整理资料截止日改为2027-02-30",
      "update_task",
      { reference: "整理资料", dueDate: "2027-02-30" },
    ],
    ["把整理资料截止日改到下旬", "update_task", { reference: "整理资料", dueDate: "明天" }],
    [
      "把整理资料优先级调低，工作量是未知",
      "update_task",
      { reference: "整理资料", priority: "low" },
    ],
    [
      "把整理资料的工作量改成未知，优先级改成低",
      "update_task",
      { reference: "整理资料", priority: "low", effort: "large" },
    ],
  ] as const;
  for (const [message, name, args] of cases) {
    const reply = createAgentReply(tasks, async () => toolChoice(toolCall(name, args)));
    assert.match(await reply(singleTurn(message)), /核对/u);
    assert.deepEqual(tasks.list(), [task]);
  }
});

test("候选点选在目标改名或换截止日期后失效，重放最多生效一次", async (t) => {
  const { tasks } = createTestStore(t);
  const wrong = tasks.create("退牛奶");
  const one = tasks.create({ title: "买全脂牛奶", dueDate: "2026-12-31" });
  const two = tasks.create({ title: "买低脂牛奶", dueDate: "2027-01-01" });
  const actions = createTaskActions(tasks);
  const reply = createReply(
    tasks,
    async () => toolChoice(toolCall("complete_task", { reference: "牛奶" })),
    actions,
  );
  async function candidates() {
    const answer = await reply(singleTurn("牛奶买好了"));
    assert.ok(typeof answer !== "string" && answer.confirmation?.kind === "complete");
    return answer.confirmation;
  }
  const initial = await candidates();
  assert.deepEqual(
    initial.candidates.map((item) => item.id),
    [one.id, two.id],
  );
  assert.deepEqual(tasks.list(), [wrong, one, two]);
  assert.match(actions.confirm(initial.id, wrong.id).reply, /不在本次候选/u);
  tasks.update(one.id, { title: "买无糖牛奶" });
  assert.match(actions.confirm(initial.id, one.id).reply, /已变化/u);
  const second = await candidates();
  tasks.update(two.id, { dueDate: "2027-01-02" });
  assert.match(actions.confirm(second.id, two.id).reply, /已变化/u);
  const valid = await candidates();
  const applied = actions.confirm(valid.id, two.id);
  assert.deepEqual(applied.receipt, {
    taskId: two.id,
    title: two.title,
    from: "待办",
    to: "已完成",
  });
  assert.match(actions.confirm(valid.id, two.id).reply, /已处理/u);
  assert.deepEqual(
    tasks.list().map(({ done }) => done),
    [false, false, true],
  );
  const vanished = await candidates();
  assert.equal(tasks.remove(one.id), "deleted");
  assert.match(actions.confirm(vanished.id, one.id).reply, /不存在/u);
  assert.deepEqual(
    tasks.list().map(({ id, done }) => [id, done]),
    [
      [wrong.id, false],
      [two.id, true],
    ],
  );
});

test("删除动作的过短引用与明确拒绝不会改写同物品任务", async (t) => {
  const { tasks } = createTestStore(t);
  const wrong = tasks.create("退牛奶");
  const misleading = createAgentReply(tasks, async () =>
    toolChoice(toolCall("delete_task", { reference: "牛奶" })),
  );
  assert.match(await misleading(singleTurn("把买牛奶删掉")), /哪条任务/u);
  const negative = createAgentReply(tasks, async () =>
    toolChoice(toolCall("delete_task", { reference: "退牛奶" })),
  );
  assert.match(await negative(singleTurn("不要删除退牛奶")), /没有更改/u);
  assert.deepEqual(tasks.list(), [wrong]);
});

test("日期与标签原句校验仍接受用户明确的常见修改说法", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create({ title: "整理资料", priority: "high" });
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("update_task", { reference: "整理资料", priority: "low" })),
  );
  assert.match(await reply(singleTurn("请把整理资料的优先级调整为低")), /优先级 可选/u);
  assert.deepEqual(tasks.list(), [{ ...task, priority: "low" }]);
});

test("完成表达中的重复动作或主语不会干扰物品和动作匹配", async (t) => {
  const { tasks } = createTestStore(t);
  const wrong = tasks.create("退牛奶");
  const correct = tasks.create("买牛奶");
  const reply = (reference: string) =>
    createAgentReply(tasks, async () => toolChoice(toolCall("complete_task", { reference })));

  assert.match(await reply("牛奶")(singleTurn("买牛奶已经买好了")), /买牛奶.*已完成/u);
  assert.deepEqual(tasks.list(), [wrong, { ...correct, done: true }]);
  tasks.update(correct.id, { done: false });
  assert.match(await reply("买牛奶")(singleTurn("牛奶我买好了")), /买牛奶.*已完成/u);
  assert.deepEqual(tasks.list(), [wrong, { ...correct, done: true }]);
});

test("同一动作下也不会把不同物品的任务误判为完成", async (t) => {
  const { tasks } = createTestStore(t);
  const candy = tasks.create("买牛奶糖");
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("complete_task", { reference: "牛奶" })),
  );
  assert.match(await reply(singleTurn("牛奶买好了")), /找不到/u);
  assert.deepEqual(tasks.list(), [candy]);
});

test("普通标题中的周报不是相对日期", async (t) => {
  const { tasks } = createTestStore(t);
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("create_task", { title: "提交周报" })),
  );
  assert.match(await reply(singleTurn("帮我记下提交周报")), /已添加/u);
  assert.equal(tasks.list()[0]?.dueDate, undefined);
});

test("模型对非法截止日期选择澄清时，程序说明可用的日期格式", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create({ title: "寄申请材料", dueDate: "2027-01-03" });
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("reply_without_action", { reason: "clarify" })),
  );
  const answer = await reply(singleTurn("把寄申请材料的截止日期改成2027-02-30"));
  assert.match(answer, /截止日期.*YYYY-MM-DD/u);
  assert.deepEqual(tasks.list(), [task]);
});

test("子任务操作区分父任务不存在与标题不完整，并可按父任务编号定位", async (t) => {
  const { tasks } = createTestStore(t);
  const first = tasks.create("寄报名材料");
  const second = tasks.create("寄审核材料");
  const add = (parent: string) =>
    createAgentReply(tasks, async () =>
      toolChoice(toolCall("manage_subtask", { action: "add", parent, subtask: "打印表格" })),
    );
  assert.match(
    await add("不存在的父任务")(singleTurn("给不存在的父任务添加子任务打印表格")),
    /找不到该父任务/u,
  );
  const ambiguous = await add("材料")(singleTurn("给材料添加子任务打印表格"));
  assert.match(ambiguous, /完整标题/u);
  assert.deepEqual(tasks.list(), [first, second]);
  const chosen = "#" + second.id;
  assert.match(await add(chosen)(singleTurn("给 " + chosen + " 添加子任务打印表格")), /已添加/u);
  assert.equal(tasks.list()[0]?.subtasks, undefined);
  assert.equal(tasks.list()[1]?.subtasks?.[0]?.title, "打印表格");
});

test("纠正完成状态会恢复原任务，重复添加和重复恢复都不新建", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create({ title: "买牛奶", priority: "high" });
  tasks.update(task.id, { done: true });
  const create = createReply(tasks, async () =>
    toolChoice(toolCall("create_task", { title: "买牛奶" })),
  );
  assert.match(
    await createAgentReply(tasks, async () =>
      toolChoice(toolCall("create_task", { title: "买牛奶" })),
    )(singleTurn("再记一条买牛奶")),
    /已在已完成清单/u,
  );
  const result = await create(singleTurn("诶，买牛奶记错了，还没完成"));
  assert.ok(typeof result !== "string");
  assert.deepEqual(result.receipt, {
    taskId: task.id,
    title: task.title,
    from: "已完成",
    to: "待办",
  });
  assert.deepEqual(tasks.list(), [task]);
  const again = await create(singleTurn("把买牛奶恢复待办"));
  assert.ok(typeof again !== "string");
  assert.match(again.reply, /已经在待办/u);
  assert.deepEqual(tasks.list(), [task]);
});

test("撤销刚完成的任务可跟随对话，假设和否定不恢复", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create("买牛奶");
  tasks.update(task.id, { done: true });
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("reopen_task", { reference: "买牛奶" })),
  );
  for (const message of ["别把买牛奶恢复待办", "我想知道如果买牛奶恢复待办会怎样"]) {
    assert.match(await reply(singleTurn(message)), /没有更改/u);
    assert.equal(tasks.list()[0]?.done, true);
  }
  assert.match(
    await reply([
      { role: "user", content: "买牛奶完成了" },
      { role: "assistant", content: "已将「买牛奶」标记为已完成。" },
      { role: "user", content: "撤销刚才那条的完成" },
    ]),
    /恢复为待办/u,
  );
  assert.deepEqual(tasks.list(), [task]);
});

test("先前以为没完成但实际已做完时，保持任务完成", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create("买牛奶");
  tasks.update(task.id, { done: true });
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("reopen_task", { reference: "买牛奶" })),
  );
  assert.match(await reply(singleTurn("买牛奶其实已经完成了，之前以为还没完成")), /没有更改/u);
  assert.deepEqual(tasks.list(), [{ ...task, done: true }]);
  assert.match(
    await reply(singleTurn("我之前以为买牛奶已经完成了，但其实还没完成")),
    /恢复为待办/u,
  );
  assert.deepEqual(tasks.list(), [task]);
});

test("恢复待办出现在新任务名称中，不拦截记录任务", async (t) => {
  const { tasks } = createTestStore(t);
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("create_task", { title: "演示如何把任务恢复待办" })),
  );
  assert.match(await reply(singleTurn("帮我记下演示如何把任务恢复待办")), /已添加/u);
  assert.equal(tasks.list().length, 1);
});

test("明确说出从旧值改到新值时使用新值，日期备选仍须澄清", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create({ title: "整理资料", dueDate: "2026-12-31", priority: "high" });
  const reply = (fields: Record<string, unknown>) =>
    createAgentReply(
      tasks,
      async () => toolChoice(toolCall("update_task", { reference: "整理资料", ...fields })),
      undefined,
      () => new Date(2026, 11, 31),
    );
  assert.match(
    await reply({ dueDate: "明天" })(singleTurn("把整理资料的截止日从今天改到明天")),
    /2027-01-01/u,
  );
  assert.match(
    await reply({ priority: "low" })(singleTurn("把整理资料的优先级从高改为低")),
    /优先级 可选/u,
  );
  assert.match(
    await reply({ dueDate: "今天" })(singleTurn("把整理资料的截止日改成今天或明天")),
    /核对/u,
  );
  assert.deepEqual(tasks.list(), [{ ...task, dueDate: "2027-01-01", priority: "low" }]);
});

test("新旧优先级说法对应同一档位，显示新名称并拒绝多个备选", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create("寄材料");
  for (const [message, priority, label] of [
    ["把寄材料设为紧急优先级", "high", "紧急"],
    ["把寄材料优先级从高改成重要", "medium", "重要"],
    ["把寄材料的优先级调整为可选", "low", "可选"],
  ] as const) {
    const reply = createAgentReply(tasks, async () =>
      toolChoice(toolCall("update_task", { reference: task.title, priority })),
    );
    assert.ok((await reply(singleTurn(message))).includes("优先级 " + label));
    assert.equal(tasks.list()[0]?.priority, priority);
  }
  for (const [message, priority] of [
    ["把寄材料的优先级设为紧急或重要", "high"],
    ["把寄材料设为紧急或重要优先级", "medium"],
    ["把寄材料的优先级设为紧急或高或重要", "high"],
    ["把寄材料设成不重要优先级", "medium"],
  ] as const) {
    const ambiguous = createAgentReply(tasks, async () =>
      toolChoice(toolCall("update_task", { reference: task.title, priority })),
    );
    assert.match(await ambiguous(singleTurn(message)), /核对/u);
    assert.equal(tasks.list()[0]?.priority, "low");
  }
});

test("聊天可按完整名称改名并保存原有字段，也能安全识别倒装恢复", async (t) => {
  const { tasks } = createTestStore(t);
  const buy = tasks.create({ title: "买牛奶", dueDate: "2027-01-04", priority: "high" });
  const refund = tasks.create("退牛奶");
  tasks.update(buy.id, { done: true });
  tasks.update(refund.id, { done: true });
  const reopen = createAgentReply(tasks, async () =>
    toolChoice(toolCall("reopen_task", { reference: "牛奶" })),
  );
  assert.match(await reopen(singleTurn("牛奶还没买，改回待办")), /买牛奶.*恢复为待办/u);
  const rename = (title: string) =>
    createAgentReply(tasks, async () =>
      toolChoice(toolCall("update_task", { reference: "买牛奶", title })),
    );
  assert.match(await rename("退牛奶")(singleTurn("把买牛奶改成退牛奶")), /已在/u);
  assert.match(await rename("买酸奶")(singleTurn("把买牛奶改成买羊奶")), /完整的新标题/u);
  assert.match(await rename("买酸奶")(singleTurn("把买牛奶改成买酸奶")), /买牛奶.*改名为.*买酸奶/u);
  assert.deepEqual(tasks.list(), [
    { ...buy, title: "买酸奶" },
    { ...refund, done: true },
  ]);
});

test("单轮新增多条任务一次写入，标题重复、未提及或被否定时整批不写入", async (t) => {
  const { tasks } = createTestStore(t);
  const batch = (titles: string[]) =>
    createAgentReply(tasks, async () => toolChoice(toolCall("create_tasks", { titles })));
  assert.match(
    await batch(["买牛奶", "取快递"])(singleTurn("帮我记一下买牛奶和取快递")),
    /已添加 2 条/u,
  );
  const before = tasks.list();
  assert.match(
    await batch(["洗衣服", "洗衣服"])(singleTurn("帮我记一下洗衣服和洗衣服")),
    /这一批有重复/u,
  );
  assert.match(
    await batch(["洗衣服", "取快递"])(singleTurn("帮我记一下洗衣服和取快递")),
    /已在待办/u,
  );
  assert.match(
    await batch(["洗衣服", "打电话"])(singleTurn("帮我记一下洗衣服和晾衣服")),
    /完整名称/u,
  );
  assert.match(
    await batch(["洗衣服", "晾衣服"])(singleTurn("帮我记一下洗衣服、给妈妈打电话和晾衣服")),
    /完整名称/u,
  );
  assert.match(
    await batch(["洗衣服", "晾衣服"])(singleTurn("帮我记一下洗衣服、晾衣服，还有给妈妈打电话")),
    /完整名称/u,
  );
  assert.match(
    await batch(["洗衣服", "晾衣服"])(singleTurn("帮我记一下洗衣服，不要晾衣服")),
    /没有更改/u,
  );
  assert.match(
    await batch(["洗衣服", "晾衣服"])(singleTurn("帮我记一下明天洗衣服和晾衣服")),
    /共用/u,
  );
  assert.deepEqual(tasks.list(), before);
});

test("相对截止日以服务本地周一为每周起点，支持跨年", async (t) => {
  const { tasks } = createTestStore(t);
  const now = () => new Date(2026, 11, 31, 12);
  for (const [title, input, expected] of [
    ["寄材料", "后天", "2027-01-02"],
    ["交水费", "本周五", "2027-01-01"],
    ["洗衣服", "下星期一", "2027-01-04"],
  ] as const) {
    const reply = createAgentReply(
      tasks,
      async () => toolChoice(toolCall("create_task", { title, dueDate: input })),
      undefined,
      now,
    );
    assert.match(await reply(singleTurn("帮我记一下" + title + "，" + input + "截止")), /已添加/u);
    assert.equal(tasks.list().at(-1)?.dueDate, expected);
  }
});

test("多条新增被错选成单条时，不保存残缺的清单", async (t) => {
  const { tasks } = createTestStore(t);
  for (const title of ["买牛奶", "取快递"]) {
    const reply = createAgentReply(tasks, async () =>
      toolChoice(toolCall("create_task", { title })),
    );
    assert.match(await reply(singleTurn("帮我记一下买牛奶和取快递")), /没有添加/u);
    assert.deepEqual(tasks.list(), []);
  }
  const one = createAgentReply(tasks, async () =>
    toolChoice(toolCall("create_task", { title: "买牛奶" })),
  );
  assert.match(await one(singleTurn("再记一条买牛奶")), /已添加/u);
});

test("恢复子任务时，误选父任务恢复工具不会更改任何状态", async (t) => {
  const { tasks } = createTestStore(t);
  const parent = tasks.create("整理材料");
  const child = tasks.changeSubtask(parent.id, { action: "add", title: "打印封面" })!.item;
  tasks.changeSubtask(parent.id, { action: "update", id: child.id, changes: { done: true } });
  const before = tasks.update(parent.id, { done: true });
  const message = "把整理材料里的子任务打印封面恢复待办";
  const wrong = createAgentReply(tasks, async () =>
    toolChoice(toolCall("reopen_task", { reference: parent.title })),
  );
  assert.match(await wrong(singleTurn(message)), /子任务.*请/u);
  assert.deepEqual(tasks.list(), [before]);

  const intended = createAgentReply(tasks, async () =>
    toolChoice(
      toolCall("manage_subtask", { action: "reopen", parent: parent.title, subtask: child.title }),
    ),
  );
  assert.match(await intended(singleTurn(message)), /已恢复.*打印封面/u);
  assert.equal(tasks.list()[0]?.subtasks?.[0]?.done, false);
  assert.equal(tasks.list()[0]?.done, false);
});

test("筛选可组合优先级、待办状态和逾期日期，不修改清单", async (t) => {
  const { tasks } = createTestStore(t);
  tasks.create({ title: "交作业", dueDate: "2026-12-30", priority: "high" });
  tasks.create({ title: "取快递", dueDate: "2026-12-30", priority: "low" });
  tasks.create({ title: "寄材料", dueDate: "2026-12-31", priority: "high" });
  const done = tasks.create({ title: "交水费", dueDate: "2026-12-30", priority: "high" });
  tasks.update(done.id, { done: true });
  const before = tasks.list();
  const reply = createAgentReply(
    tasks,
    async () =>
      toolChoice(toolCall("list_tasks", { status: "pending", due: "overdue", priority: "high" })),
    undefined,
    () => new Date(2026, 11, 31, 12),
  );
  const answer = await reply(singleTurn("还有哪些逾期的紧急待办？"));
  assert.match(answer, /逾期.*交作业/su);
  assert.doesNotMatch(answer, /取快递|寄材料|交水费/u);
  assert.deepEqual(tasks.list(), before);
});

test("别忘了和不要忘了可以正常添加待办", async (t) => {
  const { tasks } = createTestStore(t);
  for (const [prompt, title] of [
    ["别忘了买牛奶", "买牛奶"],
    ["请不要忘了取快递", "取快递"],
  ]) {
    const reply = createAgentReply(tasks, async () =>
      toolChoice(toolCall("create_task", { title })),
    );
    assert.match(await reply(singleTurn(prompt)), /已添加/u);
  }
  assert.deepEqual(
    tasks.list().map(({ title }) => title),
    ["买牛奶", "取快递"],
  );
});

test("口语完成能使用明确标题，同时保留对象和动作校验", async (t) => {
  const { tasks } = createTestStore(t);
  const buy = tasks.create("买牛奶");
  const returnMilk = tasks.create("退牛奶");
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("complete_task", { reference: "牛奶" })),
  );
  assert.match(await reply(singleTurn("买牛奶完成了")), /买牛奶.*已完成/u);
  const subject = tasks.create("牛奶");
  assert.match(await reply(singleTurn("牛奶搞定了")), /牛奶.*已完成/u);
  assert.deepEqual(tasks.list(), [{ ...buy, done: true }, returnMilk, { ...subject, done: true }]);
});

test("泛指搞定时，唯一的模糊候选仍需完整标题", async (t) => {
  const { tasks } = createTestStore(t);
  const returnMilk = tasks.create("退牛奶");
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("complete_task", { reference: "牛奶" })),
  );
  assert.match(await reply(singleTurn("牛奶搞定了")), /完整标题/u);
  assert.match(await reply(singleTurn("牛奶买好了")), /找不到/u);
  assert.deepEqual(tasks.list(), [returnMilk]);
});

test("口语完成同时核对动作和对象，误选删除工具时不删清单", async (t) => {
  const { tasks } = createTestStore(t);
  const purchase = tasks.create({ title: "买牛奶" });
  const milk = tasks.create({ title: "退牛奶" });
  const parcel = tasks.create({ title: "取快递" });
  const reply = (tool: string, reference: string) =>
    createAgentReply(tasks, async () => toolChoice(toolCall(tool, { reference })));

  assert.match(await reply("delete_task", "退牛奶")(singleTurn("退牛奶过了")), /已完成/u);
  assert.deepEqual(tasks.list(), [purchase, milk, parcel]);
  assert.match(
    await reply("complete_task", "牛奶")(singleTurn("我牛奶已经退过了")),
    /退牛奶.*已完成/u,
  );
  assert.match(
    await reply("complete_task", "取快递")(singleTurn("快递取回来了")),
    /取快递.*已完成/u,
  );
  assert.deepEqual(tasks.list(), [purchase, { ...milk, done: true }, { ...parcel, done: true }]);
});

test("询问东西是否处理完时，误选删除也不能删掉同名任务", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create("牛奶");
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("delete_task", { reference: "牛奶" })),
  );
  assert.match(await reply(singleTurn("给牛奶退了？")), /标记为已完成/u);
  assert.deepEqual(tasks.list(), [task]);
});

test("可选字段可省略或由模型返回空值，任务标题中的到期日照常保存", async (t) => {
  const { tasks } = createTestStore(t);
  const reply = createAgentReply(tasks, async () =>
    toolChoice(
      toolCall("create_task", {
        title: "检查合同到期日",
        dueDate: null,
        priority: null,
        effort: null,
      }),
    ),
  );
  assert.match(await reply(singleTurn("帮我记一下检查合同到期日")), /已添加/u);
  const [task] = tasks.list();
  assert.deepEqual(task, { id: task?.id, title: "检查合同到期日", done: false });
});

test("明确说标记为已完成时匹配父任务，并检查未完成的子任务", async (t) => {
  const { tasks } = createTestStore(t);
  const parent = tasks.create({ title: "寄申请材料" });
  tasks.changeSubtask(parent.id, { action: "add", title: "打印表格" });
  const reply = createAgentReply(tasks, async () =>
    toolChoice(toolCall("complete_task", { reference: "寄申请材料" })),
  );
  assert.match(await reply(singleTurn("把寄申请材料标记为已完成")), /先完成.*全部子任务/u);
  assert.equal(tasks.list()[0]?.done, false);
});

test("说还没做时，即使模型误选完成工具也保留原状态", async (t) => {
  const { tasks } = createTestStore(t);
  const task = tasks.create({ title: "买牛奶" });
  const cases = [
    ["我还没买牛奶", "买牛奶"],
    ["买牛奶还没做完", "买牛奶"],
    ["牛奶没买成", "牛奶"],
  ] as const;
  for (const [message, reference] of cases) {
    const reply = createAgentReply(tasks, async () =>
      toolChoice(toolCall("complete_task", { reference, candidateTitles: ["买牛奶"] })),
    );
    assert.match(await reply(singleTurn(message)), /没有更改/u);
    assert.deepEqual(tasks.list(), [task]);
  }
});

test("询问未完成的任务时从清单中排除已完成任务", async (t) => {
  const { tasks } = createTestStore(t);
  const done = tasks.create({ title: "买牛奶" });
  tasks.update(done.id, { done: true });
  tasks.create({ title: "买自行车" });
  const reply = createAgentReply(tasks, async () => toolChoice(toolCall("list_tasks", {})));
  const pending = await reply(singleTurn("还有什么没完成的任务吗"));
  assert.match(pending, /还.*1 条任务待办.*买自行车/su);
  assert.doesNotMatch(pending, /买牛奶/u);
  assert.match(await reply(singleTurn("查看全部任务")), /买牛奶.*买自行车/su);
});

test("模型找到语义候选时由用户确认，候选必须存在于当前清单", async (t) => {
  const { tasks } = createTestStore(t);
  const parcel = tasks.create({ title: "取快递" });
  const reply = createReply(tasks, async (input) => {
    assert.match(String(input.messages[0]?.content), /取快递/u);
    return toolChoice(
      toolCall("complete_task", { reference: "包裹", candidateTitles: ["取快递", "虚构任务"] }),
    );
  });
  const result = await reply(singleTurn("包裹已经拿到了"));
  assert.ok(typeof result !== "string" && result.confirmation?.kind === "complete");
  assert.deepEqual(
    result.confirmation.candidates.map(({ id }) => id),
    [parcel.id],
  );
  assert.deepEqual(tasks.list(), [parcel]);
});
