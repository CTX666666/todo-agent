import { useState, type FormEvent } from "react";
import { titleSchema, type Subtask, type SubtaskEdit } from "../shared/task.ts";

type Editor = { action: "add" } | { action: "edit"; child: Subtask };

export function SubtaskList({
  children,
  busy,
  onChange,
  onDelete,
}: {
  children: Subtask[];
  busy: boolean;
  onChange: (change: SubtaskEdit) => Promise<void>;
  onDelete: (id: string) => void;
}) {
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState("");
  const completed = children.filter((child) => child.done).length;

  function open(next?: Editor) {
    setError("");
    setEditor(next);
  }

  async function run(change: SubtaskEdit) {
    setError("");
    try {
      await onChange(change);
      setEditor(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法更新子任务，请重试。");
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || busy) return;
    const title = titleSchema.safeParse(new FormData(event.currentTarget).get("title"));
    if (!title.success) {
      setError("请输入子任务名称。");
      return;
    }
    void run(
      editor.action === "add"
        ? { action: "add", title: title.data }
        : { action: "update", id: editor.child.id, changes: { title: title.data } },
    );
  }

  return (
    <details className="subtask-details">
      <summary>
        {children.length ? "子任务 " + completed + "/" + children.length : "子任务"}
      </summary>
      {children.length > 0 && (
        <ul>
          {children.map((child) => (
            <li className="subtask-item" key={child.id} data-subtask-id={child.id}>
              <button
                type="button"
                className={child.done ? "task-dot finished" : "task-dot"}
                role="checkbox"
                aria-label={"完成子任务「" + child.title + "」"}
                aria-checked={child.done}
                disabled={busy || !!editor}
                onClick={() =>
                  run({ action: "update", id: child.id, changes: { done: !child.done } })
                }
              >
                <span aria-hidden="true">{child.done ? "✓" : ""}</span>
              </button>
              <div className="task-heading">
                <span>{child.title}</span>{" "}
                <button
                  type="button"
                  className="task-link"
                  disabled={busy || !!editor}
                  onClick={() => open({ action: "edit", child })}
                >
                  编辑
                </button>{" "}
                <button
                  type="button"
                  className="task-link task-delete"
                  aria-label={"删除子任务「" + child.title + "」"}
                  disabled={busy || !!editor}
                  onClick={() => onDelete(child.id)}
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {!editor ? (
        <button
          type="button"
          className="task-link"
          disabled={busy}
          onClick={() => open({ action: "add" })}
        >
          添加子任务
        </button>
      ) : (
        <form
          className="subtask-editor task-editor"
          aria-label={editor.action === "add" ? "添加子任务" : "编辑子任务"}
          onSubmit={save}
          onChange={() => setError("")}
        >
          <label>
            子任务名称
            <input
              autoFocus
              name="title"
              defaultValue={editor.action === "edit" ? editor.child.title : ""}
              maxLength={200}
              required
            />
          </label>
          <div className="task-controls">
            <button type="button" className="secondary" disabled={busy} onClick={() => open()}>
              取消
            </button>
            <button className="task-save" disabled={busy}>
              保存
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </details>
  );
}
