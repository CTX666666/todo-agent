import { z } from "zod";
import type { ChatMessage } from "../shared/chat.ts";
import { localDate } from "../shared/task.ts";

const databaseName = "todo-agent-local-history";
const storeName = "conversations";
const clearMarker = "last-clear";
const activeMarker = "active-conversation";
const activeSchema = z.object({
  id: z.literal(activeMarker),
  conversationId: z.string(),
  day: z.string(),
});
const conversationSchema = z.object({
  id: z.string(),
  updatedAt: z.number().min(0).max(8_640_000_000_000_000),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })),
});

export type LocalConversation = z.infer<typeof conversationSchema>;

async function openHistory() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withHistory<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore, setResult: (result: T) => void) => void,
) {
  const db = await openHistory();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      let result: T;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
      work(transaction.objectStore(storeName), (value) => {
        result = value;
      });
    });
  } finally {
    db.close();
  }
}

export async function listHistory(day: string, visibleId?: string) {
  const records = await withHistory<unknown[]>("readonly", (store, done) => {
    const request = store.getAll();
    request.onsuccess = () => done(request.result);
  });
  const active = activeSchema.safeParse(
    records.find(
      (record) =>
        typeof record === "object" &&
        record !== null &&
        "id" in record &&
        record.id === activeMarker,
    ),
  );
  const currentId = active.data?.day === day ? active.data.conversationId : undefined;
  return records
    .flatMap((record) => {
      const decoded = conversationSchema.safeParse(record);
      return decoded.success &&
        decoded.data.id !== currentId &&
        decoded.data.id !== visibleId &&
        decoded.data.messages.length > 0
        ? [decoded.data]
        : [];
    })
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

export function currentConversation(day: string, create = false) {
  return withHistory<LocalConversation | undefined>(
    create ? "readwrite" : "readonly",
    (store, done) => {
      const marker = store.get(activeMarker);
      function start() {
        if (!create) {
          done(undefined);
          return;
        }
        const record = { id: crypto.randomUUID(), updatedAt: Date.now(), messages: [] };
        store.add(record);
        store.put({ id: activeMarker, conversationId: record.id, day });
        done(record);
      }
      marker.onsuccess = () => {
        const active = activeSchema.safeParse(marker.result);
        if (!active.success || active.data.day !== day) {
          start();
          return;
        }
        const saved = store.get(active.data.conversationId);
        saved.onsuccess = () => {
          const record = conversationSchema.safeParse(saved.result);
          if (record.success) done(record.data);
          else start();
        };
      };
    },
  );
}

export async function endConversation(id: string) {
  const ended = await withHistory<boolean>("readwrite", (store, done) => {
    const marker = store.get(activeMarker);
    marker.onsuccess = () => {
      const active = activeSchema.safeParse(marker.result);
      const matches = active.data?.conversationId === id;
      if (matches) store.delete(activeMarker);
      done(matches);
    };
  });
  if (ended) broadcastHistoryChange({ endedId: id });
}

export function appendConversation(id: string, messages: ChatMessage[]) {
  return withHistory<LocalConversation | undefined>("readwrite", (store, done) => {
    const saved = store.get(id);
    saved.onsuccess = () => {
      const record = conversationSchema.safeParse(saved.result);
      if (!record.success) {
        done(undefined);
        return;
      }
      const next = {
        ...record.data,
        updatedAt: Date.now(),
        messages: [
          ...record.data.messages,
          ...messages.map(({ role, content }) => ({ role, content })),
        ],
      };
      store.put(next);
      done(next);
    };
  });
}

export async function deleteHistory(id?: string) {
  const day = localDate(new Date());
  await withHistory<void>("readwrite", (store, done) => {
    const marker = store.get(activeMarker);
    marker.onsuccess = () => {
      const active = activeSchema.safeParse(marker.result);
      const currentId = active.data?.day === day ? active.data.conversationId : undefined;
      if (id) {
        if (id !== currentId) store.delete(id);
        done();
        return;
      }
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result) {
          if (key !== currentId && (key !== activeMarker || !currentId)) store.delete(key);
        }
        // Older open tabs use this marker to avoid restoring an erased archive.
        store.put({ id: clearMarker, clearedAt: Date.now() });
        done();
      };
    };
  });
  broadcastHistoryChange(id ?? null);
}

function broadcastHistoryChange(change: string | null | { endedId: string }) {
  if (typeof BroadcastChannel !== "function") return;
  const channel = new BroadcastChannel(databaseName);
  channel.postMessage(change);
  channel.close();
}

export function watchHistoryDeletion(
  onDelete: (id?: string) => void,
  onEnd?: (id: string) => void,
) {
  if (typeof BroadcastChannel !== "function") return () => {};
  const channel = new BroadcastChannel(databaseName);
  channel.onmessage = ({ data }) => {
    if (data === null || typeof data === "string") onDelete(data ?? undefined);
    else if (typeof data?.endedId === "string") onEnd?.(data.endedId);
  };
  return () => channel.close();
}
