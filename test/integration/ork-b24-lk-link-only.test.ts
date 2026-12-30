import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { insertB24ClaimAttachments } from "../../src/ork/claim-attachments";
import { computeClaimIntake } from "../../src/ork/claim-intake";
import { loadClaimIntakeSource } from "../../src/ork/claim-intake-load";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
let cookieOrk = "";

function agent(method: "get" | "put", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lkGet(path: string) {
  return request(app).get(`/api/ork${path}`).set({ Origin: ORIGIN, Cookie: cookieOrk });
}

describe("ORK B24 files link-only in LK", { concurrency: false }, () => {
  const taskId = 9310001;
  let claimId = "";

  before(async () => {
    delete process.env.ORK_B24_ATTACHMENT_RETRY_ENABLED;
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 2 });
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));

    const ork = await createTestUser({
      databaseUrl: url,
      email: "ork-b24-link@test.local",
      password: PASSWORD,
      fullName: "ОРК B24 link",
      role: "admin",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'ork_head', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [ork.id],
    );

    const { createApp } = await import("../../src/server");
    app = createApp();
    const login = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
      email: "ork-b24-link@test.local",
      password: PASSWORD,
    });
    cookieOrk = login.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";

    const put = await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: "3100",
      b24_url: "https://portal.example.ru/company/personal/user/1/tasks/task/view/3100/",
      client: { name: "Клиент" },
      manager: { name: "Менеджер" },
      fields: { product: "Дверь" },
      category: "VH",
      stage: "P1",
      test_mode: true,
    });
    assert.ok(put.status === 200 || put.status === 201);
    claimId = (put.body as { claim_id: string }).claim_id;

    await insertB24ClaimAttachments(db, claimId, "b24_task", [
      { file_id: "9001", name: "b24.jpg", mime: "image/jpeg", size: 100, kind: "image" },
    ]);
    await db.query(
      `INSERT INTO ork_claim_attachments (claim_id, source, name, mime_type, byte_size, kind, content, uploaded_by_name)
       VALUES ($1::uuid, 'lk', 'lk.png', 'image/png', 50, 'image', $2, 'Тест')`,
      [claimId, Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    );
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
  });

  it("LK attachments API hides B24 rows and sets b24_files_in_task", async () => {
    const res = await lkGet(`/claims/${claimId}/attachments`);
    assert.equal(res.status, 200);
    const body = res.body as { items: Array<{ source: string; name: string }>; b24_files_in_task: boolean };
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]!.source, "lk");
    assert.equal(body.items[0]!.name, "lk.png");
    assert.equal(body.b24_files_in_task, true);
  });

  it("LK download rejects B24 attachment id", async () => {
    const b24 = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claim_attachments WHERE claim_id = $1::uuid AND source = 'b24_task' LIMIT 1`,
      [claimId],
    );
    const res = await request(app)
      .get(`/api/ork/claims/${claimId}/attachments/${b24.rows[0]!.id}`)
      .set({ Origin: ORIGIN, Cookie: cookieOrk });
    assert.equal(res.status, 404);
  });

  it("agent attachments list is LK-only; GET claim includes b24_url", async () => {
    const list = await agent("get", `/claims/${taskId}/attachments`);
    assert.equal(list.status, 200);
    const items = (list.body as { items: Array<{ source: string }> }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.source, "lk");

    const get = await agent("get", `/claims/${taskId}`);
    assert.equal(get.status, 200);
    assert.match(String((get.body as { b24_url: string }).b24_url), /portal\.example/);
    const bundle = get.body as { attachments: Array<{ source: string }> };
    assert.ok(Array.isArray(bundle.attachments));
    assert.equal(bundle.attachments.length, 1);
    assert.equal(bundle.attachments[0]!.source, "lk");
  });

  it("keeps B24 rows for intake photo and list media kinds", async () => {
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const photo = intake.items.find((i) => i.key === "photo");
    assert.equal(photo?.state, "filled");
    const kinds = await db.query<{ kind: string }>(
      `SELECT DISTINCT kind FROM ork_claim_attachments WHERE claim_id = $1::uuid AND kind IN ('image', 'video')`,
      [claimId],
    );
    assert.ok(kinds.rows.some((k) => k.kind === "image"));
  });

  it("unresolved B24 chat files count for photo without DB row", async () => {
    const task = 9310002;
    const messageId = 55001;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, '3102', NOW(), 'Клиент', '{}'::jsonb, 'P1', TRUE, 'b24')`,
      [task],
    );
    const cid = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [task])).rows[0]!
      .id;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_comment', 'Менеджер: фото', 'Менеджер', $2::jsonb)`,
      [
        cid,
        JSON.stringify({
          comment_id: messageId,
          attachment_count: 0,
          unresolved_attachment_count: 1,
        }),
      ],
    );
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, cid));
    assert.equal(intake.items.find((i) => i.key === "photo")?.state, "filled");
    const queue = await db.query(
      `SELECT 1 FROM ork_b24_comment_attachment_retry WHERE b24_task_id = $1`,
      [task],
    );
    assert.equal(queue.rows.length, 0);
  });
});