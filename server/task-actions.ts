import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ChangeReceipt, ChatReply, Confirmation } from "../shared/chat.ts";
import {
  effortLabels,
  normalizeTitle,
  priorityLabels,
  taskDetails,
  type Subtask,
  type Task,
  type TaskChanges,
} from "../shared/task.ts";
import { createTaskReceipts } from "./task-receipts.ts";
import { DuplicateTaskTitleError, type TaskStore } from "./task-store.ts";

type Candidate = Extract<Confirmation, { kind: "complete" }>["candidates"][number];
type Choice =
  | { kind: "complete" | "choose_delete"; candidates: Task[] }
  | { kind: "choose_update"; candidates: Task[]; changes: TaskChanges };
type DeleteSelection = { kind: "delete"; task: Task; childId?: string };
type Pending = (Choice | DeleteSelection) & {
  scope?: string;
  expiresAt: number;
  stale?: boolean;
};

export function withChange(result: string | ChatReply, change?: ChangeReceipt): ChatReply {
  const answer = typeof result === "string" ? { reply: result } : result;
  return change ? { ...answer, change } : answer;
}

export function describeTask(task: Pick<Task, "title" | "done">) {
  return "「" + task.title + "」（" + (task.done ? "已完成" : "待办") + "）";
}

export function describeDetails(task: Task) {
  const { dueDate, priority, effort } = taskDetails(task);
  const items = [
    dueDate && "截止 " + dueDate,
    priority && "优先级 " + priorityLabels[priority],
    effort && "工作量 " + effortLabels[effort],
    task.subtasks?.length &&
      "子任务 " + task.subtasks.filter((child) => child.done).length + "/" + task.subtasks.length,
  ].filter(Boolean);
  return describeTask(task) + (items.length ? " · " + items.join(" · ") : "");
}

function candidate(task: Task): Candidate {
  return { id: task.id, title: task.title, done: task.done, dueDate: taskDetails(task).dueDate };
}

export function createTaskActions(tasks: TaskStore, now = Date.now) {
  const pending = new Map<string, Pending>();
  const receipts = createTaskReceipts(tasks, now, (ids) => {
    for (const selection of pending.values()) {
      if (
        selection.kind === "delete"
          ? ids.has(selection.task.id)
          : selection.candidates.some(({ id }) => ids.has(id))
      )
        selection.stale = true;
    }
  });

  function remember(selection: Choice | DeleteSelection, scope?: string) {
    const id = randomUUID();
    pending.set(id, { ...selection, scope, expiresAt: now() + 5 * 60_000 });
    // Bound abandoned confirmations. Old cards can be regenerated from chat.
    if (pending.size > 128) {
      const oldest = pending.keys().next().value;
      if (oldest) pending.delete(oldest);
    }
    return id;
  }

  function complete(task: Task): ChatReply {
    if (task.done) return { reply: "「" + task.title + "」已经是已完成状态。" };
    const updated = tasks.update(task.id, { done: true });
    if (updated === "pending_subtasks")
      return { reply: "请先完成「" + task.title + "」的全部子任务。" };
    if (!updated) return { reply: "这条任务已不存在。" };
    return {
      reply: "已将「" + updated.title + "」标记为已完成。",
      receipt: { taskId: updated.id, title: updated.title, from: "待办", to: "已完成" },
    };
  }

  function prepareDelete(task: Task, scope?: string, child?: Subtask): ChatReply {
    const id = remember({ kind: "delete", task, childId: child?.id }, scope);
    const pendingCount = child ? 0 : (task.subtasks?.filter((item) => !item.done).length ?? 0);
    return {
      reply: pendingCount
        ? "「" + task.title + "」还有未完成的子任务。请确认是否删除整个任务。"
        : "请确认删除「" + (child?.title ?? task.title) + "」。",
      confirmation: {
        kind: "delete",
        id,
        taskId: task.id,
        title: child?.title ?? task.title,
        pendingCount,
        childCount: child ? 0 : (task.subtasks?.length ?? 0),
        ...(child && { childId: child.id, parentTitle: task.title }),
      },
    };
  }

  function requestDelete(task: Task, scope?: string): ChatReply {
    const result = tasks.remove(task.id);
    if (result === "deleted") return { reply: "已删除「" + task.title + "」。" };
    if (result !== "requires_confirmation") return { reply: "这条任务已不存在。" };
    return prepareDelete(task, scope);
  }

  function update(task: Task, changes: TaskChanges): ChatReply {
    const updated = tasks.update(task.id, changes);
    if (!updated || updated === "pending_subtasks") return { reply: "没有更新任务，请重新核对。" };
    const title = changes.title
      ? "已将「" + task.title + "」改名为「" + updated.title + "」。"
      : "已更新" + describeDetails(updated) + "。";
    const date = changes.dueDate === null ? "已清除截止日。" : "";
    return { reply: title + date };
  }

  function getSelection(id: string, scope?: string) {
    const selection = pending.get(id);
    if (!selection || selection.scope !== scope) return undefined;
    if (selection.expiresAt <= now()) {
      pending.delete(id);
      return undefined;
    }
    return selection;
  }

  function confirm(id: string, taskId: string, scope?: string): ChatReply {
    const selection = getSelection(id, scope);
    if (!selection) return { reply: "这次确认已处理或失效，请刷新清单后再试。" };
    if (selection.kind === "delete") {
      if (selection.task.id !== taskId) return { reply: "确认与任务不匹配。" };
      pending.delete(id);
      const changed = { reply: "删除范围已变化或任务已不存在，请重新发起删除。" };
      if (selection.stale) return changed;
      if (selection.childId) {
        const current = tasks.list().find((task) => task.id === taskId);
        if (!isDeepStrictEqual(current, selection.task)) return changed;
        const removed = tasks.changeSubtask(taskId, { action: "delete", id: selection.childId });
        return removed ? { reply: "已删除子任务「" + removed.item.title + "」。" } : changed;
      }
      const result = tasks.remove(taskId, selection.task);
      return {
        reply:
          result === "deleted"
            ? "已删除「" +
              selection.task.title +
              "」" +
              (selection.task.subtasks?.length ? "及其子任务。" : "。")
            : changed.reply,
      };
    }
    const expected = selection.candidates.find((item) => item.id === taskId);
    if (!expected) return { reply: "这条任务不在本次候选中。" };
    const current = tasks.list().find((task) => task.id === taskId);
    pending.delete(id);
    if (!current || selection.stale || !isDeepStrictEqual(current, expected))
      return { reply: "候选清单已变化或任务已不存在，请重新发起该操作。" };
    try {
      if (selection.kind === "choose_update") return update(current, selection.changes);
      if (selection.kind === "choose_delete") return requestDelete(current, scope);
      return complete(current);
    } catch (error) {
      if (error instanceof DuplicateTaskTitleError) return { reply: error.message };
      throw error;
    }
  }

  function applyConfirmation(id: string, taskId: string, scope?: string) {
    const { result, change } = receipts.record(scope, () => confirm(id, taskId, scope));
    return withChange(result, change);
  }

  return {
    complete,
    requestDelete,
    prepareDelete,
    update,
    ...receipts,

    reopen(task: Task): ChatReply {
      if (!task.done) return { reply: "「" + task.title + "」已经在待办清单里。" };
      const updated = tasks.update(task.id, { done: false });
      if (!updated || updated === "pending_subtasks") return { reply: "这条任务已不存在。" };
      return {
        reply: "已将「" + updated.title + "」恢复为待办。",
        receipt: { taskId: updated.id, title: updated.title, from: "已完成", to: "待办" },
      };
    },

    propose(choice: Choice, reply: string, scope?: string): ChatReply {
      const candidates = choice.candidates.map(candidate);
      const id = remember(choice, scope);
      return { reply, confirmation: { kind: choice.kind, id, candidates } };
    },

    confirm: applyConfirmation,

    selectByText(id: string, text: string, scope: string) {
      const selection = getSelection(id, scope);
      if (!selection || selection.kind === "delete")
        return { reply: "这次选择已失效，请重新发起该操作。" };
      const reference = normalizeTitle(text);
      const unwrapped = reference.replace(/^选择(?=[「“#])/u, "").replace(/^[「“]|[」”]$/gu, "");
      const number = /^#([1-9]\d*)$/u.exec(unwrapped);
      if (number) {
        const option = selection.candidates[Number(number[1]) - 1];
        if (option) return applyConfirmation(id, option.id, scope);
      }
      const matches = selection.candidates.filter((task) =>
        [normalizeTitle(task.title), "#" + normalizeTitle(task.id)].some(
          (value) => value === reference || value === unwrapped,
        ),
      );
      if (matches.length === 1) return applyConfirmation(id, matches[0]!.id, scope);
      if (
        unwrapped.startsWith("#") ||
        tasks.list().some((task) => normalizeTitle(task.title) === unwrapped)
      ) {
        return {
          reply: "这条任务不在本次候选中，请从原候选中选择。",
          confirmation: {
            kind: selection.kind,
            id,
            candidates: selection.candidates.map(candidate),
          },
        } satisfies ChatReply;
      }
    },

    cancel(id: string, scope?: string) {
      if (getSelection(id, scope)) pending.delete(id);
    },

    endScope(scope: string) {
      receipts.end(scope);
      for (const [id, selection] of pending) {
        if (selection.scope === scope) pending.delete(id);
      }
    },
  };
}

export type TaskActions = ReturnType<typeof createTaskActions>;
