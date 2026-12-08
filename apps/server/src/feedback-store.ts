import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CHAT_FEEDBACK_REASONS = [
  "wrong_understanding", "outdated_source", "missed_retrieval", "style_or_term",
] as const;
export type ChatFeedbackReason = (typeof CHAT_FEEDBACK_REASONS)[number];

export function isChatFeedbackReason(value: unknown): value is ChatFeedbackReason {
  return (CHAT_FEEDBACK_REASONS as readonly unknown[]).includes(value);
}

export interface ChatFeedbackItem {
  feedback_id: string;
  session_id: string;
  message_id: string;
  reason: ChatFeedbackReason;
  note: string;
  query: string;
  doc_id?: string;
  rel_path?: string;
  evidence_ids: string[];
  routed_to: "annotation" | "profile" | "recall_miss";
  routed_id?: string;
  created_at: string;
}

export interface ChatFeedbackStats {
  total: number;
  missed_retrieval: number;
  annotation_created: number;
  profile_drafted: number;
}

export function createChatFeedbackStore(options: {
  data_dir: string;
  storage_path?: string;
  now?: () => Date;
}) {
  const storagePath = options.storage_path ?? (
    process.env.NODE_TEST_CONTEXT ? undefined : join(options.data_dir, "chat-feedback.json")
  );
  let items: ChatFeedbackItem[] | undefined;

  function current(): ChatFeedbackItem[] {
    if (items) return items;
    if (storagePath) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(storagePath, "utf8"));
        if (!Array.isArray(parsed)) throw new Error("Invalid chat feedback file");
        items = parsed;
        return items;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return items = [];
  }

  function save(next: ChatFeedbackItem[]): void {
    if (storagePath) {
      mkdirSync(dirname(storagePath), { recursive: true });
      const tempPath = storagePath + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(tempPath, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
        renameSync(tempPath, storagePath);
      } finally {
        rmSync(tempPath, { force: true });
      }
    }
    items = next;
  }

  return {
    add(input: Omit<ChatFeedbackItem, "feedback_id" | "created_at">): ChatFeedbackItem {
      const item = {
        ...input,
        evidence_ids: [...input.evidence_ids],
        feedback_id: randomUUID(),
        created_at: (options.now?.() ?? new Date()).toISOString(),
      };
      save([item, ...current()]);
      return structuredClone(item);
    },
    list(reason?: ChatFeedbackReason): ChatFeedbackItem[] {
      return structuredClone(current().filter((item) => !reason || item.reason === reason));
    },
    remove(feedbackId: string, reason?: ChatFeedbackReason): boolean {
      const existing = current();
      const next = existing.filter((item) => item.feedback_id !== feedbackId || (reason && item.reason !== reason));
      if (next.length === existing.length) return false;
      save(next);
      return true;
    },
    stats(): ChatFeedbackStats {
      const existing = current();
      return {
        total: existing.length,
        missed_retrieval: existing.filter((item) => item.reason === "missed_retrieval").length,
        annotation_created: existing.filter((item) => item.routed_to === "annotation" && item.routed_id).length,
        profile_drafted: existing.filter((item) => item.routed_to === "profile" && item.routed_id).length,
      };
    },
  };
}
