import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  normalizeTitle,
  taskListSchema,
  type NewTask,
  type Subtask,
  type SubtaskChange,
  type Task,
  type TaskChanges,
} from "../shared/task.ts";

export class DuplicateTaskTitleError extends Error {
  constructor(task: Pick<Task, "title" | "done">, child = false) {
    super(
      child
        ? "这个父任务下已经有子任务「" + task.title + "」。"
        : task.done
          ? "「" + task.title + "」已在已完成清单里，可以直接恢复待办。"
          : "「" + task.title + "」已在待办清单里。",
    );
  }
}

export interface TaskStore {
  list(): Task[];
  create(input: string | NewTask): Task;
  createMany(inputs: NewTask[]): Task[];
  update(id: string, changes: TaskChanges): Task | "pending_subtasks" | undefined;
  remove(id: string, confirmed?: Task): "deleted" | "missing" | "requires_confirmation" | "stale";
  changeSubtask(
    parentId: string,
    change: SubtaskChange,
  ): { parent: Task; item: Subtask } | undefined;
  restore(changes: TaskSnapshotChange[]): "restored" | "stale" | "duplicate";
}

export interface TaskSnapshotChange {
  id: string;
  before?: Task;
  after?: Task;
  index: number;
}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    return taskListSchema.parse(JSON.parse(readFileSync(filename, "utf8")));
  }

  // All state transitions use one synchronous read and one atomic replacement.
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  function createMany(inputs: NewTask[]) {
    const tasks = list();
    const byName = new Map(tasks.map((task) => [normalizeTitle(task.title), task]));
    const added = inputs.map((fields) => {
      const name = normalizeTitle(fields.title);
      const existing = byName.get(name);
      if (existing) throw new DuplicateTaskTitleError(existing);
      const task = { ...fields, id: randomUUID(), done: false };
      byName.set(name, task);
      return task;
    });
    save([...tasks, ...added]);
    return added;
  }

  const original = list();
  const groups = new Map<string, Task[]>();
  for (const task of original) {
    const name = normalizeTitle(task.title);
    const group = groups.get(name);
    if (group) group.push(task);
    else groups.set(name, [task]);
  }
  if (groups.size !== original.length) {
    const occupied = new Set(groups.keys());
    const cleaned = [...groups.values()].flatMap((group) => {
      const variants: Array<{ task: Task; details: Record<string, unknown> }> = [];
      for (const task of group) {
        const { id: _id, title: _title, done, ...details } = task;
        const equivalent = variants.find((variant) => isDeepStrictEqual(variant.details, details));
        if (!equivalent) variants.push({ task, details });
        else if (equivalent.task.done && !done) equivalent.task = task;
      }
      let number = 2;
      return variants.map(({ task }, index) => {
        if (index === 0) return task;
        let title: string;
        do {
          const suffix = "（历史 " + number++ + "）";
          title = task.title.slice(0, 200 - suffix.length) + suffix;
        } while (occupied.has(normalizeTitle(title)));
        occupied.add(normalizeTitle(title));
        return { ...task, title };
      });
    });
    // Keep the source file intact in a local backup before changing existing records.
    copyFileSync(filename, filename + ".before-dedup-" + randomUUID() + ".bak");
    save(cleaned);
  }

  return {
    list,

    restore(changes) {
      const current = list();
      const byId = new Map(current.map((task) => [task.id, task]));
      if (changes.some(({ id, after }) => !isDeepStrictEqual(byId.get(id), after))) {
        return "stale";
      }
      const removed = new Set(changes.filter(({ before }) => !before).map(({ id }) => id));
      const replacements = new Map(changes.map(({ id, before }) => [id, before]));
      const restored = current
        .filter(({ id }) => !removed.has(id))
        .map((task) => replacements.get(task.id) ?? task);
      for (const { before, after, index } of changes) {
        if (before && !after) restored.splice(index, 0, before);
      }
      if (new Set(restored.map(({ title }) => normalizeTitle(title))).size !== restored.length) {
        return "duplicate";
      }
      save(restored);
      return "restored";
    },

    create(input) {
      const fields = typeof input === "string" ? { title: input } : input;
      return createMany([fields])[0]!;
    },
    createMany,

    update(id, changes) {
      const tasks = list();
      const index = tasks.findIndex((item) => item.id === id);
      const task = tasks[index];
      if (!task) return undefined;
      if (changes.title !== undefined) {
        const name = normalizeTitle(changes.title);
        const existing = tasks.find(
          (item) => item.id !== id && normalizeTitle(item.title) === name,
        );
        if (existing) throw new DuplicateTaskTitleError(existing);
      }
      if (changes.done === true && task.subtasks?.some((child) => !child.done)) {
        return "pending_subtasks";
      }
      const next = { ...task, ...changes };
      if (changes.dueDate === null && task.dueDate === undefined) delete next.dueDate;
      if (changes.priority === null) delete next.priority;
      if (changes.effort === null) delete next.effort;
      if (isDeepStrictEqual(task, next)) return task;
      tasks[index] = next;
      save(tasks);
      return next;
    },

    remove(id, confirmed) {
      const tasks = list();
      const task = tasks.find((item) => item.id === id);
      if (!task) return "missing";
      if (confirmed && JSON.stringify(confirmed) !== JSON.stringify(task)) return "stale";
      if (!confirmed && task.subtasks?.some((child) => !child.done)) return "requires_confirmation";
      save(tasks.filter((item) => item.id !== id));
      return "deleted";
    },

    changeSubtask(parentId, change) {
      const tasks = list();
      const parent = tasks.find((item) => item.id === parentId);
      if (!parent) return undefined;
      const children = parent.subtasks ?? [];
      const item =
        change.action === "add"
          ? { id: randomUUID(), title: change.title, done: false }
          : children.find((child) => child.id === change.id);
      if (!item) return undefined;
      const title =
        change.action === "add"
          ? change.title
          : change.action === "update"
            ? change.changes.title
            : undefined;
      if (title !== undefined) {
        const name = normalizeTitle(title);
        const duplicate = children.find(
          (child) => child.id !== item.id && normalizeTitle(child.title) === name,
        );
        if (duplicate) throw new DuplicateTaskTitleError(duplicate, true);
      }
      if (change.action === "add") {
        parent.subtasks = [...children, item];
        parent.done = false;
      } else if (change.action === "delete") {
        parent.subtasks = children.filter((child) => child.id !== item.id);
      } else {
        if (
          isDeepStrictEqual(item, { ...item, ...change.changes }) &&
          !(change.changes.done === false && parent.done)
        )
          return { parent, item };
        Object.assign(item, change.changes);
        if (change.changes.done === false) parent.done = false;
      }
      save(tasks);
      return { parent, item };
    },
  };
}
