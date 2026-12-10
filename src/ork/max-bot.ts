import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { getPool } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { hashLinkStartToken } from "../tanbot-max/link-tokens";
import { writeOrkAudit } from "./audit";
import { constantTimeEqual, loadOrkConfig } from "./config";
import { shortPersonName } from "./format";
import { resolveOrkMaxApi, type OrkMaxApi } from "./max-client";
import { recordDecision, type DecisionResult } from "./service";

const PAYLOAD = /^ork:(apr_[A-Za-z0-9]{8,40}):(ok|no|edit|skip)$/;
const COMMENT_TTL_MINUTES = 30;
const MAX_COMMENT_LENGTH = 4000;

type Update =
  | { type: "bot_started"; dedup: string; userId: bigint; chatId: bigint | null; payload: string }
  | { type: "callback"; dedup: string; userId: bigint; callbackId: string; payload: string }
  | { type: "text"; dedup: string; userId: bigint; text: string }
  | { type: "ignored" };

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function posInt(v: unknown): bigint | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null;
}

export function parseOrkMaxUpdate(raw: unknown): Update {
  const row = asObj(raw);
  if (!row || typeof row.update_type !== "string") return { type: "ignored" };
  const ts = typeof row.timestamp === "number" ? row.timestamp : 0;
  if (row.update_type === "bot_started") {
    const userId = posInt(asObj(row.user)?.user_id);
    if (!userId || asObj(row.user)?.is_bot === true) return { type: "ignored" };
    const payload = typeof row.payload === "string" ? row.payload.trim().slice(0, 128) : "";
    return { type: "bot_started", dedup: `bs:${userId}:${ts}`, userId, chatId: posInt(row.chat_id), payload };
  }
  if (row.update_type === "message_callback") {
    const cb = asObj(row.callback);
    const user = asObj(cb?.user);
    const userId = posInt(user?.user_id);
    if (!cb || !userId || user?.is_bot === true) return { type: "ignored" };
    const callbackId = typeof cb.callback_id === "string" ? cb.callback_id.slice(0, 512) : "";
    const payload = typeof cb.payload === "string" ? cb.payload.trim().slice(0, 128) : "";
    if (!callbackId) return { type: "ignored" };
    return { type: "callback", dedup: `cb:${callbackId}`, userId, callbackId, payload };
  }
  if (row.update_type === "message_created") {
    const message = asObj(row.message);
    const sender = asObj(message?.sender);
    const userId = posInt(sender?.user_id);
    const recipient = asObj(message?.recipient);
    if (!message || !userId || sender?.is_bot === true) return { type: "ignored" };
    if (typeof recipient?.chat_type === "string" && recipient.chat_type !== "dialog") return { type: "ignored" };
    const body = asObj(message.body);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const mid = typeof body?.mid === "string" ? body.mid : `${userId}:${ts}`;
    if (!text) return { type: "ignored" };
    return { type: "text", dedup: `msg:${mid}`, userId, text: text.slice(0, MAX_COMMENT_LENGTH) };
  }
  return { type: "ignored" };
}

async function firstSeen(pool: Pool, key: string): Promise<boolean> {
  const r = await pool.query("INSERT INTO ork_max_processed_updates (dedup_key) VALUES ($1) ON CONFLICT DO NOTHING", [key.slice(0, 600)]);
  return (r.rowCount ?? 0) > 0;
}

async function profileByMax(pool: Pool, maxUserId: bigint): Promise<{ user_id: string; full_name: string } | null> {
  const r = await pool.query<{ user_id: string; full_name: string }>(
    `SELECT p.user_id::text, u.full_name FROM ork_profiles p JOIN users u ON u.id=p.user_id
      WHERE p.max_user_id=$1 AND p.active AND u.status='active'`,
    [maxUserId.toString()],
  );
  return r.rows[0] ?? null;
}

function decisionReply(result: DecisionResult, decision: string): string {
  if (result.kind === "final") {
    return decision === "ok" ? "Решение сохранено: согласовано." : decision === "no" ? "Решение сохранено: отказ." : "Правка отправлена агенту.";
  }
  if (result.kind === "partial") return "Ваше «Ок» сохранено. Ждём второго согласующего.";
  if (result.kind === "already_decided" || result.kind === "closed") return "Решение по этому запросу уже принято.";
  if (result.kind === "not_approver") return "Этот запрос адресован другому согласующему.";
  return "Запрос не найден.";
}

async function handleBotStarted(pool: Pool, api: OrkMaxApi, u: Extract<Update, { type: "bot_started" }>): Promise<void> {
  const config = loadOrkConfig();
  let reply = "Здравствуйте. Это бот «ИИ-агент ОРК». Чтобы получать запросы на согласование, нажмите «Подключить MAX» в разделе «Рекламации» ЛК.";
  if (u.payload && config.linkTokenPepper) {
    const hash = hashLinkStartToken(u.payload, config.linkTokenPepper);
    const token = await pool.query<{ id: string; user_id: string }>(
      `SELECT id::text, user_id::text FROM ork_max_link_tokens
        WHERE token_hash=$1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > NOW()`,
      [hash],
    );
    const row = token.rows[0];
    if (!row) {
      reply = "Ссылка недействительна или устарела. Получите новую в ЛК.";
    } else {
      const taken = await pool.query("SELECT 1 FROM ork_profiles WHERE max_user_id=$1 AND user_id <> $2::uuid", [u.userId.toString(), row.user_id]);
      if (taken.rowCount) {
        reply = "Этот аккаунт MAX уже привязан к другому профилю ЛК.";
      } else {
        await pool.query("UPDATE ork_max_link_tokens SET used_at=NOW() WHERE id=$1::uuid", [row.id]);
        const linked = await pool.query<{ full_name: string }>(
          `UPDATE ork_profiles p SET max_user_id=$2, max_chat_id=$3, max_linked_at=NOW(), updated_at=NOW()
             FROM users u WHERE p.user_id=$1::uuid AND u.id=p.user_id RETURNING u.full_name`,
          [row.user_id, u.userId.toString(), u.chatId === null ? null : u.chatId.toString()],
        );
        reply = linked.rows[0]
          ? `MAX подключён к профилю: ${shortPersonName(linked.rows[0].full_name)}. Сюда будут приходить запросы на согласование.`
          : "Профиль ОРК не настроен. Обратитесь к администратору.";
        await writeOrkAudit(pool, { channel: "max_in", action: "profile.max_linked", actorUserId: row.user_id, details: { ok: Boolean(linked.rows[0]) } });
      }
    }
  }
  await api.sendMessage({ userId: u.userId, text: reply });
}

async function handleCallback(pool: Pool, api: OrkMaxApi, u: Extract<Update, { type: "callback" }>): Promise<void> {
  const m = PAYLOAD.exec(u.payload);
  if (!m) {
    await api.answerCallback({ callbackId: u.callbackId, notification: "Кнопка устарела." });
    return;
  }
  const approvalId = m[1]!;
  const action = m[2] as "ok" | "no" | "edit" | "skip";
  const profile = await profileByMax(pool, u.userId);
  if (!profile) {
    await api.answerCallback({ callbackId: u.callbackId, notification: "Профиль MAX не привязан к ЛК." });
    return;
  }
  if (action === "ok") {
    const result = await recordDecision(pool, { approvalId, userId: profile.user_id, decision: "ok", comment: "", editedDraftText: null, channel: "max" });
    await api.answerCallback({ callbackId: u.callbackId, notification: decisionReply(result, "ok") });
    return;
  }
  if (action === "skip") {
    const pending = await pool.query(
      "DELETE FROM ork_max_pending_comments WHERE max_user_id=$1 AND approval_id=$2 AND decision='no' AND expires_at > NOW() RETURNING 1",
      [u.userId.toString(), approvalId],
    );
    if (!pending.rowCount) {
      await api.answerCallback({ callbackId: u.callbackId, notification: "Нажмите «Нет» ещё раз." });
      return;
    }
    const result = await recordDecision(pool, { approvalId, userId: profile.user_id, decision: "no", comment: "", editedDraftText: null, channel: "max" });
    await api.answerCallback({ callbackId: u.callbackId, notification: decisionReply(result, "no") });
    return;
  }
  // "no" / "edit": the next text message from this user becomes the decision comment.
  const state = await pool.query<{ status: string; decision: string | null; options: string[] }>(
    `SELECT a.status, aa.decision, a.options FROM ork_approvals a
       JOIN ork_approval_approvers aa ON aa.approval_id=a.id AND aa.user_id=$2::uuid WHERE a.id=$1`,
    [approvalId, profile.user_id],
  );
  const s = state.rows[0];
  if (!s) {
    await api.answerCallback({ callbackId: u.callbackId, notification: "Этот запрос адресован другому согласующему." });
    return;
  }
  if (s.status !== "pending" || s.decision) {
    await api.answerCallback({ callbackId: u.callbackId, notification: "Решение по этому запросу уже принято." });
    return;
  }
  if (!s.options.includes(action)) {
    await api.answerCallback({ callbackId: u.callbackId, notification: "Этот вариант недоступен." });
    return;
  }
  await pool.query(
    `INSERT INTO ork_max_pending_comments (max_user_id, approval_id, user_id, decision, expires_at)
     VALUES ($1, $2, $3::uuid, $4, NOW() + make_interval(mins => $5::int))
     ON CONFLICT (max_user_id) DO UPDATE SET approval_id=EXCLUDED.approval_id, user_id=EXCLUDED.user_id,
       decision=EXCLUDED.decision, expires_at=EXCLUDED.expires_at, created_at=NOW()`,
    [u.userId.toString(), approvalId, profile.user_id, action, COMMENT_TTL_MINUTES],
  );
  const prompt = action === "edit" ? "Напишите правку одним сообщением." : "Напишите причину отказа одним сообщением или нажмите «Без комментария».";
  await api.answerCallback({ callbackId: u.callbackId, notification: action === "edit" ? "Напишите правку" : "Напишите причину" });
  await api.sendMessage({
    userId: u.userId,
    text: prompt,
    buttons: action === "no" ? [[{ type: "callback", text: "Без комментария", payload: `ork:${approvalId}:skip` }]] : undefined,
  });
}

async function handleText(pool: Pool, api: OrkMaxApi, u: Extract<Update, { type: "text" }>): Promise<void> {
  const profile = await profileByMax(pool, u.userId);
  if (!profile) {
    await api.sendMessage({ userId: u.userId, text: "Профиль MAX не привязан к ЛК. Подключите MAX в разделе «Рекламации»." });
    return;
  }
  const pending = await pool.query<{ approval_id: string; decision: "no" | "edit" }>(
    `DELETE FROM ork_max_pending_comments WHERE max_user_id=$1 AND user_id=$2::uuid AND expires_at > NOW()
     RETURNING approval_id, decision`,
    [u.userId.toString(), profile.user_id],
  );
  const p = pending.rows[0];
  if (!p) {
    await api.sendMessage({ userId: u.userId, text: "Ответьте кнопками под запросом на согласование. Для «Правки» и «Нет» сначала нажмите кнопку." });
    return;
  }
  const result = await recordDecision(pool, { approvalId: p.approval_id, userId: profile.user_id, decision: p.decision, comment: u.text, editedDraftText: null, channel: "max" });
  await api.sendMessage({ userId: u.userId, text: decisionReply(result, p.decision) });
}

export async function handleOrkMaxUpdate(pool: Pool, api: OrkMaxApi, raw: unknown): Promise<"ignored" | "duplicate" | "handled"> {
  const u = parseOrkMaxUpdate(raw);
  if (u.type === "ignored") return "ignored";
  if (!(await firstSeen(pool, u.dedup))) return "duplicate";
  await writeOrkAudit(pool, { channel: "max_in", action: `update.${u.type}` });
  if (u.type === "bot_started") await handleBotStarted(pool, api, u);
  else if (u.type === "callback") await handleCallback(pool, api, u);
  else await handleText(pool, api, u);
  return "handled";
}

/** Webhook of the separate "ИИ-агент ОРК" bot: /api/ork/max/webhook. */
export function createOrkMaxWebhookRouter(): express.Router {
  const router = express.Router();
  router.post("/", (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      setNoStore(res);
      const config = loadOrkConfig();
      if (!config.enabled) {
        res.status(404).json({ error: "Not found" });
        return;
      }
      if (!config.maxWebhookSecret) {
        res.status(503).json({ error: "Service unavailable" });
        return;
      }
      const header = req.header("x-max-bot-api-secret") ?? "";
      if (!constantTimeEqual(header, config.maxWebhookSecret)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const pool = getPool();
      const api = resolveOrkMaxApi(config);
      if (!pool || !api) {
        res.status(503).json({ error: "Service unavailable" });
        return;
      }
      await handleOrkMaxUpdate(pool, api, req.body);
      res.status(200).json({ ok: true });
    })().catch(next);
  });
  return router;
}
