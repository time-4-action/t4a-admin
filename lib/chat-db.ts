// lib/chat-db.ts
//
// The chat app's database (CHAT_DATABASE_URL). t4a-chat owns these tables and their
// migrations; the admin app reads conversations and usage, and writes spending limits:
//
//   conversations(id, user_id, title, messages jsonb, model, total_cost_usd, created_at, updated_at)
//   user_usage(user_id, model_id, conversation_count, input_tokens, output_tokens,
//              cache_read_tokens, cache_creation_tokens, total_cost_usd)
//   user_limits(user_id, limit_usd, period, current_spend_usd, period_start, updated_at)
//
// It is optional: without it the rest of the admin app works and the AI pages say that
// the chat data is not available. Every function here throws ChatUnavailable when the
// variable is unset or the database does not answer; `chatOrNull` turns that into null.
import "server-only";
import type postgres from "postgres";
import { connect, errorText } from "@/lib/db";

export class ChatUnavailable extends Error {
  constructor(cause: string) {
    super("The chat database is not available", { cause });
    this.name = "ChatUnavailable";
  }
}

export const CHAT_UNAVAILABLE = { error: "chat-unavailable", message: "The chat app's data is not available right now." };

const globalForChat = globalThis as unknown as { _t4aChatSql?: { url: string; sql: postgres.Sql } };

function chatSql(): postgres.Sql {
  const url = process.env.CHAT_DATABASE_URL;
  if (!url) throw new ChatUnavailable("CHAT_DATABASE_URL is not set");
  if (globalForChat._t4aChatSql?.url !== url) {
    void globalForChat._t4aChatSql?.sql.end({ timeout: 1 });
    globalForChat._t4aChatSql = { url, sql: connect(url, { max: 5 }) };
  }
  return globalForChat._t4aChatSql.sql;
}

export async function closeChatSql(): Promise<void> {
  const open = globalForChat._t4aChatSql;
  globalForChat._t4aChatSql = undefined;
  await open?.sql.end({ timeout: 5 });
}

async function run<T>(work: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  try {
    return await work(chatSql());
  } catch (err) {
    if (err instanceof ChatUnavailable) throw err;
    console.error("[chat-db]", errorText(err));
    throw new ChatUnavailable(errorText(err));
  }
}

export async function chatOrNull<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof ChatUnavailable) return null;
    throw err;
  }
}

/** Refuse early, before the user is deleted elsewhere: purgeChatUser needs the database and these rights. */
export async function assertChatPurgeable(): Promise<void> {
  await run(async (sql) => {
    const missing = await sql<{ name: string }[]>`
      SELECT name FROM unnest(ARRAY['conversations', 'user_usage', 'user_limits']) AS name
      WHERE NOT (has_table_privilege(name, 'SELECT') AND has_table_privilege(name, 'DELETE'))`;
    if (missing.length) throw new Error(`no right to delete from ${missing.map((m) => m.name).join(", ")}`);
  });
}

export type ChatUsage = {
  userId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  conversationCount: number;
  totalCostUsd: number;
};

/** Usage per user and model, of everyone or one user. */
export function listUsage(userId?: string | null): Promise<ChatUsage[]> {
  return run(
    (sql) => sql<ChatUsage[]>`
      SELECT user_id, model_id, coalesce(input_tokens, 0)::float8 AS input_tokens, coalesce(output_tokens, 0)::float8 AS output_tokens,
             coalesce(cache_read_tokens, 0)::float8 AS cache_read_tokens, coalesce(cache_creation_tokens, 0)::float8 AS cache_creation_tokens,
             coalesce(conversation_count, 0) AS conversation_count, coalesce(total_cost_usd, 0) AS total_cost_usd
      FROM user_usage WHERE ${userId ? sql`user_id = ${userId}` : sql`true`} ORDER BY user_id, model_id`,
  );
}

export type ChatLimit = {
  userId: string;
  limitUsd: number;
  period: "monthly" | "weekly" | "daily" | "total";
  currentSpendUsd: number;
  periodStart: Date;
  updatedAt: Date;
};

export function listLimits(userId?: string | null): Promise<ChatLimit[]> {
  return run(
    (sql) => sql<ChatLimit[]>`
      SELECT user_id, limit_usd, period, coalesce(current_spend_usd, 0) AS current_spend_usd, period_start, updated_at
      FROM user_limits WHERE ${userId ? sql`user_id = ${userId}` : sql`true`}`,
  );
}

/** Set a user's limit. The spend so far and the start of the period are the chat app's: only a new limit starts them. */
export async function saveLimit(userId: string, limitUsd: number, period: string): Promise<void> {
  const now = new Date();
  await run(
    (sql) => sql`
      INSERT INTO user_limits (user_id, limit_usd, period, current_spend_usd, period_start, updated_at)
      VALUES (${userId}, ${limitUsd ?? null}, ${period ?? null}, 0, ${now}, ${now})
      ON CONFLICT (user_id) DO UPDATE SET limit_usd = excluded.limit_usd, period = excluded.period, updated_at = excluded.updated_at`,
  );
}

/** How many conversations: of one user, and / or started since a moment. */
export async function countConversations(o: { userId?: string | null; since?: Date }): Promise<number> {
  const [{ n }] = await run(
    (sql) => sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conversations
      WHERE ${o.userId ? sql`user_id = ${o.userId}` : sql`true`} AND ${o.since ? sql`created_at >= ${o.since}` : sql`true`}`,
  );
  return n;
}

export type ChatConversation = {
  id: string;
  title: string | null;
  model: string | null;
  totalCostUsd: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  messages: { role: string; content: unknown; createdAt?: string | null }[] | null;
};

/** A user's conversations, newest first. */
export function listConversations(userId: string): Promise<ChatConversation[]> {
  return run(
    (sql) => sql<ChatConversation[]>`
      SELECT id, title, model, total_cost_usd, created_at, updated_at, messages FROM conversations
      WHERE user_id = ${userId} ORDER BY created_at DESC NULLS LAST, id DESC`,
  );
}

/** Delete everything the chat app keeps about a user. */
export async function purgeChatUser(userId: string): Promise<void> {
  await run((sql) =>
    sql.begin(async (tx) => {
      await tx`DELETE FROM user_usage WHERE user_id = ${userId}`;
      await tx`DELETE FROM user_limits WHERE user_id = ${userId}`;
      await tx`DELETE FROM conversations WHERE user_id = ${userId}`;
    }),
  );
}

/** Midnight today, server time: the start of "conversations today". */
export function startOfToday(): Date {
  return new Date(new Date().setHours(0, 0, 0, 0));
}
