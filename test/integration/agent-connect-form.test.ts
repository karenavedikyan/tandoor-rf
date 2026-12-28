import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import { resetAgentChatRateLimitForTests } from "../../src/agent-chat/rate-limit";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const ORK_KEY = "ork-agent-api-key-32-chars-minimum-xx";

function headers(cookie?: string): Record<string, string> {
  const h: Record<string, string> = { Origin: ORIGIN, "Content-Type": "application/json" };
  if (cookie) h.Cookie = cookie;
  return h;
}

function orkAgent(method: "get" | "put" | "post", path: string, key: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${key}`);
}

let app: Awaited<ReturnType<typeof loadApp>>;

async function loadApp() {
  await resetPoolForTests();
  resetAgentChatRateLimitForTests();
  const { createApp } = await import("../../src/server");
  return createApp();
}

async function loginAdmin(): Promise<string> {
  const res = await request(app).post("/api/auth/login").set(headers()).send({ email: "admin@example.com", password: PASSWORD });
  assert.equal(res.status, 200);
  return res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

async function createConnectedAgent(adminCookie: string, perms: Record<string, boolean> = {}) {
  const body = {
    name: `Агент ${Math.random().toString(36).slice(2, 8)}`,
    role_note: "Тестовая роль",
    when_to_call: "Всегда в тесте",
    ork_team: perms.ork_team ?? true,
    perm_read_claims: perms.perm_read_claims ?? true,
    perm_write_stage_chat: perms.perm_write_stage_chat ?? false,
    perm_give_conclusion: perms.perm_give_conclusion ?? true,
  };
  const res = await request(app)
    .post("/api/admin/agent-chat/agents")
    .set(headers(adminCookie))
    .send(body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.ok(res.body.api_key);
  assert.ok(res.body.instruction);
  assert.doesNotMatch(res.body.instruction, /api_key|токен/i);
  return res.body as { id: string; code: string; api_key: string; instruction: string };
}

describe("agent connect form / ORK API permissions", () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) {
      console.log("skip: no DATABASE_URL");
      return;
    }
    setIntegrationEnv(url);
    await prepareDatabase(url);
    app = await loadApp();
    await createTestUser({ email: "admin@example.com", password: PASSWORD, isAdmin: true });
    const pool = getPool()!;
    await pool.query(`UPDATE ork_settings SET executor = 'agents', global_test_mode = TRUE WHERE id = 1`);
  });

  after(async () => {
    await closePool();
  });

  it("старый ключ чата без ork_linked не открывает ORK API", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const pool = getPool()!;
    const key = "legacy-test-key-32chars-minimum-xxx";
    const { hashAgentApiKey } = await import("../../src/agent-chat/keys");
    await pool.query(`DELETE FROM agent_chat_agents WHERE code = 'a_legacy'`);
    await pool.query(
      `INSERT INTO agent_chat_agents (code, name, role_note, builtin, api_key_hash, ork_linked)
       VALUES ('a_legacy', 'Legacy', '', false, $1, FALSE)`,
      [hashAgentApiKey(key)],
    );
    const res = await orkAgent("get", "/stages", key);
    assert.equal(res.status, 401);
  });

  it("ORK_AGENT_API_KEY по-прежнему с координаторскими правами", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const stages = await orkAgent("get", "/stages", ORK_KEY);
    assert.equal(stages.status, 200);
    const agents = await orkAgent("get", "/agents", ORK_KEY);
    assert.equal(agents.status, 200);
    assert.ok(Array.isArray(agents.body.items));
  });

  it("каждое право: чтение и заключение", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const adminCookie = await loginAdmin();
    const full = await createConnectedAgent(adminCookie);
    const readOff = await createConnectedAgent(adminCookie, { perm_read_claims: false });
    assert.equal((await orkAgent("get", "/stages", full.api_key)).status, 200);
    assert.equal((await orkAgent("get", "/stages", readOff.api_key)).status, 403);
    const taskId = 991001;
    await orkAgent("put", `/claims/${taskId}`, ORK_KEY).send({
      b24_task_id: taskId,
      claim_no: "991001",
      b24_url: "https://example.invalid/t/991001",
      client: { name: "Клиент" },
      manager: { name: "Менеджер" },
      test_mode: true,
      stage: "P1",
      agent_blocks: [],
    });
    const block = await orkAgent("put", `/claims/${taskId}/agent-block`, full.api_key).send({
      agent_block: { agent: full.code, text: "Заключение", task: "Тест" },
    });
    assert.equal(block.status, 200);
    const noConc = await createConnectedAgent(adminCookie, { perm_give_conclusion: false });
    assert.equal(
      (await orkAgent("put", `/claims/${taskId}/agent-block`, noConc.api_key).send({
        agent_block: { agent: noConc.code, text: "x" },
      })).status,
      403,
    );
  });

  it("чужой agent_code в чате этапа отклоняется", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const adminCookie = await loginAdmin();
    const a1 = await createConnectedAgent(adminCookie, { perm_write_stage_chat: true });
    const a2 = await createConnectedAgent(adminCookie, { perm_write_stage_chat: true });
    const taskId = 991002;
    await orkAgent("put", `/claims/${taskId}`, ORK_KEY).send({
      b24_task_id: taskId,
      claim_no: "991002",
      b24_url: "https://example.invalid/t/991002",
      client: { name: "Клиент" },
      manager: { name: "Менеджер" },
      test_mode: true,
      stage: "P1",
    });
    const ok = await orkAgent("post", `/claims/${taskId}/chat`, a1.api_key).send({
      agent_code: a1.code,
      text: "своё сообщение",
    });
    assert.equal(ok.status, 201);
    const bad = await orkAgent("post", `/claims/${taskId}/chat`, a1.api_key).send({
      agent_code: a2.code,
      text: "чужое",
    });
    assert.equal(bad.status, 403);
  });

  it("PUT карточки координатором не затирает блок ui_managed агента", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const pool = getPool()!;
    const adminCookie = await loginAdmin();
    const agent = await createConnectedAgent(adminCookie);
    const taskId = 991003;
    await orkAgent("put", `/claims/${taskId}`, ORK_KEY).send({
      b24_task_id: taskId,
      claim_no: "991003",
      b24_url: "https://example.invalid/t/991003",
      client: { name: "Клиент" },
      manager: { name: "Менеджер" },
      test_mode: true,
      stage: "P1",
      agent_blocks: [{ agent: "coordinator", text: "координатор" }],
    });
    await orkAgent("put", `/claims/${taskId}/agent-block`, agent.api_key).send({
      agent_block: { agent: agent.code, text: "сохранить", task: "t" },
    });
    await orkAgent("put", `/claims/${taskId}`, ORK_KEY).send({
      b24_task_id: taskId,
      claim_no: "991003",
      b24_url: "https://example.invalid/t/991003",
      client: { name: "Клиент" },
      manager: { name: "Менеджер" },
      test_mode: true,
      stage: "P1",
      agent_blocks: [{ agent: "coordinator", text: "обновлён" }],
    });
    const row = await pool.query<{ agent_blocks: Array<{ agent: string; text: string }> }>(
      `SELECT agent_blocks FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    const blocks = row.rows[0]?.agent_blocks ?? [];
    const managed = blocks.find((b) => b.agent === agent.code);
    assert.ok(managed);
    assert.equal(managed!.text, "сохранить");
  });

  it("синхронизация команды не отключает ui_managed агента", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const pool = getPool()!;
    const adminCookie = await loginAdmin();
    const agent = await createConnectedAgent(adminCookie, { ork_team: true });
    await orkAgent("put", "/agents", ORK_KEY).send({
      items: [{ code: "coordinator", title: "Координатор", responsibility: "р", sort_order: 1, active: true }],
    });
    const row = await pool.query<{ active: boolean; ui_managed: boolean }>(
      `SELECT active, ui_managed FROM ork_agents WHERE code = $1`,
      [agent.code],
    );
    assert.equal(row.rows[0]?.ui_managed, true);
    assert.equal(row.rows[0]?.active, true);
  });

  it("удаление агента отзывает ключ и команду", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const pool = getPool()!;
    const adminCookie = await loginAdmin();
    const agent = await createConnectedAgent(adminCookie);
    await request(app).delete(`/api/admin/agent-chat/agents/${agent.id}`).set(headers(adminCookie));
    assert.equal((await orkAgent("get", "/stages", agent.api_key)).status, 401);
    const orkRow = await pool.query<{ active: boolean }>(`SELECT active FROM ork_agents WHERE code = $1`, [agent.code]);
    assert.equal(orkRow.rows[0]?.active, false);
  });

  it("GET /agents отдаёт when_to_call для координатора", async () => {
    const url = getIntegrationDatabaseUrl();
    if (!url) return;
    const adminCookie = await loginAdmin();
    const agent = await createConnectedAgent(adminCookie);
    const list = await orkAgent("get", "/agents", ORK_KEY);
    assert.equal(list.status, 200);
    const item = (list.body.items as Array<{ code: string; when_to_call: string; responsibility: string }>).find(
      (i) => i.code === agent.code,
    );
    assert.ok(item);
    assert.equal(item!.when_to_call, "Всегда в тесте");
    assert.match(item!.responsibility, /Тестовая роль/);
  });
});