import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setTanbotMaxMessageApiForTests, type TanbotMaxMessageApi } from "../../src/ork/messenger/tanbot-message-api";
import { processTanbotMaxNotificationOutbox } from "../../src/tanbot-max/outbox-worker";
import { loadTanbotMaxStage2Config } from "../../src/tanbot-max/stage2-config";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { getPool } from "../../src/db/pool";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const TANBOT_MAX_SECRET = "test-max-webhook-secret-min-16";
const AGENT_TOKEN = "agent-webhook-token-123";

type MaxCall = { kind: "send" | "edit" | "answer"; userId?: string; messageId?: string; text: string; buttons?: unknown };
type HookCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

const maxCalls: MaxCall[] = [];
const hookCalls: HookCall[] = [];
let hookStatus = 200;
let midSeq = 0;

const mockMax: TanbotMaxMessageApi = {
  async sendMessage({ userId, text, buttons }) {
    midSeq += 1;
    maxCalls.push({ kind: "send", userId: userId.toString(), messageId: `mid.${midSeq}`, text, buttons });
    return { ok: true, messageId: `mid.${midSeq}`, chatId: userId };
  },
  async editMessage({ messageId, text, buttons }) {
    maxCalls.push({ kind: "edit", messageId, text, buttons });
    return { ok: true };
  },
  async answerCallback({ notification }) {
    maxCalls.push({ kind: "answer", text: notification });
    return { ok: true };
  },
};

const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  hookCalls.push({ url: String(url), headers, body: JSON.parse(String(init?.body)) });
  return new Response("{}", { status: hookStatus });
}) as typeof fetch;

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function agent(method: "put" | "post" | "get", path: string, key = AGENT_KEY) {
  const r = request(app)[method](`/api/ork/v1${path}`).set("Content-Type", "application/json");
  return key ? r.set("Authorization", `Bearer ${key}`) : r;
}

function lk(method: "get" | "post" | "put" | "patch", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies[who]! });
}

function maxUpdate(body: Record<string, unknown>) {
  return request(app).post("/api/tanbot-max/webhook").set({ "Content-Type": "application/json", "x-max-bot-api-secret": TANBOT_MAX_SECRET }).send(body);
}

async function flushOrkMaxOutbox() {
  const loaded = loadTanbotMaxStage2Config();
  if (!loaded.ok) throw new Error(loaded.message);
  const transport = async (input: Parameters<typeof mockMax.sendMessage>[0] & { inlineButtons?: unknown }) => {
    const sent = await mockMax.sendMessage({ userId: input.userId, text: input.text, buttons: input.inlineButtons as never });
    return sent.ok ? { ok: true as const, result: { message: { body: { mid: sent.messageId } } } } : { ok: false as const, code: sent.code ?? "ERR", message: "fail", retryable: false };
  };
  await processTanbotMaxNotificationOutbox(db, loaded.config, transport as never, { deliveryEnabled: true, limit: 50 });
}

async function linkTanbotMax(lkUserId: string, maxUserId: number) {
  await db.query(
    `INSERT INTO tanbot_max_accounts (user_id, max_user_id, max_chat_id, max_username, notifications_enabled, linked_at)
     VALUES ($1::uuid, $2, $2, 'orktest', TRUE, NOW())
     ON CONFLICT (max_user_id) DO UPDATE SET user_id = EXCLUDED.user_id, notifications_enabled = TRUE, stopped_at = NULL`,
    [lkUserId, maxUserId],
  );
}

function callback(maxUserId: number, payload: string, callbackId: string) {
  return maxUpdate({ update_type: "message_callback", timestamp: Date.now(), callback: { callback_id: callbackId, payload, user: { user_id: maxUserId } }, message: { recipient: { chat_id: maxUserId, chat_type: "dialog" } } });
}

function textMsg(maxUserId: number, text: string, mid: string) {
  return maxUpdate({ update_type: "message_created", timestamp: Date.now(), message: { sender: { user_id: maxUserId }, recipient: { chat_id: maxUserId, chat_type: "dialog" }, body: { mid, text } } });
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: `ИП Бабич Э.Ю. ${taskId}`, inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Скляров", b24_id: 501 },
    fields: {
      realization_no: "Р-77", realization_date: "2026-12-01", appeal_date: "2026-12-10",
      product: `Пантеон термо295 860 лев. ${taskId}`, qty: 1,
      defect_reason: "Сердцевина нижнего замка залита клеем", client_requirement: "Замена",
      media: [{ name: "IMG_01.jpg", url: "https://optovik.bitrix24.ru/disk/IMG_01.jpg" }],
    },
    category: "VH", type: "defect", stage: "P4",
    sla: { client_reply_due: "2026-12-11T12:00:00+03:00", materials_due: "...", decision_due: "2026-12-11T18:00:00+03:00" },
    amount_estimate: 0, repeat_of: [],
    agent_blocks: [
      { agent: "intake", title: "Приёмщик", text: "Полнота: все поля есть", updated_at: "2026-12-10T12:00:00+03:00" },
      { agent: "classifier", title: "Классификатор", text: "ВХ, брак" },
    ],
    drafts: [{ kind: "client_reply", text: "Здравствуйте! Заменим сердцевину." }, { kind: "manager_task", text: "Отгрузить сердцевину" }],
    test_mode: true,
    ...over,
  };
}

function approvalBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    claim_b24_task_id: taskId, stage: "P4", approver_roles: ["ork_head"], approver_b24_ids: [111318],
    question: "Заменить сердцевину замка со склада после видео, брак вернуть? Тел. клиента +7 918 123-45-67",
    options: ["ok", "no", "edit"], amount: 0, draft_kind: "client_reply", draft_text: "Здравствуйте! Заменим сердцевину.",
    due_at: "2026-12-11T12:00:00+03:00", priority: "normal", ...over,
  };
}

async function decidedEvents(approvalId: string) {
  return hookCalls.filter((c) => c.body.event === "approval.decided" && c.body.approval_id === approvalId);
}

describe("ORK claims MVP", () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true", ORK_AGENT_API_KEY: AGENT_KEY, AGENT_WEBHOOK_URL: "http://127.0.0.1:9/agent-hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN, ORK_MESSENGER_DELIVERY_ENABLED: "true", ORK_PUBLIC_ORIGIN: "https://lk.tandoor.ru",
      TANBOT_MAX_ENABLED: "true", TANBOT_MAX_WEBHOOK_ENABLED: "true",
      TANBOT_MAX_BOT_TOKEN: "test-max-bot-token-32chars-minimum",
      TANBOT_MAX_WEBHOOK_SECRET: TANBOT_MAX_SECRET, TANBOT_MAX_BOT_USERNAME: "tandoor_test_bot",
      TANBOT_MAX_EXPECTED_USERNAME: "tandoor_test_bot",
      TANBOT_MAX_LINK_TOKEN_PEPPER: "test-max-link-pepper-min-16-chars",
    });
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 2 });
    const people: Array<[string, string, string]> = [
      ["ork", "Облучкова Ксения Михайловна", "manager"], ["rop", "Гончаренко Дмитрий", "rop"],
      ["mgrA", "Скляров Иван", "manager"], ["mgrB", "Петров Пётр", "manager"], ["admin", "Админ Тандор", "admin"],
      ["outsider", "Посторонний Сотрудник", "manager"],
    ];
    for (const [key, name, role] of people) {
      const email = `${key.toLowerCase()}@ork.test`;
      const u = await createTestUser({ databaseUrl: url, email, password: PASSWORD, fullName: name, role });
      users[key] = { id: u.id, email };
    }
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({ email: users[key]!.email, password: PASSWORD });
      assert.equal(res.status, 200, `login ${key}`);
      cookies[key] = res.headers["set-cookie"]![0]!.split(";")[0]!;
    }
    // Profiles through the admin API (roles + B24 ids).
    for (const [key, role, b24] of [["ork", "ork_head", 111318], ["rop", "sales_head", 12], ["mgrA", "client_manager", 501], ["mgrB", "client_manager", 502], ["admin", "ork_admin", 2]] as const) {
      const r = await lk("put", `/admin/profiles/${users[key]!.id}`, "admin").send({ ork_role: role, b24_user_id: b24 });
      assert.equal(r.status, 200, `profile ${key}: ${JSON.stringify(r.body)}`);
    }
    await db.query(`UPDATE ork_settings SET admin_notify_copy=TRUE, admin_notify_user_id=$1::uuid WHERE id=1`, [users.rop!.id]);
    setTanbotMaxMessageApiForTests(mockMax);
    await linkTanbotMax(users.ork!.id, 7001);
    await linkTanbotMax(users.rop!.id, 7002);
    setOrkWebhookFetchForTests(mockFetch);
  });

  after(async () => {
    setTanbotMaxMessageApiForTests(undefined);
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  beforeEach(() => {
    hookStatus = 200;
  });

  it("rejects missing or wrong Bearer key and non-admin profile management", async () => {
    assert.equal((await agent("get", "/approvals", "")).status, 401);
    const wrong = await agent("get", "/approvals", "wrong-key-wrong-key-wrong-key-wrong");
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, "UNAUTHORIZED");
    const r = await lk("put", `/admin/profiles/${users.outsider!.id}`, "ork").send({ ork_role: "ork_admin" });
    assert.equal(r.status, 403);
    assert.equal((await lk("get", "/inbox", "outsider")).status, 403);
  });

  it("uses tanbot MAX accounts from profile bindings", async () => {
    const row = await db.query("SELECT 1 FROM tanbot_max_accounts WHERE user_id = $1::uuid AND max_user_id = 7001", [users.ork!.id]);
    assert.equal(row.rowCount, 1);
  });

  it("criteria 1-4: claim card, MAX message, Ок → webhook once, Правка → comment", async () => {
    const put = await agent("put", "/claims/1056231").set("Idempotency-Key", "claim-1056231-v1").send(claimBody(1056231));
    assert.equal(put.status, 201, JSON.stringify(put.body));
    assert.match(put.body.lk_url, /^https:\/\/lk\.tandoor\.ru\/ork\/claims\/[0-9a-f-]{36}$/);
    const replay = await agent("put", "/claims/1056231").set("Idempotency-Key", "claim-1056231-v1").send(claimBody(1056231));
    assert.equal(replay.headers["idempotent-replayed"], "true");
    assert.deepEqual(replay.body, put.body);
    const conflict = await agent("put", "/claims/1056231").set("Idempotency-Key", "claim-1056231-v1").send(claimBody(1056231, { stage: "P5" }));
    assert.equal(conflict.status, 409);
    const claimId = put.body.claim_id as string;

    const card = await lk("get", `/claims/${claimId}`, "ork");
    assert.equal(card.status, 200);
    const f = card.body.claim.fields;
    for (const k of ["realization_no", "realization_date", "appeal_date", "product", "qty", "defect_reason", "client_requirement", "media"]) {
      assert.ok(k in f, `field ${k}`);
    }
    assert.equal(card.body.claim.agent_blocks.length, 2);
    assert.equal(card.body.claim.drafts.length, 2);
    assert.equal(card.body.claim.effective_test_mode, true);

    const t0 = Date.now();
    const created = await agent("post", "/approvals").set("Idempotency-Key", "apr-1056231-p4").send(approvalBody(1056231));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.status, "pending");
    const aprId = created.body.approval_id as string;
    const again = await agent("post", "/approvals").set("Idempotency-Key", "apr-1056231-p4").send(approvalBody(1056231));
    assert.equal(again.body.approval_id, aprId);
    await flushOrkMaxOutbox();
    const sent = maxCalls.filter((c) => c.kind === "send" && c.userId === "7001" && JSON.stringify(c.buttons ?? null).includes(aprId));
    assert.equal(sent.length, 1);
    assert.ok(Date.now() - t0 < 10_000);
    const msg = sent[0]!;
    assert.match(msg.text, /\[ТЕСТ\].*№6231 · ИП Бабич/s);
    assert.match(msg.text, /Этап:.*④ Решение по претензии/);
    assert.ok(!msg.text.includes("918"), "no phone in MAX");
    assert.ok(!msg.text.includes("231234567890"), "no INN in MAX");
    const payloads = JSON.stringify(msg.buttons);
    for (const d of ["ok", "no", "edit"]) assert.ok(payloads.includes(`ork:${aprId}:${d}`));
    assert.ok(payloads.includes(`/ork/claims/${claimId}`));

    const inbox = await lk("get", "/inbox", "ork");
    assert.equal(inbox.body.items.length, 1);

    const tOk = Date.now();
    const cbOk = await callback(7001, `ork:${aprId}:ok`, "cb-1");
    assert.equal(cbOk.status, 200, JSON.stringify(cbOk.body));
    const events = await waitFor(async () => {
      const e = await decidedEvents(aprId);
      return e.length ? e : null;
    });
    assert.ok(Date.now() - tOk < 5_000);
    const ev = events[0]!;
    assert.equal(ev.headers["x-pplx-automation-webhook-token"], AGENT_TOKEN);
    assert.match(ev.headers["x-pplx-webhook-delivery-id"]!, /^[A-Za-z0-9._:-]{1,128}$/);
    assert.equal(ev.headers["content-type"], "application/json");
    assert.equal(ev.body.decision, "ok");
    assert.equal(ev.body.channel, "max");
    assert.equal(ev.body.claim_b24_task_id, 1056231);
    assert.equal(ev.body.claim_no, "6231");
    assert.equal(ev.body.stage, "P4");
    assert.equal(ev.body.comment, "");
    assert.equal(ev.body.edited_draft_text, null);
    assert.deepEqual(ev.body.decided_by, { name: "Облучкова Ксения Михайловна", b24_id: 111318, role: "ork_specialist" });
    assert.match(String(ev.body.decided_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+03:00$/);
    const edit = maxCalls.find((c) => c.kind === "edit" && c.messageId === msg.messageId);
    assert.ok(edit, "MAX message edited");
    assert.match(edit!.text, /✔ Согласовано: Облучкова К\. М\. · \d{2}\.\d{2} \d{2}:\d{2}/);
    assert.equal(edit!.buttons, undefined, "buttons removed");

    // Repeated press: no second event, user informed.
    await callback(7001, `ork:${aprId}:ok`, "cb-2");
    await callback(7001, `ork:${aprId}:ok`, "cb-1"); // MAX redelivery of the same callback
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await decidedEvents(aprId)).length, 1);
    assert.equal(maxCalls.filter((c) => c.kind === "answer").at(-1)!.text, "Решение по этому запросу уже принято.");

    // Criterion 4: «Правка» → next text message becomes comment.
    const c2 = await agent("post", "/approvals").send(approvalBody(1056231, { question: "Вариант письма клиенту ок?" }));
    const apr2 = c2.body.approval_id as string;
    await flushOrkMaxOutbox();
    await callback(7001, `ork:${apr2}:edit`, "cb-3");
    assert.equal(maxCalls.filter((c) => c.kind === "send").at(-1)!.text, "Напишите правку одним сообщением.");
    await textMsg(7001, "Добавьте срок замены — 3 дня", "mid-text-1");
    const e2 = await waitFor(async () => (await decidedEvents(apr2))[0]);
    assert.equal(e2.body.decision, "edit");
    assert.equal(e2.body.comment, "Добавьте срок замены — 3 дня");
    assert.equal(e2.body.channel, "max");

    // «Нет» without a comment via "Без комментария".
    const c3 = await agent("post", "/approvals").send(approvalBody(1056231, { question: "Отказать?" }));
    const apr3 = c3.body.approval_id as string;
    await flushOrkMaxOutbox();
    await callback(7001, `ork:${apr3}:no`, "cb-4");
    await callback(7001, `ork:${apr3}:skip`, "cb-5");
    const e3 = await waitFor(async () => (await decidedEvents(apr3))[0]);
    assert.equal(e3.body.decision, "no");
    assert.equal(e3.body.comment, "");
  });

  it("criterion 5: decision from LK gives the same event with channel lk and edited draft", async () => {
    await agent("put", "/claims/1056232").send(claimBody(1056232));
    const c = await agent("post", "/approvals").send(approvalBody(1056232));
    const aprId = c.body.approval_id as string;
    const notMine = await lk("post", `/approvals/${aprId}/decision`, "rop").send({ decision: "ok" });
    assert.equal(notMine.status, 404);
    const r = await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok", edited_draft_text: "Здравствуйте! Заменим сердцевину за 3 дня." });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.result, "final");
    const ev = await waitFor(async () => (await decidedEvents(aprId))[0]);
    assert.equal(ev.body.channel, "lk");
    assert.equal(ev.body.decision, "ok");
    assert.equal(ev.body.edited_draft_text, "Здравствуйте! Заменим сердцевину за 3 дня.");
    const twice = await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    assert.equal(twice.status, 409);
    assert.equal((await decidedEvents(aprId)).length, 1);
  });

  it("criterion 6: unavailable agent → retries 1/5/30 min, then visible as failed", async () => {
    hookStatus = 503;
    await agent("put", "/claims/1056233").send(claimBody(1056233));
    const c = await agent("post", "/approvals").send(approvalBody(1056233));
    const aprId = c.body.approval_id as string;
    await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "no", comment: "Нет видео" });
    const row = () => db.query<{ id: string; status: string; attempts: number; mins: number; delivery_id: string }>(
      `SELECT id::text, status, attempts, ROUND(EXTRACT(EPOCH FROM (next_attempt_at - updated_at)) / 60)::int AS mins, delivery_id
         FROM ork_agent_webhook_outbox WHERE payload->>'approval_id' = $1`, [aprId]).then((r) => r.rows[0]!);
    await waitFor(async () => (await row()).attempts === 1);
    const delays: number[] = [(await row()).mins];
    const pool = getPool()!;
    for (let i = 0; i < 3; i += 1) {
      await db.query("UPDATE ork_agent_webhook_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE payload->>'approval_id' = $1", [aprId]);
      await deliverDueAgentEvents(pool);
      const r = await row();
      if (r.status === "pending") delays.push(r.mins);
    }
    assert.deepEqual(delays, [1, 5, 30]);
    const final = await row();
    assert.equal(final.status, "failed");
    assert.equal(final.attempts, 4);
    const ids = new Set(hookCalls.filter((h) => h.body.approval_id === aprId).map((h) => h.headers["x-pplx-webhook-delivery-id"]));
    assert.equal(ids.size, 1, "same delivery id on every retry");
    const admin = await lk("get", "/admin/webhooks?status=failed", "admin");
    assert.equal(admin.status, 200);
    assert.ok(admin.body.items.some((i: { delivery_id: string }) => i.delivery_id === final.delivery_id));
    hookStatus = 200;
    const retry = await lk("post", `/admin/webhooks/${final.id}/retry`, "admin").send({});
    assert.equal(retry.body.status, "delivered");
  });

  it("criterion 7: amount above threshold adds РОП; decided only after two Ок", async () => {
    await agent("put", "/claims/1056234").send(claimBody(1056234));
    const c = await agent("post", "/approvals").send(approvalBody(1056234, { amount: 35000 }));
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const aprId = c.body.approval_id as string;
    const approvers = await db.query<{ approver_slot: number; reason: string }>(
      "SELECT approver_slot, reason FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY approver_slot",
      [aprId],
    );
    assert.equal(approvers.rows.length, 2);
    assert.equal(approvers.rows[0]?.approver_slot, 1);
    assert.equal(approvers.rows[1]?.approver_slot, 2);
    assert.equal(approvers.rows[1]?.reason, "threshold");
    await flushOrkMaxOutbox();
    assert.ok(maxCalls.some((m) => m.kind === "send" && m.userId === "7002" && /Нужен второй ответ:.*порога/.test(m.text)));
    await callback(7001, `ork:${aprId}:ok`, "cb-7a");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await decidedEvents(aprId)).length, 0, "no event after first Ок");
    const st = await agent("get", "/approvals?status=pending");
    assert.ok(st.body.items.some((i: { approval_id: string }) => i.approval_id === aprId));
    await lk("post", `/approvals/${aprId}/decision`, "rop").send({ decision: "ok" });
    const ev = await waitFor(async () => (await decidedEvents(aprId))[0]);
    assert.equal(ev.body.decision, "ok");
    assert.equal((ev.body.approvals as unknown[]).length, 2);

    // Two approvers: any first answer leaves request open; after second, disagreement → second wins.
    await agent("put", "/claims/1056235").send(claimBody(1056235, { client: { name: "ТОП-клиент", is_top: true } }));
    const c2 = await agent("post", "/approvals").send(approvalBody(1056235));
    const apr2 = c2.body.approval_id as string;
    const second = await db.query("SELECT reason FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=2", [apr2]);
    assert.equal(second.rows[0]?.reason, "top_key");
  await lk("post", `/approvals/${apr2}/decision`, "ork").send({ decision: "ok" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await decidedEvents(apr2)).length, 0);
    await lk("post", `/approvals/${apr2}/decision`, "rop").send({ decision: "no", comment: "Не согласен" });
    const e2 = await waitFor(async () => (await decidedEvents(apr2))[0]);
    assert.equal(e2.body.decision, "no");
  });

  it("criterion 8: client_manager without approval role cannot browse claims; sees assigned approval only", async () => {
    await agent("put", "/claims/1056240").send(claimBody(1056240, { manager: { name: "Петров", b24_id: 502 } }));
    const own = await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056231");
    const foreign = await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056240");
    assert.equal((await lk("get", "/claims", "mgrA")).status, 403);
    assert.equal((await lk("get", `/claims/${foreign.rows[0]!.id}`, "mgrA")).status, 404);
    assert.equal((await lk("get", `/claims/${own.rows[0]!.id}`, "mgrA")).status, 404);
    const aprForMgr = await agent("post", "/approvals").send(approvalBody(1056240, { stage: "P4" }));
    const aprId = aprForMgr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.mgrA!.id],
    );
    assert.equal((await lk("get", `/claims/${foreign.rows[0]!.id}`, "mgrA")).status, 200);
    assert.equal((await lk("get", "/claims", "mgrB")).status, 403);
  });

  it("cancel, notify, log and claim.comment", async () => {
    await agent("put", "/claims/1056241").send(claimBody(1056241));
    const c = await agent("post", "/approvals").send(approvalBody(1056241));
    const aprId = c.body.approval_id as string;
    await flushOrkMaxOutbox();
    const cancel = await agent("post", `/approvals/${aprId}/cancel`).send({});
    assert.equal(cancel.body.status, "cancelled");
    assert.ok(maxCalls.some((m) => m.kind === "edit" && m.text.endsWith("Отменено")));
    await callback(7001, `ork:${aprId}:ok`, "cb-cancelled");
    assert.equal((await decidedEvents(aprId)).length, 0);

    const n = await agent("post", "/notify").send({ b24_user_id: 12, text: "Овчарову предложить замену створки, тел. 89181234567", claim_b24_task_id: 1056241 });
    assert.equal(n.status, 201);
    assert.equal(n.body.status, "sent");
    const note = maxCalls.filter((m) => m.kind === "send" && m.userId === "7002").at(-1)!;
    assert.ok(!note.text.includes("89181234567"));
    assert.ok(note.text.startsWith("[ТЕСТ]"));

    const log = await agent("post", "/claims/1056241/log").send({ text: "Запрошено видео у клиента" });
    assert.equal(log.status, 201);
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056241")).rows[0]!.id;
    const com = await lk("post", `/claims/${claimId}/comments`, "rop").send({ text: "Овчарову предложить замену створки" });
    assert.equal(com.status, 200);
    const ev = await waitFor(async () => hookCalls.find((h) => h.body.event === "claim.comment" && h.body.claim_b24_task_id === 1056241));
    assert.deepEqual(ev.body.author, { name: "Гончаренко Дмитрий", b24_id: 12, user_id: users.rop!.id });
    const card = await lk("get", `/claims/${claimId}`, "ork");
    const kinds = card.body.events.map((e: { kind: string }) => e.kind);
    for (const k of ["comment", "agent_log", "approval_cancelled", "approval_created", "claim_upsert"]) assert.ok(kinds.includes(k), k);

    const validation = await agent("post", "/approvals").send({ claim_b24_task_id: 1056241, stage: "ZZ", question: "?" });
    assert.equal(validation.status, 422);
    assert.ok(validation.body.error.code && validation.body.error.message);
  });

  it("criterion 2/11: two approvers — Ждёт второго, расхождение → побеждает второй", async () => {
    await agent("put", "/claims/1056250").send(claimBody(1056250));
    const c = await agent("post", "/approvals").send(approvalBody(1056250, { amount: 35000 }));
    const aprId = c.body.approval_id as string;
    await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    const partial = await lk("get", "/approvals?tab=waiting_second", "ork");
    assert.ok(partial.body.items.some((i: { id: string }) => i.id === aprId));
    await lk("post", `/approvals/${aprId}/decision`, "rop").send({ decision: "no", comment: "Не согласен" });
    const ev = await waitFor(async () => (await decidedEvents(aprId))[0]);
    assert.equal(ev.body.decision, "no");
  });

  it("criterion 5/8/9: deputy label in LK and закрытие держателя должности", async () => {
    const dep = users.rop!;
    const principal = users.ork!;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 111319, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_executor', b24_user_id=111319, active=TRUE`,
      [users.outsider!.id],
    );
    await db.query(
      `INSERT INTO user_work_settings (user_id, work_start, work_end, deputy_user_id, absent, urgent_outside_hours)
       VALUES ($1::uuid, '09:00', '18:00', $2::uuid, TRUE, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET deputy_user_id=$2::uuid, absent=TRUE`,
      [principal.id, dep.id],
    );
    await agent("put", "/claims/1056251").send(claimBody(1056251));
    const c1 = await agent("post", "/approvals").send(approvalBody(1056251, { question: "Заместитель решает вместо отсутствующего?" }));
    const aprDep = c1.body.approval_id as string;
    await lk("post", `/approvals/${aprDep}/decision`, "rop").send({ decision: "ok" });
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056251")).rows[0]!.id;
    const card = await lk("get", `/claims/${claimId}`, "ork");
    const labels = card.body.events.map((e: { actor_label: string }) => e.actor_label);
    assert.ok(labels.some((l: string) => /за/.test(l)), labels.join("|"));

    await agent("put", "/claims/1056252").send(claimBody(1056252));
    const c2 = await agent("post", "/approvals").send(approvalBody(1056252, { question: "Параллельные ОРК?" }));
    const aprPar = c2.body.approval_id as string;
    await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
       VALUES ($1, $2::uuid, 'ork_executor', 'requested', 1)
       ON CONFLICT DO NOTHING`,
      [aprPar, users.outsider!.id],
    );
    await lk("post", `/approvals/${aprPar}/decision`, "ork").send({ decision: "ok" });
    const peer = await db.query(
      `SELECT closed_without_decision, closed_note FROM ork_approval_approvers WHERE approval_id=$1 AND user_id=$2::uuid`,
      [aprPar, users.outsider!.id],
    );
    assert.equal(peer.rows[0]?.closed_without_decision, true);
    assert.match(String(peer.rows[0]?.closed_note), /Ответил/);
    await db.query(`UPDATE user_work_settings SET absent=FALSE, deputy_user_id=NULL WHERE user_id=$1::uuid`, [principal.id]);
  });

  it("criteria 9–11: settings audit and approver options", async () => {
    const opts = await lk("get", "/settings/approver-options", "admin");
    assert.equal(opts.status, 200);
    assert.ok(opts.body.positions.some((p: { label: string }) => p.label.includes("ОРК")));
    const before = await lk("get", "/settings/approvals-audit", "admin");
    const n0 = before.body.items.length;
    await lk("put", "/settings/approvals/P4", "admin").send({ approver_kind: "role", approver_role: "ork_specialist" });
    const after = await lk("get", "/settings/approvals-audit", "admin");
    assert.ok(after.body.items.length >= n0);
    assert.ok(after.body.items.some((r: { target: string }) => r.target === "P4"));
  });

  it("criterion 11a: client zone — two managers, unknown client hidden", async () => {
    await agent("put", "/claims/1056260").send(claimBody(1056260, { manager: { name: "A", b24_id: 501 } }));
    await agent("put", "/claims/1056261").send(claimBody(1056261, { manager: { name: "B", b24_id: 502 } }));
    const idA = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056260")).rows[0]!.id;
    const idB = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056261")).rows[0]!.id;
    assert.equal((await lk("get", `/claims/${idB}`, "mgrA")).status, 404);
    assert.equal((await lk("get", `/claims/${idA}`, "mgrA")).status, 404);
    const listMgr = await lk("get", "/claims", "mgrB");
    assert.equal(listMgr.status, 403);
  });

  it("stage 1b: notify returns 201 for b24 2, 12, 111318", async () => {
    for (const b24 of [2, 12, 111318]) {
      const r = await agent("post", "/notify").send({ b24_user_id: b24, text: `Тест ${b24}`, claim_b24_task_id: 1056241 });
      assert.equal(r.status, 201, `b24 ${b24}`);
    }
  });

  it("stage 1b: amount exactly on threshold adds second approver (different users on slots)", async () => {
    await db.query(`UPDATE ork_profiles SET active=FALSE WHERE user_id=$1::uuid`, [users.outsider!.id]);
    await agent("put", "/claims/1056270").send(claimBody(1056270, { stage: "P4" }));
    const atThreshold = await agent("post", "/approvals").send(approvalBody(1056270, { amount: 20000 }));
    assert.equal(atThreshold.status, 201);
    const thrId = atThreshold.body.approval_id as string;
    const thrApprovers = await db.query<{ user_id: string; approver_slot: number }>(
      "SELECT user_id::text, approver_slot FROM ork_approval_approvers WHERE approval_id=$1 ORDER BY approver_slot, user_id",
      [thrId],
    );
    const slot1 = thrApprovers.rows.filter((r) => r.approver_slot === 1);
    const slot2 = thrApprovers.rows.filter((r) => r.approver_slot === 2);
    assert.ok(slot1.length >= 1 && slot2.length >= 1, "second slot required at threshold");
    assert.notEqual(slot1[0]!.user_id, slot2[0]!.user_id, "slots assign different people");
    const list = await agent("get", "/approvals?status=pending");
    const item = (list.body.items as Array<{ approval_id: string; reason_second: string | null }>).find((i) => i.approval_id === thrId);
    assert.equal(item?.reason_second, "threshold");
  });

  it("stage 1b: M4 approvers are ROP only (no ORK slot)", async () => {
    await agent("put", "/claims/1056272").send(claimBody(1056272, { stage: "M4" }));
    const m4 = await agent("post", "/approvals").send(approvalBody(1056272, { stage: "M4" }));
    const rows = await db.query<{ ork_role: string | null; approver_slot: number }>(
      `SELECT p.ork_role, aa.approver_slot FROM ork_approval_approvers aa
        JOIN ork_profiles p ON p.user_id=aa.user_id WHERE aa.approval_id=$1`,
      [m4.body.approval_id],
    );
    assert.ok(rows.rows.length >= 1);
    assert.ok(rows.rows.every((r) => r.ork_role === "sales_head"));
    assert.ok(rows.rows.every((r) => r.approver_slot === 1));
  });

  it("stage 1b: M5_KEY approvers are ROP only", async () => {
    await agent("put", "/claims/1056273").send(claimBody(1056273, { stage: "M5", client: { name: "Ключевой", is_key: true } }));
    const m5 = await agent("post", "/approvals").send(approvalBody(1056273, { stage: "M5" }));
    const rows = await db.query<{ ork_role: string }>(
      `SELECT p.ork_role FROM ork_approval_approvers aa JOIN ork_profiles p ON p.user_id=aa.user_id WHERE aa.approval_id=$1`,
      [m5.body.approval_id],
    );
    assert.ok(rows.rows.every((r) => r.ork_role === "sales_head"));
    assert.ok(!(await db.query("SELECT 1 FROM ork_approval_approvers WHERE approval_id=$1 AND approver_slot=2", [m5.body.approval_id])).rowCount);
  });

  it("stage 1b: approval.cancelled webhook", async () => {
    await agent("put", "/claims/1056274").send(claimBody(1056274));
    const c = await agent("post", "/approvals").send(approvalBody(1056274));
    const cancel = await agent("post", `/approvals/${c.body.approval_id}/cancel`).send({});
    assert.equal(cancel.status, 200);
    await waitFor(async () => hookCalls.find((h) => h.body.event === "approval.cancelled" && h.body.approval_id === c.body.approval_id));
  });

  it("stage 1b: approval.decided webhook retries share one delivery-id", async () => {
    const before = hookCalls.length;
    hookStatus = 503;
    await agent("put", "/claims/1056275").send(claimBody(1056275));
    const c = await agent("post", "/approvals").send(approvalBody(1056275));
    const aprId = c.body.approval_id as string;
    await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    const pool = getPool()!;
    for (let i = 0; i < 2; i += 1) {
      await db.query("UPDATE ork_agent_webhook_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE payload->>'approval_id' = $1", [aprId]);
      await deliverDueAgentEvents(pool);
    }
    const decided = hookCalls.slice(before).filter((h) => h.body.event === "approval.decided" && h.body.approval_id === aprId);
    assert.ok(decided.length >= 2, "at least two delivery attempts");
    const ids = new Set(decided.map((h) => h.headers["x-pplx-webhook-delivery-id"]));
    assert.equal(ids.size, 1);
    hookStatus = 200;
  });

  it("stage 1b: webhook delivery journal exposes HTTP status codes", async () => {
    const journal = await lk("get", "/settings/webhook-deliveries", "admin");
    assert.equal(journal.status, 200);
    assert.ok(Array.isArray(journal.body.items));
    assert.ok(
      journal.body.items.some((r: { last_http_status: number | null }) => r.last_http_status === 200 || r.last_http_status === 503),
      "journal lists response codes",
    );
  });

  it("stage 1b: webhook delivery journal includes claim_no without payload", async () => {
    const claim = await db.query<{ claim_no: string; b24: string }>(
      "SELECT claim_no, b24_task_id::text AS b24 FROM ork_claims WHERE b24_task_id = 1056275 LIMIT 1",
    );
    assert.ok(claim.rowCount, "fixture claim");
    const claimNo = claim.rows[0]!.claim_no;
    const b24 = claim.rows[0]!.b24;
    await db.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, delivered_at)
       VALUES ('journal-claim-no-payload', 'claim.taken', $1::jsonb, 'delivered', NOW()),
              ('journal-claim-no-lookup', 'approval.decided', $2::jsonb, 'delivered', NOW()),
              ('journal-ping-no-claim', 'ping', '{"event":"ping","test_mode":true}'::jsonb, 'delivered', NOW())`,
      [
        JSON.stringify({ event: "claim.taken", claim_b24_task_id: Number(b24), claim_no: claimNo }),
        JSON.stringify({ event: "approval.decided", claim_b24_task_id: Number(b24) }),
      ],
    );
    try {
      const journal = await lk("get", "/settings/webhook-deliveries", "admin");
      assert.equal(journal.status, 200);
      const fromPayload = journal.body.items.find((r: { delivery_id: string }) => r.delivery_id === "journal-claim-no-payload");
      assert.ok(fromPayload);
      assert.equal(fromPayload.claim_no, claimNo);
      assert.equal("payload" in fromPayload, false);
      const fromLookup = journal.body.items.find((r: { delivery_id: string }) => r.delivery_id === "journal-claim-no-lookup");
      assert.ok(fromLookup);
      assert.equal(fromLookup.claim_no, claimNo);
      const claimEvent = journal.body.items.find(
        (r: { event_type: string; claim_no: string | null }) => r.event_type === "approval.decided" && r.claim_no === claimNo,
      );
      assert.ok(claimEvent, "real approval.decided row has claim_no");
      for (const row of journal.body.items as Record<string, unknown>[]) {
        assert.equal("payload" in row, false);
      }
      const pingJournal = await lk("get", "/settings/webhook-deliveries?event=ping", "admin");
      assert.equal(pingJournal.status, 200);
      const pingRow = pingJournal.body.items.find((r: { delivery_id: string }) => r.delivery_id === "journal-ping-no-claim");
      assert.ok(pingRow, "ping row");
      assert.equal(pingRow.claim_no, null);
    } finally {
      await db.query(
        "DELETE FROM ork_agent_webhook_outbox WHERE delivery_id IN ('journal-claim-no-payload', 'journal-claim-no-lookup', 'journal-ping-no-claim')",
      );
    }
  });

  it("stage 1b: admin webhook ping has test_mode true", async () => {
    const before = hookCalls.length;
    hookStatus = 200;
    const ping = await lk("post", "/settings/webhook-test", "admin").send({});
    assert.equal(ping.status, 200);
    const ev = await waitFor(async () => hookCalls.slice(before).find((h) => h.body.event === "ping"));
    assert.equal(ev.body.test_mode, true);
  });

  it("stage 1b: admin copy inbox without messenger delivery (/ork/approvals?tab=copies)", async () => {
    const prev = process.env.ORK_MESSENGER_DELIVERY_ENABLED;
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = "false";
    const inboxBefore = await db.query<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM ork_admin_copy_inbox WHERE user_id=$1::uuid",
      [users.rop!.id],
    );
    const n0 = Number(inboxBefore.rows[0]?.n ?? 0);
    await agent("put", "/claims/1056276").send(claimBody(1056276));
    const c = await agent("post", "/approvals").send(approvalBody(1056276, { question: "Копия в ЛК без MAX?" }));
    assert.equal(c.status, 201);
    const n1 = Number((await db.query<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM ork_admin_copy_inbox WHERE user_id=$1::uuid",
      [users.rop!.id],
    )).rows[0]?.n ?? 0);
    assert.ok(n1 > n0, "ork_admin_copy_inbox row created when messenger delivery disabled");
    const copies = await lk("get", "/approvals?tab=copies", "rop");
    assert.equal(copies.status, 200);
    assert.ok(copies.body.items.some((i: { summary: string }) => /Копия в ЛК/.test(i.summary)), "GET /api/ork/approvals?tab=copies");
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = prev ?? "true";
  });

  it("claim card GET: stage history and badges for ORK team; approver without extra fields", async () => {
    await agent("put", "/claims/1056280").send(
      claimBody(1056280, {
        client: { name: "ТОП клиент", inn: "239999999991", phone: "+7 900 000-00-01", is_top: true, is_key: true },
        stage: "P1",
        repeat_of: [],
      }),
    );
    await agent("put", "/claims/1056280").send(
      claimBody(1056280, {
        stage: "P2",
        client: { name: "ТОП клиент", inn: "239999999991", phone: "+7 900 000-00-01", is_top: true, is_key: true },
      }),
    );
    await agent("put", "/claims/1056281").send(
      claimBody(1056281, {
        client: { name: "ТОП клиент", inn: "239999999991", phone: "+7 900 000-00-01", is_top: true, is_key: false },
        stage: "P1",
      }),
    );
    const ids = await db.query<{ id: string; b24: string }>(
      "SELECT id::text, b24_task_id::text AS b24 FROM ork_claims WHERE b24_task_id IN (1056280, 1056281) ORDER BY b24_task_id",
    );
    const idMain = ids.rows.find((r) => r.b24 === "1056280")!.id;
    const idOther = ids.rows.find((r) => r.b24 === "1056281")!.id;
    const team = await lk("get", `/claims/${idMain}`, "ork");
    assert.equal(team.status, 200);
    assert.equal(team.body.card_mode, "full");
    assert.equal(team.body.claim_badges.top, true);
    assert.equal(team.body.claim_badges.key, true);
    assert.ok(team.body.stage_history.length >= 2);
    assert.ok(team.body.stage_scale.some((s: { title: string }) => s.title === "Ветка не нужна"));

    const apr = await agent("post", "/approvals").send(approvalBody(1056280, { question: "Согласуете?" }));
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.mgrB!.id],
    );
    const guid = "b2000000-0000-4000-8000-000000009902";
    await db.query(`UPDATE ork_claims SET lk_client_guid = $2::uuid WHERE id = ANY($1::uuid[])`, [[idMain, idOther], guid]);
    const similarCard = await lk("get", `/claims/${idMain}`, "ork");
    assert.ok(similarCard.body.similar_cases.some((s: { id: string }) => s.id === idOther));

    const approver = await lk("get", `/claims/${idMain}`, "mgrB");
    assert.equal(approver.status, 200);
    assert.equal(approver.body.card_mode, "approver");
    assert.equal(approver.body.claim_badges, null);
    assert.deepEqual(approver.body.similar_cases, []);
    assert.deepEqual(approver.body.stage_history, []);

    const foreignCard = await lk("get", `/claims/${idOther}`, "mgrB");
    assert.equal(foreignCard.status, 404);
  });

  it("claim card agent_link: approver null; full view keeps link on closed claim", async () => {
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    await db.query(`DELETE FROM ork_agent_webhook_outbox WHERE delivery_id = 'agent-link-card-fail'`);
    await db.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, attempts, last_http_status, created_at)
       VALUES ('agent-link-card-fail', 'ping', '{}'::jsonb, 'failed', 1, 502, NOW())`,
    );
    const taskId = 1056297;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [taskId])).rows[0]!.id;
    const apr = await agent("post", "/approvals").send(approvalBody(taskId, { question: "Согласование связи?" }));
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.mgrB!.id],
    );
    const approverCard = await lk("get", `/claims/${claimId}`, "mgrB");
    assert.equal(approverCard.status, 200);
    assert.equal(approverCard.body.card_mode, "approver");
    assert.equal(approverCard.body.agent_link, null);

    const fullOpen = await lk("get", `/claims/${claimId}`, "ork");
    assert.ok(fullOpen.body.agent_link);
    assert.equal(fullOpen.body.agent_link.healthy, false);

    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    const fullClosed = await lk("get", `/claims/${claimId}`, "ork");
    assert.equal(fullClosed.body.card_mode, "full");
    assert.ok(fullClosed.body.agent_link);
    assert.equal(fullClosed.body.agent_link.healthy, false);
  });

  it("claim card GET: repeat_of b24 ids resolve similar repeat without 500", async () => {
    await agent("put", "/claims/1056282").send(claimBody(1056282));
    await agent("put", "/claims/1056283").send(claimBody(1056283));
    const priorId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056282")).rows[0]!.id;
    await agent("put", "/claims/1056283").send(claimBody(1056283, { repeat_of: [1056282] }));
    const mainId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056283")).rows[0]!.id;
    const card = await lk("get", `/claims/${mainId}`, "ork");
    assert.equal(card.status, 200);
    assert.ok(card.body.similar_cases.some((s: { id: string; relation: string }) => s.id === priorId && s.relation === "repeat"));
  });

  it("claim card expert badge: project_expert comment or approver only", async () => {
    const noExpert = await agent("put", "/claims/1056284").send(claimBody(1056284, { stage: "P3" }));
    assert.ok(noExpert.status === 200 || noExpert.status === 201);
    const idPlain = noExpert.body.claim_id as string;
    const plainCard = await lk("get", `/claims/${idPlain}`, "ork");
    assert.equal(plainCard.body.claim_badges.expert, false);

    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories)
       VALUES ($1::uuid, 'project_expert', 88077, TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', expert_categories=ARRAY['VH']::text[], active=TRUE`,
      [users.outsider!.id],
    );
    await agent("put", "/claims/1056285").send(claimBody(1056285));
    const idC = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056285")).rows[0]!.id;
    await lk("post", `/claims/${idC}/comments`, "outsider").send({ text: "Мнение эксперта" });
    const withComment = await lk("get", `/claims/${idC}`, "ork");
    assert.equal(withComment.body.claim_badges.expert, true);

    await agent("put", "/claims/1056286").send(claimBody(1056286));
    const apr = await agent("post", "/approvals").send(
      approvalBody(1056286, { question: "Экспертное согласование?" }),
    );
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.outsider!.id],
    );
    const idApr = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1056286")).rows[0]!.id;
    const withApprover = await lk("get", `/claims/${idApr}`, "ork");
    assert.equal(withApprover.body.claim_badges.expert, true);
  });

  it("GET /claims list: fields, tabs, expert hides contacts", async () => {
    const taskMeta = 10_562_90;
    await agent("put", `/claims/${taskMeta}`).send(claimBody(taskMeta, {
      cause: "factory",
      fault: "warehouse",
      decision: "satisfy",
      factory: "Linea",
      defect: "Скол эмали",
      business_line: "opt",
      fields: { product: "Дверь X" },
    }));
    const list = await lk("get", "/claims", "ork");
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.items));
    assert.ok(list.body.tabs && typeof list.body.tabs.open === "number");
    const row = list.body.items.find((i: { num: string }) => String(i.num) === String(taskMeta).slice(-4)) as Record<string, unknown> | undefined;
    assert.ok(row, "claim in list");
    assert.equal(row.cause, "Фабрика");
    assert.equal(row.fault, "Склад");
    assert.equal(row.decision, "Удовлетворить");
    assert.equal(row.factory, "Linea");
    assert.ok(row.inn);

    const partial = await agent("put", `/claims/${taskMeta}`).send({ claim_no: String(taskMeta).slice(-4), fields: { product: "Дверь X2" } });
    assert.equal(partial.status, 200);
    const list2 = await lk("get", "/claims", "ork");
    const row2 = list2.body.items.find((i: { num: string }) => String(i.num) === String(taskMeta).slice(-4)) as Record<string, unknown>;
    assert.equal(row2.cause, "Фабрика");
    assert.equal(row2.product, "Дверь X2");

    const bad = await agent("put", `/claims/${taskMeta}`).send({ claim_no: String(taskMeta).slice(-4), cause: "unknown" });
    assert.equal(bad.status, 422);

    assert.equal((await lk("get", "/claims", "mgrA")).status, 403);
  });

  it("GET /claims truncated when over list cap", async () => {
    const prev = process.env.ORK_CLAIMS_LIST_MAX_TEST;
    process.env.ORK_CLAIMS_LIST_MAX_TEST = "3";
    try {
      for (let i = 0; i < 5; i += 1) {
        const tid = 10_563_00 + i;
        await agent("put", `/claims/${tid}`).send(claimBody(tid, { claim_no: "T" + i }));
      }
      const list = await lk("get", "/claims", "ork");
      assert.equal(list.status, 200);
      assert.equal(list.body.truncated, true);
      assert.equal(list.body.items.length, 3);
    } finally {
      if (prev === undefined) delete process.env.ORK_CLAIMS_LIST_MAX_TEST;
      else process.env.ORK_CLAIMS_LIST_MAX_TEST = prev;
    }
  });

  it("GET /claims role visibility unchanged", async () => {
    const headList = await lk("get", "/claims", "ork");
    assert.equal(headList.status, 200);
    const headIds = (headList.body.items as { id: string }[]).map((i) => i.id).sort();

    for (const who of ["ork", "admin", "rop"] as const) {
      assert.equal((await lk("get", "/claims", who)).status, 200, who);
    }
    assert.equal((await lk("get", "/claims", "mgrA")).status, 403);

    const ropList = await lk("get", "/claims", "rop");
    assert.equal(ropList.status, 200);
    const ropIds = (ropList.body.items as { id: string }[]).map((i) => i.id).sort();
    assert.deepEqual(ropIds, headIds, "sales_head (director) list matches ork_head (full view)");

    const listVisExecutorB24 = 993_319;
    const execUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "claims-list-executor@ork.test",
      password: PASSWORD,
      fullName: "Список Видимость Исполнитель",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', $2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_executor', b24_user_id=$2, active=TRUE`,
      [execUser.id, listVisExecutorB24],
    );
    const execLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "claims-list-executor@ork.test", password: PASSWORD });
    assert.equal(execLogin.status, 200);
    const execCookie = execLogin.headers["set-cookie"]![0]!.split(";")[0]!;
    const execList = await request(app)
      .get("/api/ork/claims")
      .set({ Origin: ORIGIN, Cookie: execCookie });
    assert.equal(execList.status, 200);
    const execIds = (execList.body.items as { id: string }[]).map((i) => i.id).sort();
    assert.deepEqual(execIds, headIds, "ork_executor list matches ork_head (full view)");

    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, expert_categories)
       VALUES ($1::uuid, 'project_expert', TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', active=TRUE, expert_categories=ARRAY['VH']::text[]`,
      [users.outsider!.id],
    );
    assert.equal((await lk("get", "/claims", "outsider")).status, 200);
  });

  it("GET /claims p4_at and distinct resolution duration per group", async () => {
    const tidA = 10_562_90;
    const tidB = 10_562_91;
    const tidC = 10_562_92;
    await agent("put", `/claims/${tidA}`).send(claimBody(tidA, { stage: "P3", manager: { name: "Сводка А", b24_id: 601 } }));
    await agent("put", `/claims/${tidB}`).send(claimBody(tidB, { stage: "P3", manager: { name: "Сводка Б", b24_id: 602 } }));
    await agent("put", `/claims/${tidC}`).send(claimBody(tidC, { stage: "P3", manager: { name: "Сводка А", b24_id: 601 } }));

    const ids = await db.query<{ id: string; b24_task_id: string }>(
      `SELECT id::text, b24_task_id::text FROM ork_claims WHERE b24_task_id = ANY($1::bigint[])`,
      [[tidA, tidB, tidC]],
    );
    const idByTask = Object.fromEntries(ids.rows.map((r) => [r.b24_task_id, r.id]));
    const created = "2026-12-01T10:00:00+03:00";
    for (const id of Object.values(idByTask)) {
      await db.query(`UPDATE ork_claims SET appeal_created_at = $2::timestamptz WHERE id = $1::uuid`, [id, created]);
    }
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, created_at)
       VALUES ($1::uuid, 'claim_upsert', 'P4', 'test', '{"stage":"P4"}'::jsonb, $2::timestamptz)`,
      [idByTask[String(tidA)], "2026-12-02T10:00:00+03:00"],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, created_at)
       VALUES ($1::uuid, 'claim_upsert', 'P4', 'test', '{"stage":"P4"}'::jsonb, $2::timestamptz)`,
      [idByTask[String(tidB)], "2026-12-06T10:00:00+03:00"],
    );
    await db.query(`UPDATE ork_claims SET stage = 'P4' WHERE id = $1::uuid`, [idByTask[String(tidA)]]);
    await db.query(`UPDATE ork_claims SET stage = 'P4' WHERE id = $1::uuid`, [idByTask[String(tidB)]]);

    const list = await lk("get", "/claims", "ork");
    assert.equal(list.status, 200);
    type Row = { num: string; mgr: string; created: string; p4_at: string | null };
    const items = list.body.items as Row[];
    const rowA = items.find((i) => i.num === String(tidA).slice(-4));
    const rowB = items.find((i) => i.num === String(tidB).slice(-4));
    const rowC = items.find((i) => i.num === String(tidC).slice(-4));
    assert.ok(rowA?.p4_at);
    assert.ok(rowB?.p4_at);
    assert.equal(rowC?.p4_at, null);

    const dur = (row: Row) => new Date(row.p4_at!).getTime() - new Date(row.created).getTime();
    assert.ok(Math.abs(dur(rowA!) - dur(rowB!)) > 12 * 3600 * 1000);

    const avgP4Ms = (rows: Row[]) => {
      let acc = 0;
      let n = 0;
      for (const row of rows) {
        if (!row.p4_at) continue;
        const ms = new Date(row.p4_at).getTime() - new Date(row.created).getTime();
        if (ms > 0) { acc += ms; n += 1; }
      }
      return n ? acc / n : null;
    };

    const avgMgrA = avgP4Ms(items.filter((i) => i.mgr === "Сводка А"));
    const avgMgrB = avgP4Ms(items.filter((i) => i.mgr === "Сводка Б"));
    assert.ok(avgMgrA != null && avgMgrB != null);
    assert.ok(Math.abs(avgMgrA - avgMgrB) > 12 * 3600 * 1000);
    assert.equal(avgP4Ms(items.filter((i) => i.num === rowC!.num)), null);
  });

  it("GET /claims expert list hides inn, phone and resp", async () => {
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, expert_categories)
       VALUES ($1::uuid, 'project_expert', TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', expert_categories=ARRAY['VH']::text[]`,
      [users.outsider!.id],
    );
    const list = await lk("get", "/claims", "outsider");
    assert.equal(list.status, 200);
    const row = list.body.items.find((i: { category: string }) => i.category === "VH") as Record<string, unknown> | undefined;
    if (row) {
      assert.equal(row.inn, null);
      assert.equal(row.phone, null);
      assert.equal(row.resp, null);
    }
  });

  it("approvals: agent_code, stage_title on GET, webhook approval.decided", async () => {
    await agent("put", "/claims/1056290").send(claimBody(1056290, { stage: "F1", category: "VH" }));
    const bad = await agent("post", "/approvals").send(approvalBody(1056290, { agent_code: "not_an_agent" }));
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error.code, "VALIDATION_ERROR");
    const created = await agent("post", "/approvals").send(
      approvalBody(1056290, { stage: "F1", agent_code: "expert_vh", question: "Согласуете запрос на фабрику?" }),
    );
    assert.equal(created.status, 201);
    const aprId = created.body.approval_id as string;
    const list = await agent("get", "/approvals?status=pending");
    const item = list.body.items.find((i: { approval_id: string }) => i.approval_id === aprId);
    assert.ok(item);
    assert.match(item.stage_title, /Ф1 · Запрос на фабрику/);
    assert.equal(item.agent_title, "Эксперт по входным дверям");
    maxCalls.length = 0;
    await flushOrkMaxOutbox();
    const sent = maxCalls.find((c) => c.kind === "send" && c.text.includes("Согласуете запрос"));
    assert.ok(sent);
    assert.match(sent.text, /Этап:.*Ф1 · Запрос на фабрику/);
    const claimGet = await agent("get", "/claims/1056290");
    assert.match(claimGet.body.stage_title, /Ф1/);
    hookCalls.length = 0;
    const cbOk = await callback(7001, `ork:${aprId}:ok`, `cb-stage-${aprId}`);
    assert.equal(cbOk.status, 200);
    await waitFor(async () => hookCalls.some((h) => h.body.event === "approval.decided"), 8000);
    const decided = hookCalls.find((h) => h.body.event === "approval.decided" && h.body.approval_id === aprId);
    assert.ok(decided);
    assert.match(String(decided.body.stage_title), /Ф1/);
  });

  it("claim card: decided draft approval updates enriched draft status", async () => {
    const taskId = 10_562_95;
    const put = await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, { drafts: [{ kind: "client_reply", text: "Здравствуйте! Заменим сердцевину." }] }),
    );
    assert.equal(put.status, 201, JSON.stringify(put.body));
    const claimId = put.body.claim_id as string;
    const before = await lk("get", `/claims/${claimId}`, "ork");
    assert.equal(before.body.pending_draft_action?.kind, "client_reply");
    assert.equal(before.body.enriched_drafts[0]!.status, "draft");

    const created = await agent("post", "/approvals").send(approvalBody(taskId));
    const aprId = created.body.approval_id as string;
    const during = await lk("get", `/claims/${claimId}`, "ork");
    const clientDuring = during.body.enriched_drafts.find((d: { kind: string }) => d.kind === "client_reply");
    assert.equal(clientDuring.status, "pending");
    assert.equal(clientDuring.linked_approval_id, aprId);
    assert.equal(during.body.pending_draft_action, null);

    await lk("post", `/approvals/${aprId}/decision`, "ork").send({ decision: "ok" });
    const afterOk = await lk("get", `/claims/${claimId}`, "ork");
    const clientOk = afterOk.body.enriched_drafts.find((d: { kind: string }) => d.kind === "client_reply");
    assert.equal(clientOk.status, "agreed");
    assert.equal(clientOk.final_text, "Здравствуйте! Заменим сердцевину.");
    assert.equal(afterOk.body.pending_draft_action, null);

    const aprNo = (await agent("post", "/approvals").send(approvalBody(taskId, { draft_kind: "client_reply", question: "Отклонить?" })))
      .body.approval_id as string;
    await lk("post", `/approvals/${aprNo}/decision`, "ork").send({ decision: "no" });
    const afterNo = await lk("get", `/claims/${claimId}`, "ork");
    const clientNo = afterNo.body.enriched_drafts.find((d: { kind: string }) => d.kind === "client_reply");
    assert.equal(clientNo.status, "rejected");

    await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, { drafts: [{ kind: "client_reply", text: "Агент прислал новую версию письма." }] }),
    );
    const afterRewrite = await lk("get", `/claims/${claimId}`, "ork");
    const clientNew = afterRewrite.body.enriched_drafts.find((d: { kind: string }) => d.kind === "client_reply");
    assert.equal(clientNew.status, "draft");
    assert.equal(afterRewrite.body.pending_draft_action?.kind, "client_reply");
  });

  it("claim card exposes agent_work and persists agent block extensions", async () => {
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, active) VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', TRUE)
       ON CONFLICT (code) DO UPDATE SET responsibility = EXCLUDED.responsibility`,
    );
    const taskId = 10_562_96;
    const put = await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, {
        stage: "P4",
        current_agent_code: "coordinator",
        agent_blocks: [
          {
            agent: "coordinator",
            title: "Координатор",
            task: "Подготовить решение",
            status: "working",
            kind: "proposal",
            text: "Предлагаем замену.",
            updated_at: "2026-12-10T12:00:00+03:00",
          },
        ],
      }),
    );
    assert.equal(put.status, 201);
    const claimId = put.body.claim_id as string;
    const card = await lk("get", `/claims/${claimId}`, "ork");
    assert.equal(card.status, 200);
    assert.equal(card.body.card_mode, "full");
    assert.ok(card.body.agent_work?.summary?.total >= 1);
    const row = card.body.agent_work.rows.find((r: { agent_code: string }) => r.agent_code === "coordinator");
    assert.equal(row.task, "Подготовить решение");
    assert.equal(row.kind, "proposal");
    assert.equal(card.body.claim.agent_blocks[0].task, "Подготовить решение");
    const stranger = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "stranger-agent-work@ork.test",
      password: PASSWORD,
      fullName: "Чужой без ОРК",
      role: "manager",
    });
    const strangerLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "stranger-agent-work@ork.test", password: PASSWORD });
    assert.equal(strangerLogin.status, 200);
    const strangerCookie = strangerLogin.headers["set-cookie"];
    const denied = await request(app)
      .get(`/api/ork/claims/${claimId}`)
      .set({ Origin: ORIGIN, Cookie: strangerCookie });
    assert.equal(denied.status, 403);
    void stranger;
  });

  it("audit log stores calls without secrets", async () => {
    const r = await db.query<{ details: unknown; target: string | null }>("SELECT details, target FROM ork_audit_log");
    assert.ok(r.rowCount! > 10);
    const dump = JSON.stringify(r.rows);
    for (const secret of [AGENT_KEY, AGENT_TOKEN, TANBOT_MAX_SECRET, "231234567890", "918 123"]) assert.ok(!dump.includes(secret));
  });
});
