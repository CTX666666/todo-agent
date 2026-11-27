import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  createTaskSchema,
  effortLabels,
  matchesTaskFilter,
  priorityLabels,
  taskDetails,
  updateTaskSchema,
  type NewTask,
  type SubtaskEdit,
  type Task,
  type TaskChanges,
  type TaskFilter,
} from "../shared/task.ts";
import { SubtaskList } from "./SubtaskList.tsx";

export interface TaskPanelState {
  snapshot?: { list: Task[]; today: string };
  loading: boolean;
  failed: boolean;
}

type UpdateTask = (id: string, changes: TaskChanges) => Promise<void>;
type UpdateSubtask = (id: string, change: SubtaskEdit) => Promise<void>;
type DeleteTask = (id: string, childId?: string) => void;
type CreateTask = (fields: NewTask) => Promise<Task>;

const quickFilters = [
  { id: "all", label: "全部", query: {} },
  { id: "pending", label: "待办", query: { status: "pending" } },
  { id: "today", label: "今日到期", query: { due: "today" } },
  { id: "overdue", label: "已逾期", query: { due: "overdue" } },
  { id: "urgent", label: "紧急", query: { priority: "high" } },
] as const satisfies readonly { id: string; label: string; query: TaskFilter }[];

function TaskEditor(
  props: {
    busy: boolean;
    onClose: () => void;
  } & ({ task: Task; onUpdate: UpdateTask } | { onCreate: (fields: NewTask) => Promise<void> }),
) {
  const { busy, onClose } = props;
  const task = "task" in props ? props.task : undefined;
  const { dueDate, priority, effort } = task ? taskDetails(task) : {};
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const title = String(fields.get("title") ?? "").trim();
    const date = fields.get("dueDate") || undefined;
    const nextPriority = fields.get("priority") || undefined;
    const nextEffort = fields.get("effort") || undefined;
    setError("");
    try {
      if ("onCreate" in props) {
        const input = createTaskSchema.safeParse({
          title,
          dueDate: date,
          priority: nextPriority,
          effort: nextEffort,
        });
        if (!input.success) {
          setError("请输入任务名称，并核对已填写的日期或选项。");
          return;
        }
        await props.onCreate(input.data);
      } else {
        const changes = {
          ...(title !== props.task.title && { title }),
          ...(date !== dueDate && { dueDate: date ?? null }),
          ...(nextPriority !== priority && { priority: nextPriority ?? null }),
          ...(nextEffort !== effort && { effort: nextEffort ?? null }),
        };
        if (Object.keys(changes).length) {
          const input = updateTaskSchema.safeParse(changes);
          if (!input.success) {
            setError("请输入任务名称，并核对已填写的日期或选项。");
            return;
          }
          await props.onUpdate(props.task.id, input.data);
        }
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
    }
  }

  return (
    <form
      className="task-editor"
      aria-label={task ? "编辑任务" : "新增任务"}
      onSubmit={save}
      onChange={() => setError("")}
    >
      <label>
        任务名称
        <input name="title" defaultValue={task?.title} required maxLength={200} autoFocus />
      </label>
      <label>
        截止日期（选填）
        <input name="dueDate" type="date" defaultValue={dueDate} />
      </label>
      <div className="task-editor-fields">
        <label>
          优先级
          <select name="priority" defaultValue={priority ?? ""}>
            <option value="">未设置</option>
            {Object.entries(priorityLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          工作量
          <select name="effort" defaultValue={effort ?? ""}>
            <option value="">未设置</option>
            {Object.entries(effortLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="task-controls">
        <button className="secondary" type="button" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button className="task-save" disabled={busy}>
          {task ? "保存" : "添加"}
        </button>
      </div>
    </form>
  );
}

function TaskItem({
  task,
  today,
  busy,
  onUpdate,
  onSubtaskChange,
  onDelete,
  editing,
  onEdit,
}: {
  task: Task;
  today: string;
  busy: boolean;
  onUpdate: UpdateTask;
  onSubtaskChange: UpdateSubtask;
  onDelete: DeleteTask;
  editing?: Task;
  onEdit: (task?: Task) => void;
}) {
  const [error, setError] = useState("");
  const { dueDate, priority, effort } = taskDetails(task);
  const children = task.subtasks ?? [];
  const dueStatus =
    !task.done && dueDate
      ? dueDate === today
        ? "今天到期"
        : dueDate < today
          ? "已逾期"
          : undefined
      : undefined;

  async function setCompleted(completed: boolean) {
    setError("");
    try {
      await onUpdate(task.id, { done: completed });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法更新任务状态，请重试。");
    }
  }

  return (
    <li className="task-item" data-task-id={task.id}>
      <div className="task-title">
        <button
          type="button"
          className={task.done ? "task-dot finished" : "task-dot"}
          role="checkbox"
          aria-checked={task.done}
          aria-label={"完成「" + task.title + "」"}
          disabled={busy || !!editing}
          onClick={() => setCompleted(!task.done)}
        >
          <span aria-hidden="true">{task.done ? "✓" : ""}</span>
        </button>
        <div className="task-heading">
          <strong>{task.title}</strong>
          {!editing && (
            <>
              {" "}
              <button
                type="button"
                className="task-link"
                disabled={busy}
                onClick={() => onEdit(task)}
              >
                编辑
              </button>
              {task.done && (
                <>
                  {" "}
                  <button
                    type="button"
                    className="task-link"
                    disabled={busy}
                    onClick={() => setCompleted(false)}
                  >
                    恢复待办
                  </button>
                </>
              )}{" "}
              <button
                type="button"
                className="task-link task-delete"
                aria-label={"删除「" + task.title + "」"}
                disabled={busy}
                onClick={() => onDelete(task.id)}
              >
                删除
              </button>
            </>
          )}
        </div>
      </div>
      {(dueDate || priority || effort) && (
        <ul className="task-tags" aria-label="任务属性">
          {dueDate && (
            <li className={dueStatus ? "due" : undefined}>
              {dueStatus ?? "截止"} <time dateTime={dueDate}>{dueDate}</time>
            </li>
          )}
          {priority && <li data-level={priority}>优先级 {priorityLabels[priority]}</li>}
          {effort && <li data-level={effort}>工作量 {effortLabels[effort]}</li>}
        </ul>
      )}
      <SubtaskList
        children={children}
        busy={busy}
        onChange={(change) => onSubtaskChange(task.id, change)}
        onDelete={(id) => onDelete(task.id, id)}
      />
      {editing && (
        <TaskEditor task={editing} busy={busy} onUpdate={onUpdate} onClose={() => onEdit()} />
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

export function TaskPanel({
  state,
  busy,
  onRefresh,
  onUpdate,
  onSubtaskChange,
  onDelete,
  onCreate,
  notice,
  deletionError,
  recentCreatedId,
  undoableId,
  onUndo,
}: {
  state: TaskPanelState;
  busy: boolean;
  onRefresh: () => void;
  onUpdate: UpdateTask;
  onSubtaskChange: UpdateSubtask;
  onDelete: DeleteTask;
  onCreate: CreateTask;
  notice: string;
  deletionError: string;
  recentCreatedId?: string;
  undoableId?: string;
  onUndo: (id: string) => void;
}) {
  const [editing, setEditing] = useState<Task>();
  const [creating, setCreating] = useState(false);
  const [revealId, setRevealId] = useState<string>();
  const aside = useRef<HTMLElement>(null);
  const [filterId, setFilterId] = useState<(typeof quickFilters)[number]["id"]>("all");
  const { snapshot, loading, failed } = state;
  const filter: TaskFilter = quickFilters.find(({ id }) => id === filterId)?.query ?? {};
  const visibleTasks =
    snapshot?.list.filter((task) => matchesTaskFilter(task, filter, snapshot.today)) ?? [];
  const editingVisibleTask = visibleTasks.some((task) => task.id === editing?.id);
  const hiddenNewTask =
    notice &&
    recentCreatedId &&
    snapshot?.list.some((task) => task.id === recentCreatedId) &&
    !visibleTasks.some((task) => task.id === recentCreatedId);
  useEffect(() => {
    if (!revealId) return;
    const item = aside.current?.querySelector('[data-task-id="' + CSS.escape(revealId) + '"]');
    item?.scrollIntoView({ block: "nearest" });
    item?.querySelector("button")?.focus({ preventScroll: true });
    setRevealId(undefined);
  }, [revealId]);
  const groups = [
    { title: "待办", done: false },
    { title: "已完成", done: true },
  ]
    .filter(({ done }) => !done || (!filter.due && filter.status !== "pending"))
    .map(({ title, done }) => ({
      title,
      items: visibleTasks.filter((task) => task.done === done),
    }));
  return (
    <aside ref={aside} className="tasks-panel" aria-labelledby="task-panel-heading">
      <div className="panel-heading">
        <div>
          <h2 id="task-panel-heading" tabIndex={-1}>
            任务清单
          </h2>
          {snapshot && (
            <time dateTime={snapshot.today} className="panel-date">
              {snapshot.today}
            </time>
          )}
        </div>
        <div className="panel-actions">
          <button
            type="button"
            className="task-save"
            disabled={busy || creating || editingVisibleTask}
            onClick={() => setCreating(true)}
          >
            新增任务
          </button>
          <button type="button" className="secondary" disabled={loading} onClick={onRefresh}>
            刷新
          </button>
        </div>
      </div>
      {creating && (
        <TaskEditor
          busy={busy}
          onClose={() => setCreating(false)}
          onCreate={async (fields) => {
            await onCreate(fields);
          }}
        />
      )}
      {notice && (
        <div className="panel-receipt">
          <p role="status">{notice}</p>
          {hiddenNewTask && (
            <button
              type="button"
              className="task-link"
              disabled={busy || editingVisibleTask}
              onClick={() => {
                setFilterId("all");
                setRevealId(recentCreatedId);
              }}
            >
              查看
            </button>
          )}
          {undoableId && (
            <button
              type="button"
              className="task-link"
              disabled={busy}
              onClick={() => onUndo(undoableId)}
            >
              撤销
            </button>
          )}
        </div>
      )}
      {deletionError && (
        <p className="panel-message error" role="alert">
          {deletionError}
        </p>
      )}
      <div className="task-filters" role="group" aria-label="筛选任务">
        {quickFilters.map(({ id, label }) => (
          <button
            type="button"
            key={id}
            aria-pressed={filterId === id}
            disabled={editingVisibleTask}
            onClick={() => setFilterId(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {loading && !snapshot && (
        <p className="panel-message" role="status">
          正在读取清单…
        </p>
      )}
      {failed && (
        <p className="panel-message error" role="alert">
          {snapshot ? "刷新失败，正在显示上一次的清单。" : "无法读取清单，请刷新重试。"}
        </p>
      )}
      {snapshot && snapshot.list.length === 0 && (
        <p className="panel-message">清单为空。点击「新增任务」或在聊天里记录一条。</p>
      )}
      {snapshot && snapshot.list.length > 0 && visibleTasks.length === 0 && (
        <p className="panel-message" role="status">
          没有符合此筛选条件的任务。
        </p>
      )}
      {snapshot &&
        visibleTasks.length > 0 &&
        groups.map(({ title, items }) => (
          <section className="task-group" key={title} aria-label={title}>
            <h3>
              {title} <span>{items.length}</span>
            </h3>
            {items.length === 0 ? (
              <p className="panel-message">暂无{title === "待办" ? "待办任务" : "已完成任务"}</p>
            ) : (
              <ul>
                {items.map((task) => (
                  <TaskItem
                    key={task.id}
                    task={task}
                    today={snapshot.today}
                    busy={busy}
                    onUpdate={onUpdate}
                    onSubtaskChange={onSubtaskChange}
                    onDelete={onDelete}
                    editing={editing?.id === task.id ? editing : undefined}
                    onEdit={(item) => {
                      if (!creating) setEditing(item);
                    }}
                  />
                ))}
              </ul>
            )}
          </section>
        ))}
    </aside>
  );
}
