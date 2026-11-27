import { useEffect, useRef } from "react";
import type { ChatMessage, ChatReply } from "../shared/chat.ts";

const examplePrompts = ["帮我记一下买牛奶", "看看我的待办", "今天先做什么？"];

export type DisplayMessage = ChatMessage & Pick<ChatReply, "confirmation" | "receipt" | "change">;

interface ChatHistoryProps {
  messages: DisplayMessage[];
  pending: boolean;
  onSelectPrompt: (prompt: string) => void;
  onSelectCandidate: (confirmationId: string, taskId: string, title: string) => void;
  undoableId?: string;
  onUndo: (id: string) => void;
}

export function ChatHistory({
  messages,
  pending,
  onSelectPrompt,
  onSelectCandidate,
  undoableId,
  onUndo,
}: ChatHistoryProps) {
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [messages, pending]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="scroll" ref={viewport}>
      {messages.length === 0 ? (
        <section className="welcome">
          <img src="/logo.png" alt="" />
          <h1>小明智能体</h1>
          <p>今天有什么待办？</p>
          <div className="examples">
            {examplePrompts.map((prompt) => (
              <button key={prompt} onClick={() => onSelectPrompt(prompt)}>
                {prompt}
                <span aria-hidden="true">↗</span>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <div className="thread" role="log" aria-label="对话记录" aria-live="polite">
          {messages.map((message, index) => {
            const { confirmation, receipt, change } = message;
            return (
              <div key={index} className={"message " + message.role}>
                <small>{message.role === "user" ? "你" : "小明智能体"}</small>
                <div>{message.content}</div>
                {confirmation && confirmation.kind !== "delete" && (
                  <ul
                    className="choices"
                    aria-label={
                      confirmation.kind === "complete"
                        ? "可完成的候选任务"
                        : confirmation.kind === "choose_update"
                          ? "可更新的候选任务"
                          : "可删除的候选任务"
                    }
                  >
                    {confirmation.candidates.map((item, position) => (
                      <li key={item.id}>
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() => onSelectCandidate(confirmation.id, item.id, item.title)}
                        >
                          <strong>{item.title}</strong>
                          <span>
                            #{position + 1} · {item.done ? "已完成" : "待办"}
                            {item.dueDate ? " · 截止 " + item.dueDate : ""}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {change && (
                  <p className="receipt">
                    <span>{change.summary}</span>
                    {undoableId === change.id && (
                      <button
                        type="button"
                        className="task-link"
                        disabled={pending}
                        onClick={() => onUndo(change.id)}
                      >
                        撤销
                      </button>
                    )}
                  </p>
                )}
                {receipt && !change && (
                  <p className="receipt">
                    {receipt.title} · {receipt.from} → {receipt.to}
                  </p>
                )}
              </div>
            );
          })}
          {pending && <p role="status">正在回复…</p>}
        </div>
      )}
    </div>
  );
}
