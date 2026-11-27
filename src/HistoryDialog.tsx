import { useEffect, useRef, useState } from "react";
import {
  deleteHistory,
  listHistory,
  watchHistoryDeletion,
  type LocalConversation,
} from "./local-history.ts";

const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

function conversationTitle(conversation: LocalConversation) {
  return conversation.messages.find((message) => message.role === "user")?.content ?? "对话记录";
}

export function HistoryDialog({
  day,
  visibleId,
  onClose,
  onDelete,
}: {
  day: string;
  visibleId?: string;
  onClose: () => void;
  onDelete: (id?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [conversations, setConversations] = useState<LocalConversation[]>();
  const [selected, setSelected] = useState<LocalConversation>();
  const [removal, setRemoval] = useState<{ id?: string; title?: string }>();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const modal = dialog.current;
    if (modal && !modal.open) modal.showModal();
    let mounted = true;
    void listHistory(day, visibleId).then(
      (records) => {
        if (mounted) setConversations(records);
      },
      () => {
        if (mounted) setError("无法读取本机历史。");
      },
    );
    const stopWatching = watchHistoryDeletion((id) => {
      setConversations((records) => (id ? records?.filter((record) => record.id !== id) : []));
      setSelected((record) => (!id || record?.id === id ? undefined : record));
      setRemoval((request) => (!id || request?.id === id ? undefined : request));
    });
    return () => {
      mounted = false;
      stopWatching();
    };
  }, [day, visibleId]);

  function askRemoval(conversation?: LocalConversation) {
    setError("");
    setRemoval(conversation ? { id: conversation.id, title: conversationTitle(conversation) } : {});
  }

  async function remove() {
    if (!removal || deleting) return;
    const { id } = removal;
    setDeleting(true);
    setError("");
    try {
      await deleteHistory(id);
      setConversations((records) => (id ? records?.filter((record) => record.id !== id) : []));
      if (!id || selected?.id === id) setSelected(undefined);
      setRemoval(undefined);
      onDelete(id);
    } catch {
      setError("无法删除本机历史，请重试。");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="history-dialog"
      aria-labelledby="history-title"
      onClose={onClose}
      onCancel={(event) => {
        if (deleting) event.preventDefault();
        else if (removal) {
          event.preventDefault();
          setRemoval(undefined);
        }
      }}
    >
      <div className="history-heading">
        <h2 id="history-title">{selected ? "查看历史对话" : "历史对话"}</h2>
        <button
          type="button"
          className="secondary"
          autoFocus
          disabled={deleting}
          onClick={() => dialog.current?.close()}
        >
          关闭
        </button>
      </div>
      <p className="history-privacy">这里显示已结束的对话。记录仅保存在当前浏览器。</p>
      {error && (
        <p className="history-error error" role="alert">
          {error}
        </p>
      )}
      {removal ? (
        <div className="history-confirm">
          <p>
            {removal.id
              ? "删除历史对话「" + removal.title + "」？"
              : "清空当前浏览器里的全部历史对话？"}
          </p>
          <div className="dialog-actions">
            <button
              type="button"
              className="secondary"
              autoFocus
              disabled={deleting}
              onClick={() => setRemoval(undefined)}
            >
              取消
            </button>
            <button type="button" className="danger" disabled={deleting} onClick={remove}>
              {removal.id ? "确认删除" : "确认清空"}
            </button>
          </div>
        </div>
      ) : selected ? (
        <>
          <div className="history-transcript" aria-label="历史消息">
            {selected.messages.map((message, index) => (
              <div className={"message " + message.role} key={index}>
                <small>{message.role === "user" ? "你" : "小明智能体"}</small>
                <div>{message.content}</div>
              </div>
            ))}
          </div>
          <div className="history-footer">
            <button type="button" className="secondary" onClick={() => setSelected(undefined)}>
              返回列表
            </button>
            <button
              type="button"
              className="task-link task-delete"
              onClick={() => askRemoval(selected)}
            >
              删除此对话
            </button>
          </div>
        </>
      ) : conversations?.length ? (
        <>
          <ul className="history-list">
            {conversations.map((conversation) => (
              <li key={conversation.id}>
                <button
                  type="button"
                  className="history-open"
                  onClick={() => setSelected(conversation)}
                >
                  <strong>{conversationTitle(conversation)}</strong>
                  <time dateTime={new Date(conversation.updatedAt).toISOString()}>
                    {timeFormat.format(conversation.updatedAt)}
                  </time>
                </button>
                <button
                  type="button"
                  className="task-link task-delete"
                  aria-label={"删除历史对话「" + conversationTitle(conversation) + "」"}
                  onClick={() => askRemoval(conversation)}
                >
                  删除
                </button>
              </li>
            ))}
          </ul>
          <div className="history-footer">
            <button type="button" className="task-link" onClick={() => askRemoval()}>
              清空历史
            </button>
          </div>
        </>
      ) : !error ? (
        <p className="history-empty" role="status">
          {conversations ? "还没有历史对话。" : "正在读取本机历史…"}
        </p>
      ) : null}
    </dialog>
  );
}
