import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ChangeReceipt, ChatReply } from "../shared/chat.ts";
import { effortLabels, priorityLabels, taskDetails, type Task } from "../shared/task.ts";
import type { TaskSnapshotChange, TaskStore } from "./task-store.ts";

const lifetime = 5 * 60_000;
const state = (done: boolean) => (done ? "已完成" : "待办");
const name = (title: string) => "「" + title + "」";

function summarize(changes: TaskSnapshotChange[]) {
  return changes
    .map(({ before, after }) => {
      if (!before) return "新增" + name(after!.title);
      if (!after) {
        const count = before.subtasks?.length ?? 0;
        return "删除" + name(before.title) + (count ? "及 " + count + " 条子任务" : "");
      }
      const old = taskDetails(before);
      const next = taskDetails(after);
      const fields = [
        before.title !== after.title && name(before.title) + " → " + name(after.title),
        old.dueDate !== next.dueDate &&
          "截止日 " + (old.dueDate ?? "未设置") + " → " + (next.dueDate ?? "未设置"),
        old.priority !== next.priority &&
          "优先级 " +
            (old.priority ? priorityLabels[old.priority] : "未设置") +
            " → " +
            (next.priority ? priorityLabels[next.priority] : "未设置"),
        old.effort !== next.effort &&
          "工作量 " +
            (old.effort ? effortLabels[old.effort] : "未设置") +
            " → " +
            (next.effort ? effortLabels[next.effort] : "未设置"),
        before.done !== after.done && state(before.done) + " → " + state(after.done),
      ].filter(Boolean);
      const oldChildren = new Map((before.subtasks ?? []).map((child) => [child.id, child]));
      for (const child of after.subtasks ?? []) {
        const original = oldChildren.get(child.id);
        if (!original) fields.push("新增子任务" + name(child.title));
        else {
          if (original.title !== child.title)
            fields.push("子任务 " + name(original.title) + " → " + name(child.title));
          if (original.done !== child.done)
            fields.push(
              "子任务" + name(child.title) + " " + state(original.done) + " → " + state(child.done),
            );
        }
        oldChildren.delete(child.id);
      }
      for (const child of oldChildren.values()) fields.push("删除子任务" + name(child.title));
      if (fields.length === 1 && before.done !== after.done) return after.title + " · " + fields[0];
      return name(after.title) + (fields.length ? " · " + fields.join(" · ") : " · 任务属性已更新");
    })
    .join("\n");
}

function changedTasks(before: Task[], after: Task[]) {
  const remaining = new Map(after.map((task) => [task.id, task]));
  const changes: TaskSnapshotChange[] = [];
  before.forEach((task, index) => {
    const next = remaining.get(task.id);
    if (!isDeepStrictEqual(next, task))
      changes.push({ id: task.id, before: task, after: next, index });
    remaining.delete(task.id);
  });
  for (const task of remaining.values()) changes.push({ id: task.id, after: task, index: -1 });
  return changes;
}

export function createTaskReceipts(
  tasks: TaskStore,
  now: () => number,
  invalidateSelections: (ids: Set<string>) => void,
) {
  const latest = new Map<
    string,
    {
      receipt: ChangeReceipt;
      changes: TaskSnapshotChange[];
      stale: boolean;
    }
  >();

  function prune() {
    for (const [key, entry] of latest) {
      if (entry.receipt.expiresAt <= now()) latest.delete(key);
    }
  }

  function invalidate(ids: Set<string>) {
    invalidateSelections(ids);
    for (const entry of latest.values()) {
      if (entry.changes.some(({ id }) => ids.has(id))) entry.stale = true;
    }
  }

  return {
    end(scope: string) {
      latest.delete(scope);
    },

    record<T>(scope: string | undefined, mutate: () => T): { result: T; change?: ChangeReceipt } {
      const before = tasks.list();
      const result = mutate();
      const changes = changedTasks(before, tasks.list());
      if (!changes.length) return { result };
      prune();
      invalidate(new Set(changes.map(({ id }) => id)));
      if (!scope) return { result };
      const change = { id: randomUUID(), summary: summarize(changes), expiresAt: now() + lifetime };
      latest.delete(scope);
      latest.set(scope, { receipt: change, changes, stale: false });
      if (latest.size > 128) latest.delete(latest.keys().next().value!);
      return { result, change };
    },

    undo(scope: string | undefined, id?: string): ChatReply {
      prune();
      const entry = scope ? latest.get(scope) : undefined;
      if (!scope || !entry || (id && entry.receipt.id !== id))
        return { reply: "没有可撤销的变更。只能撤销本次对话最近 5 分钟内的一次操作。" };
      const result = entry.stale ? "stale" : tasks.restore(entry.changes);
      latest.delete(scope);
      if (result === "duplicate") return { reply: "撤销会产生同名待办，清单没有更改。" };
      if (result === "stale") return { reply: "相关任务后来有过变更，清单没有更改。" };
      invalidate(new Set(entry.changes.map(({ id: taskId }) => taskId)));
      return { reply: "已撤销以下变更，清单已更新。\n" + entry.receipt.summary };
    },
  };
}
