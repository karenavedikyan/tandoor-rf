import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import { resolveMigrationsDir } from "../../src/db/migrate-runner";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
let databaseUrl: string;
let ownerId = "";
let otherId = "";
let thirdId = "";
let orkAdminId = "";
let noProfileId = "";
let lkAdminId = "";
const cookies: Record<string, string> = {};

function agent(method: "put" | "post" | "get", p: string) {
  return request(app)[method](`/api/ork/v1${p}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post" | "patch" | "delete", p: string, who: string, qs = "") {
  return request(app)[method](`/api/ork${p}${qs}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-6),
    client: { name: `Клиент ${taskId}`, phone: "+79990001122" },
    manager: { name: "Менеджер", b24_id: 501101 },
    fields: { product: "Дверь" },
    category: "VH",
    type: "defect",
    stage: "P1",
    test_mode: true,
    current_agent_code: "coordinator",
  };
}

async function newClaim(taskId: number, responsible: string | null = ownerId) {
  await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
  const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
    .id;
  if (responsible) {
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [responsible, claimId]);
  } else {
    await db.query(`UPDATE ork_claims SET responsible_user_id = NULL WHERE id = $1::uuid`, [claimId]);
  }
  return claimId;
}

describe("ork claim chat groups acceptance fixes", { concurrency: false }, () => {
  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, { ORK_ENABLED: "true", ORK_AGENT_API_KEY: AGENT_KEY });
    resetClaimChatSchemaCacheForTests();
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', '', 1, TRUE),
              ('intake_bot', 'ork', 'Приёмщик', '', 2, TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE, section = 'ork'`,
    );
    ownerId = (
      await createTestUser({
        databaseUrl,
        email: "grp-acc-owner@test.local",
        password: PASSWORD,
        fullName: "Владелец",
        role: "manager",
      })
    ).id;
    otherId = (
      await createTestUser({
        databaseUrl,
        email: "grp-acc-other@test.local",
        password: PASSWORD,
        fullName: "Другой ОРК",
        role: "manager",
      })
    ).id;
    thirdId = (
      await createTestUser({
        databaseUrl,
        email: "grp-acc-third@test.local",
        password: PASSWORD,
        fullName: "Третий",
        role: "manager",
      })
    ).id;
    orkAdminId = (
      await createTestUser({
        databaseUrl,
        email: "grp-acc-orkadmin@test.local",
        password: PASSWORD,
        fullName: "ОРК Админ",
        role: "manager",
      })
    ).id;
    noProfileId = (
      await createTestUser({
        databaseUrl,
        email: "grp-acc-noprofile@test.local",
        password: PASSWORD,
        fullName: "Без ОРК",
        role: "manager",
      })
    ).id;
    lkAdminId = (
      await createTestUser({
        databaseUrl,
        email: "grp-acc-lkadmin@test.local",
        password: PASSWORD,
        fullName: "Админ ЛК",
        role: "admin",
      })
    ).id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES
        ($1::uuid, 'ork_head', TRUE), ($2::uuid, 'ork_head', TRUE), ($3::uuid, 'ork_head', TRUE),
        ($4::uuid, 'ork_admin', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [ownerId, otherId, thirdId, orkAdminId],
    );
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["owner", "grp-acc-owner@test.local"],
      ["other", "grp-acc-other@test.local"],
      ["third", "grp-acc-third@test.local"],
      ["orkadmin", "grp-acc-orkadmin@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN }).send({ email, password: PASSWORD });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("fix1 agent reply_to common without thread_id writes to common", async () => {
    const claimId = await newClaim(8810001);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общая цель" });
    const commonMsg = (
      await db.query<{ id: string }>(
        `SELECT m.id::text FROM ork_claim_chat_messages m
          JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
         WHERE m.claim_id = $1::uuid AND m.text = 'общая цель'`,
        [claimId],
      )
    ).rows[0]!.id;
    const r = await agent("post", `/claims/8810001/chat`).send({
      text: "ответ в общую",
      agent_code: "coordinator",
      reply_to: Number(commonMsg),
    });
    assert.ok(r.status === 200 || r.status === 201);
    const common = await lk("get", `/claims/${claimId}/chat`, "owner");
    assert.ok(common.body.messages.some((m: { text: string }) => m.text === "ответ в общую"));
  });

  it("fix2 cannot add employee without claim write right", async () => {
    const claimId = await newClaim(8810002);
    const r = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [noProfileId],
    });
    assert.equal(r.status, 422);
  });

  it("fix3 deleted group is 404 for agent GET and reply_to", async () => {
    const claimId = await newClaim(8810003);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "в группе" });
    const groupMsg = (
      await db.query<{ id: string }>(
        `SELECT id::text FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'user' LIMIT 1`,
        [threadId],
      )
    ).rows[0]!.id;
    await lk("delete", `/claims/${claimId}/chat/groups/${threadId}`, "owner");
    const get = await agent("get", `/claims/8810003/chat?thread_id=${threadId}&agent_code=coordinator`);
    assert.equal(get.status, 404);
    const post = await agent("post", `/claims/8810003/chat`).send({
      text: "после удаления",
      agent_code: "coordinator",
      reply_to: Number(groupMsg),
    });
    assert.equal(post.status, 404);
  });

  it("fix4 foreign group agent not listed in threads for non-member", async () => {
    const claimId = await newClaim(8810004);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["intake_bot"],
      user_ids: [],
    });
    const threadId = Number(created.body.thread_id);
    await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "внутри" });
    await agent("post", `/claims/8810004/chat`).send({
      text: "агент intake",
      agent_code: "intake_bot",
      thread_id: threadId,
    });
    const threads = await lk("get", `/claims/${claimId}/chat/threads`, "other");
    assert.ok(!threads.body.agents.some((a: { code: string }) => a.code === "intake_bot"));
  });

  it("fix5 patch removing last participant returns 422", async () => {
    const claimId = await newClaim(8810005);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [],
    });
    const threadId = Number(created.body.thread_id);
    const patch = await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({
      remove_agent_codes: ["coordinator"],
    });
    assert.equal(patch.status, 422);
  });

  it("fix6 patch empty title rebuilds auto title", async () => {
    const claimId = await newClaim(8810006);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      title: "Ручное",
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({ title: "" });
    const row = await db.query<{ title: string }>(`SELECT title FROM ork_claim_chat_threads WHERE id = $1`, [threadId]);
    assert.ok(row.rows[0]!.title.length > 0);
    assert.notEqual(row.rows[0]!.title, "");
  });

  it("fix7 empty composition rejected self-only and from_agent duplicate", async () => {
    const c1 = await newClaim(8810007);
    const r1 = await lk("post", `/claims/${c1}/chat/groups`, "owner").send({ user_ids: [ownerId] });
    assert.equal(r1.status, 422);
    const c2 = await newClaim(8810008);
    const r2 = await lk("post", `/claims/${c2}/chat/groups`, "owner").send({
      from_agent: "coordinator",
      agent_codes: ["coordinator"],
      user_ids: [],
    });
    assert.equal(r2.status, 422);
  });

  it("fix8 invalid user uuid returns 422", async () => {
    const claimId = await newClaim(8810009);
    const r = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: ["not-uuid"],
    });
    assert.equal(r.status, 422);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    const p = await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({
      remove_user_ids: ["not-uuid"],
    });
    assert.equal(p.status, 422);
  });

  it("fix9 notify last active writer not removed member", async () => {
    const claimId = await newClaim(8810010);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId, thirdId],
    });
    const threadId = Number(created.body.thread_id);
    await lk("post", `/claims/${claimId}/chat`, "other", `?thread_id=${threadId}`).send({ text: "other" });
    await lk("post", `/claims/${claimId}/chat`, "third", `?thread_id=${threadId}`).send({ text: "third" });
    await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({ remove_user_ids: [thirdId] });
    await agent("post", `/claims/8810010/chat`).send({ text: "агент", agent_code: "coordinator", thread_id: threadId });
    const note = await db.query<{ user_id: string }>(
      `SELECT user_id::text FROM tt_lk_notifications WHERE claim_id = $1::uuid AND event_type = 'ork.claim.chat_agent_group' ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.equal(note.rows[0]?.user_id, otherId);
  });

  it("fix10 candidates includes ork_admin who can write", async () => {
    const claimId = await newClaim(8810011);
    const cand = await lk("get", `/claims/${claimId}/chat/candidates`, "owner");
    assert.ok(cand.body.users.some((u: { user_id: string }) => u.user_id === orkAdminId));
  });

  it("fix14 candidates role_label is ork role not lk role", async () => {
    const claimId = await newClaim(8810016);
    const cand = await lk("get", `/claims/${claimId}/chat/candidates`, "owner");
    const row = cand.body.users.find((u: { user_id: string }) => u.user_id === orkAdminId);
    assert.equal(row?.role_label, "Администратор раздела");
  });

  it("fix11 convert auto title includes from_agent", async () => {
    const claimId = await newClaim(8810012);
    const r = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      from_agent: "coordinator",
      user_ids: [otherId],
    });
    assert.equal(r.status, 201);
    const title = (await db.query<{ title: string }>(`SELECT title FROM ork_claim_chat_threads WHERE id = $1`, [r.body.thread_id]))
      .rows[0]!.title;
    assert.match(title, /Координатор/i);
  });

  it("fix12 from_agent without dm uses convert system line", async () => {
    const claimId = await newClaim(8810013);
    const r = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      from_agent: "coordinator",
      user_ids: [otherId],
    });
    const threadId = Number(r.body.thread_id);
    const sys = await db.query<{ text: string }>(
      `SELECT text FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'system' ORDER BY id LIMIT 1`,
      [threadId],
    );
    assert.ok(sys.rows[0]?.text.startsWith("Переписка стала группой"));
  });

  it("fix13 create system line lists composition not empty title", async () => {
    const claimId = await newClaim(8810014);
    const r = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["intake_bot"],
      user_ids: [otherId],
    });
    const threadId = Number(r.body.thread_id);
    const sys = await db.query<{ text: string }>(
      `SELECT text FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'system' ORDER BY id LIMIT 1`,
      [threadId],
    );
    assert.ok(sys.rows[0]?.text.includes("Приём"));
    assert.ok(sys.rows[0]?.text.includes("Другой ОРК"));
  });

  it("fix15 re-adding member who lost rights does not block patch", async () => {
    const claimId = await newClaim(8810015);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator", "intake_bot"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await db.query(`UPDATE ork_profiles SET active = FALSE WHERE user_id = $1::uuid`, [otherId]);
  try {
      const patch = await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({
        add_user_ids: [otherId],
        add_agent_codes: [],
      });
      assert.equal(patch.status, 200);
    } finally {
      await db.query(`UPDATE ork_profiles SET active = TRUE WHERE user_id = $1::uuid`, [otherId]);
    }
  });

  it("tz concurrent patch merges both additions", async () => {
    const claimId = await newClaim(8810020);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [],
    });
    const threadId = Number(created.body.thread_id);
    const [p1, p2] = await Promise.all([
      lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({ add_agent_codes: ["intake_bot"] }),
      lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({ add_user_ids: [otherId] }),
    ]);
    assert.ok(p1.status === 200 && p2.status === 200);
    const n = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_thread_members WHERE thread_id = $1 AND removed_at IS NULL`,
      [threadId],
    );
    assert.ok(Number(n.rows[0]?.n) >= 3);
  });

  it("tz closed claim: read group ok write rejected", async () => {
    const claimId = await newClaim(8810021);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    const read = await lk("get", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`);
    assert.equal(read.status, 200);
    const post = await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "x" });
    assert.equal(post.status, 409);
    const grp = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["intake_bot"],
      user_ids: [],
    });
    assert.equal(grp.status, 409);
  });

  it("tz archived claim: read group ok mutations rejected", async () => {
    const claimId = await newClaim(8810027);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await db.query(`UPDATE ork_claims SET archived_at = NOW() WHERE id = $1::uuid`, [claimId]);
    assert.equal((await lk("get", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`)).status, 200);
    assert.equal(
      (await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "x" })).status,
      409,
    );
    assert.equal(
      (await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({ add_user_ids: [thirdId] })).status,
      409,
    );
  });

  it("tz manual claim: read group ok mutations rejected", async () => {
    const claimId = await newClaim(8810028);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await db.query(`UPDATE ork_claims SET manual_by = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    assert.equal((await lk("get", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`)).status, 200);
    assert.equal(
      (await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({ agent_codes: ["intake_bot"], user_ids: [] })).status,
      409,
    );
  });

  it("tz agent non-member gets 403 on group", async () => {
    const claimId = await newClaim(8810022);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    const get = await agent("get", `/claims/8810022/chat?thread_id=${threadId}&agent_code=intake_bot`);
    assert.equal(get.status, 403);
    const post = await agent("post", `/claims/8810022/chat`).send({
      text: "x",
      agent_code: "intake_bot",
      thread_id: threadId,
    });
    assert.equal(post.status, 403);
  });

  it("tz group thread from other claim is 404", async () => {
    const c1 = await newClaim(8810023);
    const c2 = await newClaim(8810024);
    const created = await lk("post", `/claims/${c1}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    const r = await lk("get", `/claims/${c2}/chat`, "owner", `?thread_id=${threadId}`);
    assert.equal(r.status, 404);
  });

  it("tz convert race keeps dm message", async () => {
    const claimId = await newClaim(8810025);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "до гонки" });
    const [conv, dmPost] = await Promise.all([
      lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
        from_agent: "coordinator",
        user_ids: [otherId],
      }),
      lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "параллельно" }),
    ]);
    assert.equal(conv.status, 201);
    assert.ok(dmPost.status === 200 || dmPost.status === 201);
    const threadId = Number(conv.body.thread_id);
    const group = await lk("get", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`);
    assert.ok(group.body.messages.some((m: { text: string }) => m.text === "до гонки"));
  });

  it("tz rollback 117 restores dm-only archive", async () => {
    const claimId = await newClaim(8810026);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "только лс" });
    const snap = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`,
      [claimId],
    );
    const dir = resolveMigrationsDir();
    const down = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.down.sql"), "utf8");
    const up = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.sql"), "utf8");
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    await db.query(up);
    resetClaimChatSchemaCacheForTests();
    const after = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`,
      [claimId],
    );
    assert.deepEqual(after.rows, snap.rows);
    const groups = await db.query(`SELECT 1 FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'group'`, [claimId]);
    assert.equal(groups.rowCount, 0);
  });

  it("fixR1 patch empty title after membership swap", async () => {
    const claimId = await newClaim(8810032);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await lk("patch", `/claims/${claimId}/chat/groups/${threadId}`, "owner").send({
      title: "",
      add_user_ids: [thirdId],
      remove_user_ids: [otherId],
    });
    const title = (await db.query<{ title: string }>(`SELECT title FROM ork_claim_chat_threads WHERE id = $1`, [threadId]))
      .rows[0]!.title;
    assert.match(title, /Третий/);
    assert.doesNotMatch(title, /Другой/);
  });

  it("fixR2 convert system line lists only newly added members", async () => {
    const claimId = await newClaim(8810033);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "лс" });
    await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      from_agent: "coordinator",
      user_ids: [otherId],
    });
    const threadId = (
      await db.query<{ id: string }>(`SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'group'`, [
        claimId,
      ])
    ).rows[0]!.id;
    const sys = await db.query<{ text: string }>(
      `SELECT text FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'system' ORDER BY id LIMIT 1`,
      [threadId],
    );
    const text = sys.rows[0]!.text;
    assert.ok(text.includes("Добавлены: Другой ОРК"));
    assert.ok(!text.includes("Координатор"));
  });

  it("fixR3 candidates role_label for lk admin and responsible without ork profile", async () => {
    const claimId = await newClaim(8810034, noProfileId);
    const cand = await lk("get", `/claims/${claimId}/chat/candidates`, "owner");
    const adm = cand.body.users.find((u: { user_id: string }) => u.user_id === lkAdminId);
    assert.equal(adm?.role_label, "администратор");
    const resp = cand.body.users.find((u: { user_id: string }) => u.user_id === noProfileId);
    assert.equal(resp?.role_label, "менеджер");
  });

  it("fixR4 candidates is_responsible false when responsible not set", async () => {
    const claimId = await newClaim(8810035, null);
    const cand = await lk("get", `/claims/${claimId}/chat/candidates`, "owner");
    assert.ok(cand.body.users.length > 0);
    assert.ok(cand.body.users.every((u: { is_responsible: boolean | null }) => u.is_responsible === false));
  });
});