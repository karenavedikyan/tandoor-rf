import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, describe, it } from "node:test";
import path from "node:path";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { runMigrations } from "../../src/db/migrate-runner";
import { resetPoolForTests } from "../../src/db/pool";
import { expertWantsClaim, maybeNotifyProjectExperts } from "../../src/ork/expert-inform";
import { srvPaymentHint } from "../../src/ork/srv";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function agentPut(taskId: number, over: Record<string, unknown> = {}) {
  return request(app).put(`/api/ork/v1/claims/${taskId}`).set({
    Authorization: `Bearer ${AGENT_KEY}`,
    "Content-Type": "application/json",
    "Idempotency-Key": `expert-claim-${taskId}-${over.category ?? "VH"}`,
  }).send({
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/tasks/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: `Клиент ${taskId}`, inn: "231234567890", phone: "+7 918 000-00-00", is_top: false, is_key: false },
    manager: { name: "Менеджер", b24_id: 501 },
    fields: { product: "Тест", defect_reason: "Брак" },
    category: "VH",
    type: "defect",
    stage: "P3",
    sla: {},
    agent_blocks: [],
    drafts: [],
    test_mode: true,
    ...over,
  });
}

function lk(method: "get" | "post" | "patch" | "put", p: string, who: string) {
  return request(app)[method](`/api/ork${p}`).set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies[who]! });
}

async function runExpertSeed(): Promise<{ code: number; lines: string[] }> {
  const script = path.join(process.cwd(), "server/seeds/ork-experts.ts");
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["tsx", script], {
      env: { ...process.env, DATABASE_URL: getIntegrationDatabaseUrl() },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lines: string[] = [];
    child.stdout.on("data", (chunk) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) lines.push(line);
    });
    child.stderr.on("data", (chunk) => lines.push(String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, lines }));
  });
}

describe("ORK project experts", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      ORK_MESSENGER_DELIVERY_ENABLED: "false",
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/agent-hook",
      AGENT_WEBHOOK_TOKEN: "agent-webhook-token-test",
    });
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 3 });
    const people: Array<[string, string, string]> = [
      ["admin", "Админ Тандор", "admin"],
      ["vhExpert", "Эксперт ВХ", "manager"],
      ["mkExpert", "Эксперт МК", "manager"],
      ["factoryVh", "Координатор ВХ+Ф", "manager"],
      ["mkHw", "Эксперт MK+HW", "manager"],
      ["orkHead", "Глава ОРК", "manager"],
      ["srvExpert", "Эксперт SRV", "manager"],
    ];
    for (const [key, name, role] of people) {
      const email = `${key}@ork-expert.test`;
      const u = await createTestUser({ databaseUrl: url, email, password: PASSWORD, fullName: name, role });
      users[key] = { id: u.id, email };
    }
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email: users[key]!.email,
        password: PASSWORD,
      });
      cookies[key] = res.headers["set-cookie"]![0]!.split(";")[0]!;
    }
    await lk("put", `/admin/profiles/${users.vhExpert!.id}`, "admin").send({
      ork_role: "project_expert", b24_user_id: 88001, expert_categories: ["VH"],
    });
    await lk("put", `/admin/profiles/${users.mkExpert!.id}`, "admin").send({
      ork_role: "project_expert", b24_user_id: 88002, expert_categories: ["MK"],
    });
    await lk("put", `/admin/profiles/${users.factoryVh!.id}`, "admin").send({
      ork_role: "project_expert", b24_user_id: 88003, expert_categories: ["VH"], factory_coordinator: true,
    });
    await lk("put", `/admin/profiles/${users.mkHw!.id}`, "admin").send({
      ork_role: "project_expert",
      ork_roles: ["project_expert"],
      b24_user_id: 88004,
      expert_categories: ["MK", "HW"],
    });
    await lk("put", `/admin/profiles/${users.orkHead!.id}`, "admin").send({
      ork_role: "ork_head",
      ork_roles: ["ork_head"],
      b24_user_id: 88005,
    });
    await lk("put", `/admin/profiles/${users.admin!.id}`, "admin").send({ ork_role: "ork_admin", b24_user_id: 2 });
  });

  after(async () => {
    await db.end();
    await resetPoolForTests();
  });

  it("migration 091 is idempotent and accepts project_expert", async () => {
    const second = await runMigrations({ databaseUrl: getIntegrationDatabaseUrl() });
    assert.deepEqual(second, []);
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories)
       VALUES ($1::uuid, 'project_expert', 88099, TRUE, ARRAY['NP']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', expert_categories=ARRAY['NP']::text[]`,
      [users.admin!.id],
    );
  });

  it("VH expert sees VH only, hidden contacts, comment ok, patch forbidden", async () => {
    const vh = await agentPut(770001, { category: "VH" });
    const mk = await agentPut(770002, { category: "MK" });
    const np = await agentPut(770003, { category: "NP" });
    assert.equal(vh.status, 201);
    assert.equal(mk.status, 201);
    assert.equal(np.status, 201);
    const vhId = vh.body.claim_id as string;
    const list = await lk("get", "/claims?tab=all", "vhExpert");
    assert.equal(list.status, 200);
    const ids = (list.body.items as Array<{ id: string }>).map((i) => i.id);
    assert.ok(ids.includes(vhId));
    assert.ok(!ids.includes(mk.body.claim_id));
    assert.ok(!ids.includes(np.body.claim_id));
    const card = await lk("get", `/claims/${vhId}`, "vhExpert");
    assert.equal(card.status, 200);
    assert.equal(card.body.claim.client_phone, "");
    assert.equal(card.body.claim.client_inn, "");
    assert.equal(card.body.canComment, true);
    const comment = await lk("post", `/claims/${vhId}/comments`, "vhExpert").send({ text: "Замечание эксперта" });
    assert.equal(comment.status, 200);
    const patch = await lk("patch", `/claims/${vhId}`, "vhExpert").send({ stage: "P5" });
    assert.equal(patch.status, 403);
    const mkCard = await lk("get", `/claims/${mk.body.claim_id}`, "vhExpert");
    assert.equal(mkCard.status, 404);
  });

  it("factory VH coordinator sees VH and factory-stage claims", async () => {
    const vh = await agentPut(770010, { category: "VH", stage: "P3" });
    const factory = await agentPut(770011, { category: "MK", stage: "F1" });
    assert.equal(vh.status, 201);
    assert.equal(factory.status, 201);
    const list = await lk("get", "/claims?tab=all", "factoryVh");
    const ids = (list.body.items as Array<{ id: string }>).map((i) => i.id);
    assert.ok(ids.includes(vh.body.claim_id));
    assert.ok(ids.includes(factory.body.claim_id));
  });

  it("MK+HW expert sees MK and HW only", async () => {
    const mk = await agentPut(770020, { category: "MK" });
    const hw = await agentPut(770021, { category: "HW" });
    const vh = await agentPut(770022, { category: "VH" });
    assert.equal(mk.status, 201);
    assert.equal(hw.status, 201);
    assert.equal(vh.status, 201);
    const list = await lk("get", "/claims?tab=all", "mkHw");
    const ids = (list.body.items as Array<{ id: string }>).map((i) => i.id);
    assert.ok(ids.includes(mk.body.claim_id));
    assert.ok(ids.includes(hw.body.claim_id));
    assert.ok(!ids.includes(vh.body.claim_id));
    const approvals = await lk("get", "/approvals?tab=waiting_me", "mkHw");
    assert.equal(approvals.status, 200);
    assert.equal((approvals.body.items as unknown[]).length, 0);
  });

  it("ork_head assigns SRV expert; cannot send webhook test", async () => {
    const noSrv = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_profiles p
        WHERE p.active AND 'SRV' = ANY (p.expert_categories)`,
    );
    assert.equal(Number(noSrv.rows[0]!.n), 0);
    const assign = await lk("put", `/admin/profiles/${users.srvExpert!.id}`, "orkHead").send({
      ork_role: "project_expert",
      ork_roles: ["project_expert"],
      b24_user_id: 88006,
      expert_categories: ["SRV"],
    });
    assert.equal(assign.status, 200);
    const withSrv = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_profiles p
        WHERE p.active AND 'SRV' = ANY (p.expert_categories)`,
    );
    assert.equal(Number(withSrv.rows[0]!.n), 1);
    const webhook = await lk("post", "/settings/webhook-test", "orkHead").send({});
    assert.equal(webhook.status, 403);
    const me = await lk("get", "/me", "orkHead");
    assert.equal(me.body.user.canManageExpertProfiles, true);
    assert.equal(me.body.user.canEditTechnicalSettings, false);
    assert.equal(me.body.user.canEditApprovalSettings, true);
    const srv = await agentPut(770030, { category: "SRV", current_agent_code: "services" });
    assert.equal(srv.status, 201);
    const expertList = await lk("get", "/claims?tab=all", "srvExpert");
    const expertIds = (expertList.body.items as Array<{ id: string }>).map((i) => i.id);
    assert.ok(expertIds.includes(srv.body.claim_id));
  });

  it("SRV payment_hint and agent snapshot; contractor fields round-trip", async () => {
    const srv = await agentPut(770040, {
      category: "SRV",
      srv: {
        contractor_name: "ООО Монтаж",
        act_reference: "АВР-1",
        act_status: "not_received",
        contractor_responsibility: "investigating",
      },
    });
    assert.equal(srv.status, 201);
    const id = srv.body.claim_id as string;
    const card = await lk("get", `/claims/${id}`, "admin");
    assert.equal(card.body.payment_hint, true);
    assert.equal(card.body.payment_hint_text, "Не оплачивать подрядчику до решения по претензии");
    assert.ok(srvPaymentHint({
      category: "SRV",
      closed_at: null,
      srv_act_status: "not_received",
      srv_contractor_responsibility: "investigating",
    }));
    const ins = await lk("post", "/admin/srv-contractors", "admin").send({ name: "Подрядчик Тест", contact: "+7" });
    assert.equal(ins.status, 200);
    const patch = await lk("patch", `/claims/${id}/srv`, "admin").send({
      srv_contractor_id: ins.body.id,
      srv_contractor_responsibility: "no",
    });
    assert.equal(patch.status, 200);
    const after = await lk("get", `/claims/${id}`, "admin");
    assert.equal(after.body.payment_hint, false);
    const { loadClaimAgentSnapshot } = await import("../../src/ork/service");
    const snap = await loadClaimAgentSnapshot(db, id);
    assert.equal(snap.payment_hint, false);
    assert.equal(snap.srv?.contractor_name, "ООО Монтаж");
  });

  it("notify SRV dedupes expert matched by category and head fallback", async () => {
    const before = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox WHERE event_type = $1", [
      "ork.expert.inform",
    ]);
    const claimId = "00000000-0000-4000-8000-000000000099";
    await maybeNotifyProjectExperts(db, {
      claimId,
      claimNo: "9099",
      category: "SRV",
      stage: "P3",
      clientName: "Клиент",
      testMode: true,
      eventKey: "test-dedupe",
      summary: "Тест",
    });
    const after = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox WHERE event_type = $1", [
      "ork.expert.inform",
    ]);
    assert.equal(Number(after.rows[0]!.n), Number(before.rows[0]!.n));
    assert.ok(
      expertWantsClaim(
        { user_id: users.mkHw!.id, expert_categories: ["MK", "HW"], factory_coordinator: false },
        { category: "HW", stage: "P3", agent_blocks: [] },
      ),
    );
  });

  it("seed script is idempotent and does not print passwords in test output", async () => {
    const first = await runExpertSeed();
    assert.equal(first.code, 0);
    const second = await runExpertSeed();
    assert.equal(second.code, 0);
    const combined = [...first.lines, ...second.lines].join("\n");
    assert.match(combined, /EXISTING_USER|CREATED/);
    assert.ok(second.lines.every((line) => !line.includes("temporary_password")), "second run must not emit passwords");
    const count = await db.query(
      `SELECT COUNT(*)::int AS n FROM users WHERE email LIKE '%@tandoors.ru'`,
    );
    assert.equal(count.rows[0]!.n, 5);
    const seedText = combined;
    assert.ok(seedText.includes("Бондарь") || seedText.includes("SKIP"));
    assert.ok(seedText.includes("Иларионов") && seedText.includes("SKIP"));
  });
});