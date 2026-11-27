import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ChangeReceipt, ChatMessage, ChatReply, Confirmation } from "../shared/chat.ts";
import {
  localDate,
  type NewTask,
  type SubtaskEdit,
  type Task,
  type TaskChanges,
} from "../shared/task.ts";
import {
  cancelConfirmation,
  confirmTask,
  createTask,
  endTaskScope,
  prepareDeletion,
  requestReply,
  requestTasks,
  updateSubtask,
  updateTask,
  undoChange,
} from "./chat-client.ts";
import { ChatHistory, type DisplayMessage } from "./ChatHistory.tsx";
import { HistoryDialog } from "./HistoryDialog.tsx";
import {
  appendConversation,
  currentConversation,
  endConversation,
  watchHistoryDeletion,
} from "./local-history.ts";
import { TaskPanel, type TaskPanelState } from "./TaskPanel.tsx";

type Deletion = Extract<Confirmation, { kind: "delete" }> & { source: "chat" | "panel" };

function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  return event.key === "Enter" && !event.shiftKey && !composing;
}

function assistant(answer: ChatReply): DisplayMessage {
  return {
    role: "assistant",
    content: answer.reply,
    confirmation: answer.confirmation,
    receipt: answer.receipt,
    change: answer.change,
  };
}

export default function App() {
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<TaskPanelState>({ loading: true, failed: false });
  const [deletion, setDeletion] = useState<Deletion>();
  const [latest, setLatest] = useState<ChangeReceipt & { source: "chat" | "panel" }>();
  const [panelNotice, setPanelNotice] = useState("");
  const [panelDeletionError, setPanelDeletionError] = useState("");
  const [recentCreatedId, setRecentCreatedId] = useState<string>();
  const [showHistory, setShowHistory] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [loadingConversation, setLoadingConversation] = useState(true);
  const [conversationDay, setConversationDay] = useState(() => localDate(new Date()));
  const dayRef = useRef(conversationDay);
  const historyId = useRef<string | undefined>(undefined);
  const endedId = useRef<string | undefined>(undefined);
  const conversationVersion = useRef(0);
  const operationScope = useRef<string | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const panelDeleteTrigger = useRef<HTMLElement | null>(null);
  const activeRead = useRef<AbortController | undefined>(undefined);
  const busy = useRef(false);
  const scope = () => (operationScope.current ??= crypto.randomUUID());

  useEffect(() => {
    if (!latest) return;
    const timer = window.setTimeout(
      () => setLatest(undefined),
      Math.max(0, latest.expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [latest]);

  const refresh = useCallback(async () => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    setPanel((state) => ({ ...state, loading: true, failed: false }));
    try {
      const snapshot = await requestTasks(controller.signal);
      if (!controller.signal.aborted) setPanel({ snapshot, loading: false, failed: false });
    } catch {
      if (!controller.signal.aborted)
        setPanel((state) => ({ ...state, loading: false, failed: true }));
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => activeRead.current?.abort();
  }, [conversationDay, refresh]);

  useEffect(() => {
    const modal = dialog.current;
    if (deletion && !modal?.open) modal?.showModal();
    if (!deletion && modal?.open) {
      modal.close();
      const trigger = panelDeleteTrigger.current;
      panelDeleteTrigger.current = null;
      if (trigger) {
        (trigger.isConnected ? trigger : document.getElementById("task-panel-heading"))?.focus();
      } else {
        input.current?.focus();
      }
    }
  }, [deletion]);

  function begin() {
    busy.current = true;
    setPending(true);
    setError("");
  }

  function finish(focusComposer = true) {
    busy.current = false;
    setPending(false);
    reconcileConversation();
    void refresh();
    if (focusComposer) {
      requestAnimationFrame(() => {
        if (!dialog.current?.open) input.current?.focus();
      });
    }
  }

  async function remember(next: DisplayMessage[], additions: DisplayMessage[], version: number) {
    const id = historyId.current;
    if (!id || conversationVersion.current !== version) return next;
    try {
      const record = await appendConversation(
        id,
        additions.map(({ role, content, change }) => ({
          role,
          content: change ? content + "\n变更记录 · " + change.summary : content,
        })),
      );
      if (conversationVersion.current === version) {
        if (!record) resetConversation();
        else {
          setHistoryError(false);
          if (record.messages.length !== next.length) {
            return [...record.messages.slice(0, -additions.length), ...additions];
          }
        }
      }
    } catch {
      if (conversationVersion.current === version) setHistoryError(true);
    }
    return next;
  }

  const resetConversation = useCallback((day = localDate(new Date()), keepDraft = false) => {
    conversationVersion.current++;
    if (operationScope.current) void endTaskScope(operationScope.current).catch(() => {});
    operationScope.current = undefined;
    historyId.current = undefined;
    dayRef.current = day;
    setConversationDay(day);
    setMessages([]);
    if (!keepDraft) setDraft("");
    setError("");
    setDeletion(undefined);
    setLatest(undefined);
    setPanelNotice("");
    setPanelDeletionError("");
    setRecentCreatedId(undefined);
    setHistoryError(false);
  }, []);

  const rotateDay = useCallback(() => {
    const today = localDate(new Date());
    if (today !== dayRef.current && !busy.current) resetConversation(today, true);
  }, [resetConversation]);

  useEffect(() => {
    let mounted = true;
    const version = conversationVersion.current;
    const today = dayRef.current;
    void currentConversation(today)
      .then(
        (record) => {
          if (
            mounted &&
            record &&
            record.id !== endedId.current &&
            version === conversationVersion.current &&
            today === dayRef.current
          ) {
            historyId.current = record.id;
            setMessages(record.messages);
          }
        },
        () => {},
      )
      .finally(() => {
        if (mounted) setLoadingConversation(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    let timer: number;
    function checkDate() {
      window.clearTimeout(timer);
      rotateDay();
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(checkDate, midnight.getTime() - Date.now());
    }
    checkDate();
    window.addEventListener("focus", checkDate);
    document.addEventListener("visibilitychange", checkDate);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkDate);
      document.removeEventListener("visibilitychange", checkDate);
    };
  }, [rotateDay]);

  const forgetActiveConversation = useCallback(
    (id?: string) => {
      if (id && historyId.current === id) resetConversation();
    },
    [resetConversation],
  );

  const noteEndedConversation = useCallback(
    (id: string) => {
      endedId.current = id;
      if (historyId.current === id && !busy.current) resetConversation(undefined, true);
    },
    [resetConversation],
  );

  useEffect(
    () => watchHistoryDeletion(forgetActiveConversation, noteEndedConversation),
    [forgetActiveConversation, noteEndedConversation],
  );

  function reconcileConversation() {
    if (historyId.current && historyId.current === endedId.current) {
      resetConversation(undefined, true);
    } else {
      rotateDay();
    }
  }

  async function startConversation() {
    if (busy.current || deletion || loadingConversation) return;
    const id = historyId.current;
    if (!id) {
      resetConversation();
      input.current?.focus();
      return;
    }
    begin();
    try {
      await endConversation(id);
      resetConversation();
    } catch {
      setError("暂时无法将当前对话存入本机历史，请重试。");
    } finally {
      finish();
    }
  }

  async function send(text: string) {
    const content = text.trim();
    if (!content || busy.current || deletion || loadingConversation) return;
    const today = localDate(new Date());
    let previous = messages;
    if (today !== dayRef.current) {
      resetConversation(today, true);
      previous = [];
    }
    const version = conversationVersion.current;
    setDraft("");
    begin();
    try {
      try {
        const stored = await currentConversation(today, true);
        if (conversationVersion.current !== version) return;
        if (stored) {
          if (historyId.current !== stored.id || previous.length < stored.messages.length) {
            previous = stored.messages;
          }
          historyId.current = stored.id;
        }
      } catch {
        if (conversationVersion.current !== version) return;
        setHistoryError(true);
      }
      const user: DisplayMessage = { role: "user", content };
      const outgoing = [...previous, user];
      setMessages(outgoing);
      const history: ChatMessage[] = outgoing.map(({ role, content }) => ({ role, content }));
      const selection = previous.findLast(
        (message) => message.confirmation && message.confirmation.kind !== "delete",
      )?.confirmation;
      const answer = await requestReply(history, scope(), selection?.id);
      const additions = [user, assistant(answer)];
      const next = await remember(
        [
          ...previous.map((message) =>
            message.confirmation ? { ...message, confirmation: undefined } : message,
          ),
          ...additions,
        ],
        additions,
        version,
      );
      if (conversationVersion.current !== version) return;
      setMessages(next);
      acceptReply(answer);
    } catch (cause) {
      if (conversationVersion.current !== version) return;
      setMessages(previous);
      setDraft(text);
      setError(
        cause instanceof Error ? "未收到回复：" + cause.message : "未收到回复，请核对清单。",
      );
    } finally {
      finish();
    }
  }

  function acceptReply(answer: ChatReply) {
    setDeletion(
      answer.confirmation?.kind === "delete"
        ? { ...answer.confirmation, source: "chat" }
        : undefined,
    );
    if (answer.undoProcessed) {
      setLatest(undefined);
      setPanelNotice("");
    }
    if (answer.change) {
      setLatest({ ...answer.change, source: "chat" });
      setPanelNotice("");
    }
    if (answer.undoProcessed || answer.change) setRecentCreatedId(undefined);
  }

  async function applyConfirmation(id: string, taskId: string, title: string) {
    if (busy.current) return;
    const version = conversationVersion.current;
    const panelDeletion = deletion?.source === "panel" ? deletion : undefined;
    begin();
    try {
      const answer = await confirmTask(id, taskId, scope());
      if (conversationVersion.current !== version) return;
      if (panelDeletion) {
        setDeletion(undefined);
        if (!answer.change) {
          setPanelDeletionError(answer.reply);
          return;
        }
        setLatest({ ...answer.change, source: "panel" });
        setPanelNotice(answer.change.summary);
        setRecentCreatedId(undefined);
        setPanel((state) => {
          if (!state.snapshot) return state;
          const list = panelDeletion.childId
            ? state.snapshot.list.map((task) =>
                task.id === taskId
                  ? {
                      ...task,
                      subtasks: task.subtasks?.filter(
                        (child) => child.id !== panelDeletion.childId,
                      ),
                    }
                  : task,
              )
            : state.snapshot.list.filter((task) => task.id !== taskId);
          return { ...state, snapshot: { ...state.snapshot, list } };
        });
        return;
      }
      const additions: DisplayMessage[] = [
        { role: "user", content: deletion ? "确认删除「" + title + "」" : "选择「" + title + "」" },
        assistant(answer),
      ];
      const previous = messages.map((message) =>
        message.confirmation?.id === id ? { ...message, confirmation: undefined } : message,
      );
      const next = await remember([...previous, ...additions], additions, version);
      if (conversationVersion.current !== version) return;
      setMessages(next);
      acceptReply(answer);
    } catch (cause) {
      if (conversationVersion.current !== version) return;
      setError(cause instanceof Error ? cause.message : "未收到确认结果，请核对清单。");
    } finally {
      finish(!panelDeletion);
    }
  }

  async function dismissDeletion() {
    if (!deletion || busy.current) return;
    const version = conversationVersion.current;
    begin();
    try {
      await cancelConfirmation(deletion.id, scope());
      if (conversationVersion.current !== version) return;
      if (deletion.source === "panel") {
        setDeletion(undefined);
        return;
      }
      const additions: DisplayMessage[] = [{ role: "assistant", content: "已取消这次删除。" }];
      const previous = messages.map((message) =>
        message.confirmation?.id === deletion.id
          ? { ...message, confirmation: undefined }
          : message,
      );
      const next = await remember([...previous, ...additions], additions, version);
      if (conversationVersion.current !== version) return;
      setMessages(next);
      setDeletion(undefined);
    } catch (cause) {
      if (conversationVersion.current !== version) return;
      setError(cause instanceof Error ? cause.message : "无法取消确认，请重试。");
    } finally {
      finish(deletion.source === "chat");
    }
  }

  async function updatePanelTask(
    mutation: () => Promise<{ task: Task; change?: ChangeReceipt }>,
    creating = false,
  ) {
    if (busy.current || deletion) throw new Error("请等当前操作完成后重试。");
    begin();
    const version = conversationVersion.current;
    try {
      const { task, change } = await mutation();
      if (change && conversationVersion.current === version) {
        setLatest({ ...change, source: "panel" });
        setPanelNotice(change.summary);
        setRecentCreatedId(creating ? task.id : undefined);
      }
      setPanel((state) => {
        if (!state.snapshot) return state;
        const list = state.snapshot.list.some(({ id }) => id === task.id)
          ? state.snapshot.list.map((item) => (item.id === task.id ? task : item))
          : [...state.snapshot.list, task];
        return { ...state, snapshot: { ...state.snapshot, list } };
      });
      return task;
    } finally {
      busy.current = false;
      setPending(false);
      reconcileConversation();
      await refresh();
    }
  }

  async function editTask(id: string, changes: TaskChanges) {
    await updatePanelTask(() => updateTask(id, changes, scope()));
  }

  async function editSubtask(id: string, change: SubtaskEdit) {
    await updatePanelTask(() => updateSubtask(id, change, scope()));
  }

  async function deleteFromPanel(taskId: string, childId?: string) {
    if (busy.current || deletion) return;
    const version = conversationVersion.current;
    const trigger = document.activeElement;
    setPanelDeletionError("");
    begin();
    try {
      const { confirmation } = await prepareDeletion(taskId, scope(), childId);
      if (conversationVersion.current !== version) return;
      if (confirmation?.kind !== "delete") {
        setPanelDeletionError("无法准备删除，请刷新清单后重试。");
        return;
      }
      panelDeleteTrigger.current =
        trigger instanceof HTMLButtonElement
          ? trigger
          : document.getElementById("task-panel-heading");
      setDeletion({ ...confirmation, source: "panel" });
    } catch (cause) {
      if (conversationVersion.current === version) {
        setPanelDeletionError(cause instanceof Error ? cause.message : "无法准备删除，请重试。");
      }
    } finally {
      finish(false);
    }
  }

  async function undo(id: string) {
    if (busy.current || deletion || latest?.id !== id) return;
    const { source } = latest;
    const version = conversationVersion.current;
    begin();
    try {
      const answer = await undoChange(id, scope());
      if (conversationVersion.current !== version) return;
      setLatest(undefined);
      if (source === "panel") {
        setPanelNotice(answer.reply);
        setRecentCreatedId(undefined);
      } else {
        const additions = [assistant(answer)];
        const next = await remember([...messages, ...additions], additions, version);
        if (conversationVersion.current === version) setMessages(next);
      }
    } catch (cause) {
      if (conversationVersion.current === version) {
        const message = cause instanceof Error ? cause.message : "无法核对撤销结果，请刷新清单。";
        if (source === "panel") setPanelNotice(message);
        else setError(message);
      }
    } finally {
      finish(source === "chat");
    }
  }

  return (
    <div className="app">
      <header>
        <img src="/logo.png" alt="" />
        <strong>TokeNow</strong>
        <span>小明智能体</span>
      </header>
      <div className="workspace">
        <main aria-label="待办对话">
          <div className="chat-toolbar" aria-label="对话操作">
            <button
              type="button"
              className="secondary"
              disabled={pending || loadingConversation || !!deletion}
              onClick={() => {
                rotateDay();
                setShowHistory(true);
              }}
            >
              历史对话
            </button>
            <button
              type="button"
              className="secondary"
              disabled={
                pending || loadingConversation || !!deletion || (!messages.length && !draft)
              }
              onClick={startConversation}
            >
              新对话
            </button>
            {historyError && <span role="status">本次对话暂未保存到本机。</span>}
          </div>
          <ChatHistory
            messages={messages}
            pending={pending}
            onSelectPrompt={send}
            onSelectCandidate={applyConfirmation}
            undoableId={latest?.source === "chat" ? latest.id : undefined}
            onUndo={undo}
          />
          <div className="compose">
            {error && !deletion && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void send(draft);
              }}
            >
              <textarea
                aria-label="消息"
                ref={input}
                placeholder="输入消息…"
                rows={1}
                value={draft}
                readOnly={pending || loadingConversation}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isSendShortcut(event)) {
                    event.preventDefault();
                    void send(draft);
                  }
                }}
              />
              <button
                className="send"
                disabled={pending || loadingConversation || !draft.trim()}
                aria-label="发送消息"
              >
                发送 <span aria-hidden="true">↗</span>
              </button>
            </form>
            <small>Enter 发送 · Shift + Enter 换行</small>
          </div>
        </main>
        <TaskPanel
          state={panel}
          busy={pending || !!deletion}
          notice={panelNotice}
          deletionError={panelDeletionError}
          recentCreatedId={recentCreatedId}
          undoableId={latest?.source === "panel" ? latest.id : undefined}
          onUndo={undo}
          onRefresh={refresh}
          onCreate={(fields: NewTask) => updatePanelTask(() => createTask(fields, scope()), true)}
          onUpdate={editTask}
          onSubtaskChange={editSubtask}
          onDelete={deleteFromPanel}
        />
      </div>
      {showHistory && (
        <HistoryDialog
          day={conversationDay}
          visibleId={historyId.current}
          onClose={() => setShowHistory(false)}
          onDelete={forgetActiveConversation}
        />
      )}
      <dialog
        ref={dialog}
        className="delete-dialog"
        aria-labelledby="delete-heading"
        aria-describedby="delete-detail"
        onCancel={(event) => {
          event.preventDefault();
          void dismissDeletion();
        }}
      >
        {deletion && (
          <>
            <h2 id="delete-heading">
              {deletion.childId
                ? "删除子任务？"
                : deletion.childCount
                  ? "删除父任务及子任务？"
                  : "删除任务？"}
            </h2>
            <p id="delete-detail">
              {deletion.childId
                ? "确认删除「" + deletion.parentTitle + "」下的子任务「" + deletion.title + "」？"
                : deletion.childCount
                  ? "「" +
                    deletion.title +
                    "」" +
                    (deletion.pendingCount
                      ? "还有 " + deletion.pendingCount + " 条未完成子任务。"
                      : "有 " + deletion.childCount + " 条子任务。") +
                    "确认后将删除父任务和全部 " +
                    deletion.childCount +
                    " 条子任务。"
                  : "确认删除「" + deletion.title + "」？"}
            </p>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="secondary"
                autoFocus
                disabled={pending}
                onClick={dismissDeletion}
              >
                取消
              </button>
              <button
                type="button"
                className="danger"
                disabled={pending}
                onClick={() => applyConfirmation(deletion.id, deletion.taskId, deletion.title)}
              >
                确认删除
              </button>
            </div>
          </>
        )}
      </dialog>
    </div>
  );
}
