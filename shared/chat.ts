import { z } from "zod";

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1),
});

export type ChatMessage = z.infer<typeof messageSchema>;

export const chatRequestSchema = z.object({
  selectionId: z.uuid().optional(),
  messages: z
    .array(messageSchema)
    .min(1)
    .refine((messages) => messages.at(-1)?.role === "user"),
});

const candidateSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  dueDate: z.string().optional(),
});

export const confirmationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("complete"), id: z.string(), candidates: z.array(candidateSchema) }),
  z.object({
    kind: z.enum(["choose_update", "choose_delete"]),
    id: z.string(),
    candidates: z.array(candidateSchema),
  }),
  z.object({
    kind: z.literal("delete"),
    id: z.string(),
    taskId: z.string(),
    title: z.string(),
    pendingCount: z.number(),
    childCount: z.number(),
    childId: z.string().optional(),
    parentTitle: z.string().optional(),
  }),
]);
export type Confirmation = z.infer<typeof confirmationSchema>;

export const changeReceiptSchema = z.object({
  id: z.uuid(),
  summary: z.string(),
  expiresAt: z.number(),
});
export type ChangeReceipt = z.infer<typeof changeReceiptSchema>;

export const chatReplySchema = z.object({
  reply: z.string(),
  confirmation: confirmationSchema.optional(),
  change: changeReceiptSchema.optional(),
  undoProcessed: z.literal(true).optional(),
  receipt: z
    .object({
      taskId: z.string(),
      title: z.string(),
    })
    .and(
      z.union([
        z.object({ from: z.literal("待办"), to: z.literal("已完成") }),
        z.object({ from: z.literal("已完成"), to: z.literal("待办") }),
      ]),
    )
    .optional(),
});
export type ChatReply = z.infer<typeof chatReplySchema>;
