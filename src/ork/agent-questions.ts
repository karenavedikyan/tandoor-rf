import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import type { Response } from "express";
import { onOrkQuestionEscalationResolved, onOrkQuestionWaitingEscalation } from "../admin-tasks/hooks";
import { assertUploadFileAllowed } from "../kb/service";
import { notifyKbAgent } from "../kb/webhook";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";
import type { OrkActor } from "./access";
import { canEditOrkClaimSettings } from "./access";
import { resolveAgentQuestionAddressee } from "./agent-questions-addressee";
import {
  ORK_QUESTION_ESCALATE_MINUTES,
  ORK_QUESTION_MANUAL_REMIND_COOLDOWN_MINUTES,
  ORK_QUESTION_MAX_FILES,
  ORK_QUESTION_MAX_FILE_BYTES,
  ORK_QUESTION_PENDING_REPLY_MINUTES,
  ORK_QUESTION_REMIND_MINUTES,
} from "./agent-questions/constants";
import { buildDeliveryId, enqueueAgentEvent } from "./agent-webhook";
import { assertAgentMayWriteClaim } from "./claim-manual-lead";
import { OrkError } from "./errors";
import { ORK_CATEGORIES, ORK_TYPES, shortPersonName } from "./format";
import { editAgentQuestionMessengerDeliveries } from "./messenger/question-edit-deliveries";
import { enqueueAgentQuestionMessengerDeliveries, enqueueAgentQuestionReminderMessenger } from "./messenger/question-delivery";
import {
  loadOrkSettings,
  withTx,
} from "./service";
import { effectiveNotifyUserId } from "./work-settings";
import { writeOrkAudit } from "./audit";
import type { AgentQuestionInput, AgentQuestionOption } from "./validate";
import { parseAgentQuestionAnswerText } from "./validate";

type Db = Pool | PoolClient;

export function newAgentQuestionId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(20);
  let out = "aq_";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

type ClaimRow = {
  id: string;
  b24_task_id: string;
  claim_no: string;
  stage: string | null;
  category: string | null;
  client_is_top: boolean;
  client_is_key: boolean;
  amount_estimate: string | null;
  repeat_of: string[];
  test_mode: boolean;
  closed_at: Date | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  lk_client_guid: string | null;
  responsible_user_id: string | null;
  agent_blocks: unknown;
};

async function loadClaim(db: Db, b24TaskId: number, lock = false): Promise<ClaimRow | null> {
  const r = await db.query<ClaimRow>(
    `SELECT id::text, b24_task_id::text, claim_no, stage, category, client_is_top, client_is_key,
            amount_estimate::text, repeat_of::text[], test_mode, closed_at, archived_at, deleted_at,
            lk_client_guid::text, responsible_user_id::text, agent_blocks
       FROM ork_claims WHERE b24_task_id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [b24TaskId],
  );
  return r.rows[0] ?? null;
}

async function bumpKbUsed(db: Db, entryIds: string[]): Promise<void> {
  const unique = [...new Set(entryIds.filter(Boolean))];
  if (!unique.length) return;
  await db.query(
    `UPDATE kb_entries SET used_count = used_count + 1, last_used_at = NOW(), updated_at = NOW()
      WHERE id = ANY($1::uuid[]) AND status = 'approved'`,
    [unique],
  );
}

export async function createAgentQuestion(
  pool: Pool,
  input: AgentQuestionInput,
): Promise<{ questionId: string; status: "open"; addressee: { name: string; b24_user_id: number | null } }> {
  const result = await withTx(pool, async (db) => {
    const claim = await loadClaim(db, input.claimB24TaskId, true);
    if (!claim) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    await assertAgentMayWriteClaim(db, claim.id);
    if (claim.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Претензия закрыта.");
    const open = await db.query<{ id: string }>(
      `SELECT id FROM ork_agent_questions WHERE claim_id = $1::uuid AND status = 'open'`,
      [claim.id],
    );
    if (open.rows[0]) {
      throw new OrkError(409, "QUESTION_OPEN", "На рекламации уже есть открытый вопрос.", { question_id: open.rows[0].id });
    }
    const settings = await loadOrkSettings(db);
    const amount = input.amount ?? (claim.amount_estimate !== null ? Number(claim.amount_estimate) : null);
    const addressee = await resolveAgentQuestionAddressee(
      db,
      {
        id: claim.id,
        category: claim.category,
        stage: input.stage,
        client_is_top: claim.client_is_top,
        client_is_key: claim.client_is_key,
        amount_estimate: claim.amount_estimate,
        repeat_of: claim.repeat_of,
        lk_client_guid: claim.lk_client_guid,
        responsible_user_id: claim.responsible_user_id,
        agent_blocks: claim.agent_blocks,
      },
      { amount: input.amount, addresseeB24Id: input.addresseeB24Id, agentPickedB24: Boolean(input.addresseeB24Id) },
    );
    const questionId = newAgentQuestionId();
    const testMode = claim.test_mode || settings.globalTestMode;
    await db.query(
      `INSERT INTO ork_agent_questions
        (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, test_mode)
       VALUES ($1, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8::uuid, $9, $10)`,
      [
        questionId,
        claim.id,
        input.stage,
        input.agentCode,
        input.kind,
        input.question,
        JSON.stringify(input.options),
        addressee.userId,
        addressee.source,
        testMode,
      ],
    );
    await bumpKbUsed(db, input.options.map((o) => o.kb_entry_id).filter((x): x is string => Boolean(x)));
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'agent_question_created', $2, 'ИИ-агент ОРК', $3::jsonb)`,
      [claim.id, input.question, JSON.stringify({ question_id: questionId, kind: input.kind, stage: input.stage })],
    );
    const prof = await db.query<{ full_name: string; b24: string | null }>(
      `SELECT u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS b24
         FROM users u
         LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
        WHERE u.id = $1::uuid`,
      [addressee.userId],
    );
  return {
    questionId,
    claimId: claim.id,
    testMode,
    addresseeName: prof.rows[0]?.full_name ?? "",
    addresseeB24: prof.rows[0]?.b24 ? Number(prof.rows[0].b24) : null,
  };
  });
  await enqueueAgentQuestionMessengerDeliveries(pool, result.questionId);
  return {
    questionId: result.questionId,
    status: "open",
    addressee: { name: result.addresseeName, b24_user_id: result.addresseeB24 },
  };
}

export async function cancelAgentQuestion(pool: Pool, questionId: string): Promise<{ status: "cancelled" }> {
  await withTx(pool, async (db) => {
    const r = await db.query<{ status: string; claim_id: string }>(
      `SELECT status, claim_id::text FROM ork_agent_questions WHERE id = $1 FOR UPDATE`,
      [questionId],
    );
    const row = r.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Вопрос не найден.");
    if (row.status !== "open") throw new OrkError(409, "NOT_OPEN", "Вопрос уже закрыт.");
    await db.query(
      `UPDATE ork_agent_questions SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
      [questionId],
    );
    await db.query(`DELETE FROM ork_agent_question_pending_replies WHERE question_id = $1`, [questionId]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'agent_question_cancelled', '', 'ИИ-агент ОРК', $2::jsonb)`,
      [row.claim_id, JSON.stringify({ question_id: questionId })],
    );
    await onOrkQuestionEscalationResolved(db, questionId);
  });
  await editAgentQuestionMessengerDeliveries(pool, questionId, () => "Вопрос снят агентом.");
  return { status: "cancelled" };
}

export async function cancelOpenQuestionsForClaim(db: Db, claimId: string, actorLabel: string): Promise<void> {
  const open = await db.query<{ id: string }>(
    `SELECT id FROM ork_agent_questions WHERE claim_id = $1::uuid AND status = 'open' FOR UPDATE`,
    [claimId],
  );
  for (const row of open.rows) {
    await db.query(`UPDATE ork_agent_questions SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [row.id]);
    await db.query(`DELETE FROM ork_agent_question_pending_replies WHERE question_id = $1`, [row.id]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'agent_question_cancelled', '', $2, $3::jsonb)`,
      [claimId, actorLabel, JSON.stringify({ question_id: row.id })],
    );
    await onOrkQuestionEscalationResolved(db, row.id);
  }
}

function fileKind(mime: string): "image" | "document" | "other" {
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf" || mime.includes("word") || mime.includes("sheet")) return "document";
  return "other";
}

async function createStaffAnswerKbUpload(
  db: Db,
  authorUserId: string,
  questionId: string,
  noteText: string,
): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO kb_uploads (author_user_id, kind, name, note_text, state, upload_origin, agent_question_id)
     VALUES ($1::uuid, 'note', 'Ответ сотрудника', $2, 'queue', 'agent_question', $3)
     RETURNING id::text`,
    [authorUserId, noteText, questionId],
  );
  return r.rows[0]!.id;
}

function buildKbNoteText(input: {
  stage: string;
  category: string | null;
  claimType: string | null;
  question: string;
  kind: string;
  answerLabel: string | null;
  answerText: string;
}): string {
  const lines = [
    `Этап: ${input.stage}`,
    input.category ? `Категория: ${ORK_CATEGORIES[input.category] ?? input.category}` : null,
    input.claimType ? `Тип: ${ORK_TYPES[input.claimType] ?? input.claimType}` : null,
    "",
    "Вопрос агента:",
    input.question,
    "",
    input.answerLabel ? `Выбранный вариант: ${input.answerLabel}` : "Свой ответ:",
    input.answerText,
  ].filter((l): l is string => l !== null);
  return lines.join("\n");
}

export type AnswerAgentQuestionInput = {
  questionId: string;
  actor: OrkActor;
  optionKey: string | null;
  ownText: string | null;
  remember: boolean;
  channel: "lk" | "max" | "telegram";
  files?: Array<{ name: string; mime: string; content: Buffer }>;
};

export async function answerAgentQuestion(pool: Pool, input: AnswerAgentQuestionInput): Promise<void> {
  const answered = await withTx(pool, async (db) => {
    const q = await db.query<{
      id: string;
      status: string;
      kind: "decision" | "client_text";
      question: string;
      options: AgentQuestionOption[];
      claim_id: string;
      stage: string;
      addressee_user_id: string;
      claim_no: string;
      b24_task_id: string;
      category: string | null;
      claim_type: string | null;
      test_mode: boolean;
      agent_code: string | null;
    }>(
      `SELECT q.id, q.status, q.kind, q.question, q.options, q.claim_id::text, q.stage, q.addressee_user_id::text,
              c.claim_no, c.b24_task_id::text, c.category, c.claim_type, q.test_mode, q.agent_code
         FROM ork_agent_questions q
         JOIN ork_claims c ON c.id = q.claim_id
        WHERE q.id = $1 FOR UPDATE`,
      [input.questionId],
    );
    const row = q.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Вопрос не найден.");
    if (row.status !== "open") {
      const who = await db.query<{ full_name: string }>(
        `SELECT u.full_name FROM ork_agent_questions aq JOIN users u ON u.id = aq.answered_by_user_id WHERE aq.id = $1`,
        [input.questionId],
      );
      const name = who.rows[0]?.full_name ? shortPersonName(who.rows[0].full_name) : "другой сотрудник";
      throw new OrkError(409, "ALREADY_ANSWERED", `На вопрос уже ответил(а) ${name}.`);
    }
    const actor = await resolveQuestionActor(db, input.questionId, row.addressee_user_id, input.actor);
    if (!actor) throw new OrkError(403, "FORBIDDEN", "Нет прав ответить на этот вопрос.");
    let answerText = "";
    let optionKey: string | null = null;
    let optionLabel: string | null = null;
    const options = row.options ?? [];
    if (input.optionKey && input.optionKey !== "own") {
      const opt = options.find((o) => o.key === input.optionKey);
      if (!opt) throw new OrkError(422, "VALIDATION_ERROR", "Неизвестный вариант.");
      optionKey = opt.key;
      if (row.kind === "client_text") {
        answerText = input.ownText?.trim() ? parseAgentQuestionAnswerText(row.kind, input.ownText) : (opt.text ?? "");
      } else {
        answerText = opt.label ?? opt.key;
        optionLabel = opt.label;
      }
    } else {
      const own = parseAgentQuestionAnswerText(row.kind, input.ownText ?? "");
      answerText = own;
    }
    if (row.kind === "decision" && input.files?.length) {
      if (input.files.length > ORK_QUESTION_MAX_FILES) throw new OrkError(422, "VALIDATION_ERROR", "Слишком много файлов.");
      for (const f of input.files) {
        assertUploadFileAllowed(f.name, f.mime, f.content.length);
        if (f.content.length > ORK_QUESTION_MAX_FILE_BYTES) throw new OrkError(422, "VALIDATION_ERROR", "Файл слишком большой.");
      }
    } else if (row.kind === "client_text" && input.files?.length) {
      throw new OrkError(422, "VALIDATION_ERROR", "К тексту клиента нельзя прикреплять файлы.");
    }
    let kbUploadId: string | null = null;
    if (input.remember) {
      const note = buildKbNoteText({
        stage: row.stage,
        category: row.category,
        claimType: row.claim_type,
        question: row.question,
        kind: row.kind,
        answerLabel: optionLabel,
        answerText,
      });
      kbUploadId = await createStaffAnswerKbUpload(db, actor.actorUserId, row.id, note);
    }
    await db.query(
      `UPDATE ork_agent_questions SET status = 'answered', answer_option_key = $2, answer_text = $3,
        answered_by_user_id = $4::uuid, answered_actor_label = $5, answered_channel = $6, answered_at = NOW(),
        remember = $7, kb_upload_id = $8::uuid, updated_at = NOW()
       WHERE id = $1`,
      [
        row.id,
        optionKey,
        answerText,
        actor.actorUserId,
        actor.actorLabel,
        input.channel,
        input.remember,
        kbUploadId,
      ],
    );
    if (row.kind === "decision" && input.files?.length) {
      for (const f of input.files) {
        await db.query(
          `INSERT INTO ork_agent_question_files (question_id, name, mime_type, byte_size, content)
           VALUES ($1, $2, $3, $4, $5)`,
          [row.id, f.name, f.mime, f.content.length, f.content],
        );
      }
    }
    await db.query(`DELETE FROM ork_agent_question_pending_replies WHERE question_id = $1`, [row.id]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'agent_question_answered', $2, $3::uuid, $4, $5::jsonb)`,
      [
        row.claim_id,
        answerText.slice(0, 500),
        actor.actorUserId,
        actor.actorLabel,
        JSON.stringify({ question_id: row.id, attachments: input.files?.length ?? 0 }),
      ],
    );
    await onOrkQuestionEscalationResolved(db, row.id);
    const fileRows = await db.query<{ id: string; name: string; byte_size: number; mime_type: string }>(
      `SELECT id::text, name, byte_size, mime_type FROM ork_agent_question_files WHERE question_id = $1`,
      [row.id],
    );
    return {
      row,
      actor,
      optionKey,
      optionLabel,
      answerText,
      kbUploadId,
      files: fileRows.rows,
      remember: input.remember,
    };
  });
  if (answered.kbUploadId) notifyKbAgent("upload_created", { upload_id: answered.kbUploadId });
  const b24Row = await pool.query<{ b24: string | null }>(
    `SELECT ${EFFECTIVE_USER_B24_SQL}::text AS b24 FROM users u
     LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id = $1::uuid`,
    [answered.actor.actorUserId],
  );
  const answeredB24 = b24Row.rows[0]?.b24 ? Number(b24Row.rows[0].b24) : null;
  const attachments = answered.files.map((f) => ({
    file_id: f.id,
    name: f.name,
    size: f.byte_size,
    mime: f.mime_type,
    kind: fileKind(f.mime_type),
  }));
  await enqueueAgentEvent(pool, buildDeliveryId(answered.row.id, "answered"), "question.answered", {
    event: "question.answered",
    question_id: answered.row.id,
    claim_b24_task_id: Number(answered.row.b24_task_id),
    claim_no: answered.row.claim_no,
    kind: answered.row.kind,
    option_key: answered.optionKey,
    option_label: answered.optionLabel,
    answer_text: answered.answerText,
    attachments,
    answered_by: { name: answered.actor.actorLabel, b24_user_id: answeredB24 },
    channel: input.channel,
    remember: answered.remember,
    test_mode: answered.row.test_mode,
  });
  await editAgentQuestionMessengerDeliveries(
    pool,
    answered.row.id,
    () => `Ответ принят: ${answered.answerText.slice(0, 200)} · ${shortPersonName(answered.actor.actorLabel)}`,
  );
  await writeOrkAudit(pool, {
    channel: "lk",
    action: "agent_question.answer",
    actorUserId: answered.actor.actorUserId,
    target: answered.row.id,
    details: { channel: input.channel },
  });
}

export async function resolveQuestionActor(
  db: Db,
  questionId: string,
  addresseeUserId: string,
  actor: OrkActor,
): Promise<{ actorUserId: string; actorLabel: string } | null> {
  if (actor.lkRole === "admin") {
    return { actorUserId: actor.userId, actorLabel: actor.fullName };
  }
  if (actor.userId === addresseeUserId) {
    return { actorUserId: actor.userId, actorLabel: actor.fullName };
  }
  const dep = await db.query(
    `SELECT 1 FROM user_work_settings ws
      WHERE ws.user_id = $1::uuid AND ws.absent AND ws.deputy_user_id = $2::uuid`,
    [addresseeUserId, actor.userId],
  );
  if (dep.rowCount) return { actorUserId: actor.userId, actorLabel: actor.fullName };
  return null;
}

export async function canReassignAgentQuestion(
  db: Db,
  questionId: string,
  actor: OrkActor,
): Promise<boolean> {
  if (actor.lkRole === "admin" || canEditOrkClaimSettings(actor)) return true;
  const r = await db.query<{ addressee_user_id: string }>(
    `SELECT addressee_user_id::text FROM ork_agent_questions WHERE id = $1 AND status = 'open'`,
    [questionId],
  );
  const addressee = r.rows[0]?.addressee_user_id;
  if (!addressee) return false;
  if (actor.userId === addressee) return true;
  const dep = await db.query(
    `SELECT 1 FROM user_work_settings ws WHERE ws.user_id = $1::uuid AND ws.absent AND ws.deputy_user_id = $2::uuid`,
    [addressee, actor.userId],
  );
  return (dep.rowCount ?? 0) > 0;
}

export async function reassignAgentQuestion(pool: Pool, questionId: string, actor: OrkActor, newUserId: string): Promise<void> {
  await withTx(pool, async (db) => {
    if (!(await canReassignAgentQuestion(db, questionId, actor))) {
      throw new OrkError(403, "FORBIDDEN", "Нет прав передать вопрос.");
    }
    const r = await db.query<{ status: string; claim_id: string; addressee_user_id: string }>(
      `SELECT status, claim_id::text, addressee_user_id::text FROM ork_agent_questions WHERE id = $1 FOR UPDATE`,
      [questionId],
    );
    const row = r.rows[0];
    if (!row || row.status !== "open") throw new OrkError(409, "NOT_OPEN", "Вопрос недоступен.");
    const ok = await db.query(`SELECT full_name FROM users WHERE id = $1::uuid AND status = 'active'`, [newUserId]);
    if (!ok.rowCount) throw new OrkError(422, "VALIDATION_ERROR", "Сотрудник недоступен.");
    const fromName = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [row.addressee_user_id]);
    const toName = ok.rows[0]!.full_name;
    await db.query(
      `UPDATE ork_agent_questions SET addressee_user_id = $2::uuid, addressee_source = 'reassigned',
        reminded_at = NULL, escalated_at = NULL, updated_at = NOW() WHERE id = $1`,
      [questionId, newUserId],
    );
    await db.query(`DELETE FROM ork_agent_question_pending_replies WHERE question_id = $1`, [questionId]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'agent_question_reassigned', $2, $3::uuid, $4, $5::jsonb)`,
      [row.claim_id, `Передано: ${toName}`, actor.userId, actor.fullName, JSON.stringify({ question_id: questionId })],
    );
    await enqueueAgentEvent(db, buildDeliveryId(questionId, "reassigned", Date.now()), "question.reassigned", {
      event: "question.reassigned",
      question_id: questionId,
      from: { name: fromName.rows[0]?.full_name ?? "" },
      to: { name: toName },
    });
  });
  const nameRow = await pool.query<{ full_name: string }>(
    `SELECT u.full_name FROM users u JOIN ork_agent_questions q ON q.addressee_user_id = u.id WHERE q.id = $1`,
    [questionId],
  );
  const newName = nameRow.rows[0]?.full_name ?? "";
  await editAgentQuestionMessengerDeliveries(pool, questionId, () => `Вопрос передан: ${newName}`);
  await enqueueAgentQuestionMessengerDeliveries(pool, questionId);
}

export async function remindAgentQuestionManual(pool: Pool, questionId: string, actor: OrkActor): Promise<void> {
  const r = await pool.query<{ reminded_at: Date | null; addressee_user_id: string; status: string }>(
    `SELECT reminded_at, addressee_user_id::text, status FROM ork_agent_questions WHERE id = $1`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row || row.status !== "open") throw new OrkError(409, "NOT_OPEN", "Вопрос недоступен.");
  if (actor.userId === row.addressee_user_id) throw new OrkError(403, "FORBIDDEN", "Адресату не нужно напоминать себе.");
  const last = await pool.query<{ last: Date | null }>(
    `SELECT MAX(created_at) AS last FROM ork_claim_events
      WHERE kind = 'agent_question_reminded' AND payload->>'question_id' = $1`,
    [questionId],
  );
  const lastAt = last.rows[0]?.last;
  if (lastAt && Date.now() - lastAt.getTime() < ORK_QUESTION_MANUAL_REMIND_COOLDOWN_MINUTES * 60_000) {
    throw new OrkError(429, "RATE_LIMIT", "Напоминание можно отправить не чаще одного раза в 10 минут.");
  }
  await enqueueAgentQuestionReminderMessenger(pool, questionId, `manual:${actor.userId}:${Date.now()}`);
  await pool.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
     SELECT claim_id, 'agent_question_reminded', 'Напоминание вручную', $2::uuid, $3, $4::jsonb
       FROM ork_agent_questions WHERE id = $1`,
    [questionId, actor.userId, actor.fullName, JSON.stringify({ question_id: questionId, manual: true })],
  );
}

export async function listAgentQuestionsForAgent(
  pool: Pool,
  status: "open" | "answered" | "cancelled" | null,
  since: string | null,
  includeArchived: boolean,
): Promise<unknown[]> {
  const r = await pool.query(
    `SELECT q.id, q.status, q.kind, q.stage, q.question, q.created_at, q.updated_at, q.answered_at,
            c.b24_task_id::text, c.claim_no
       FROM ork_agent_questions q JOIN ork_claims c ON c.id = q.claim_id
      WHERE ($1::text IS NULL OR q.status = $1) AND ($2::timestamptz IS NULL OR q.updated_at >= $2::timestamptz)
        AND ($3::boolean OR (c.archived_at IS NULL AND c.deleted_at IS NULL))
      ORDER BY q.updated_at DESC LIMIT 500`,
    [status, since, includeArchived],
  );
  return r.rows;
}

export async function getAgentQuestionForAgent(pool: Pool, questionId: string): Promise<Record<string, unknown> | null> {
  const r = await pool.query(
    `SELECT q.*, c.b24_task_id::text, c.claim_no FROM ork_agent_questions q JOIN ork_claims c ON c.id = q.claim_id WHERE q.id = $1`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const files = await pool.query(
    `SELECT id::text AS file_id, name, byte_size AS size, mime_type AS mime FROM ork_agent_question_files WHERE question_id = $1`,
    [questionId],
  );
  return { ...row, attachments: files.rows.map((f) => ({ ...f, kind: fileKind(String(f.mime)) })) };
}

export async function streamAgentQuestionFile(
  pool: Pool,
  questionId: string,
  fileId: string,
  res: Response,
): Promise<void> {
  const r = await pool.query<{ name: string; mime_type: string; content: Buffer }>(
    `SELECT f.name, f.mime_type, f.content FROM ork_agent_question_files f
      WHERE f.id = $1::uuid AND f.question_id = $2`,
    [fileId, questionId],
  );
  const row = r.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Файл не найден.");
  res.set("Content-Type", row.mime_type);
  res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`);
  res.send(row.content);
}

export { ORK_QUESTION_REMIND_MINUTES, ORK_QUESTION_ESCALATE_MINUTES };