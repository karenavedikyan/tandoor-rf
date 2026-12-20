import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

/**
 * Агент этапа в списке: PUT /api/ork/v1/claims → ork_claims.current_agent_code,
 * GET /api/ork/claims → JOIN ork_agents.title as stage_agent_title / agent_title.
 */
type ClaimSeed = {
  taskId: number;
  over?: Record<string, unknown>;
  approval?: boolean | Record<string, unknown>;
};

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  const agentCode = typeof over.current_agent_code === "string" ? over.current_agent_code : null;
  const agentBlocks = agentCode
    ? [{
        agent: agentCode,
        title: agentCode === "factory_agent" ? "Агент фабрики" : agentCode === "mechanics_agent" ? "Агент механики" : "Координатор",
        text: "Демо-блок агента.",
        updated_at: "2026-12-10T12:00:00+03:00",
      }]
    : [];
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Юг Интерьер»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Алексей Морозов", b24_id: 501 },
    fields: {
      realization_no: "Р-77",
      realization_date: "2026-12-01",
      appeal_date: "2026-12-10",
      product: "Пантеон термо295",
      qty: 1,
      defect_reason: "брак",
      client_requirement: "Замена",
    },
    category: "VH",
    type: "defect",
    stage: "P4",
    sla: { client_reply_due: "2026-12-11T12:00:00+03:00", materials_due: "2026-12-11T12:00:00+03:00", decision_due: "2026-12-10T18:00:00+03:00" },
    amount_estimate: 0,
    repeat_of: [],
    agent_blocks: agentBlocks,
    drafts: [],
    test_mode: true,
    ...over,
  };
}

function approvalBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [111318],
    question: "Согласовать решение по рекламации?",
    options: ["ok", "no", "edit"],
    amount: 0,
    draft_kind: "client_reply",
    draft_text: "Черновик ответа клиенту.",
    due_at: "2026-12-10T18:00:00+03:00",
    priority: "normal",
    ...over,
  };
}

async function seedOrkClaims(baseUrl: string) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  const seeds: ClaimSeed[] = [
    {
      taskId: 1066231,
      over: {
        category: "VH",
        stage: "P4",
        current_agent_code: "coordinator",
        sla: { decision_due: "2026-12-10T18:00:00+03:00" },
      },
      approval: true,
    },
    {
      taskId: 1066232,
      over: {
        client: { name: "ИП Бабич Э. Ю.", inn: "231111111111", phone: "+7 918 000-00-00", is_top: true, is_key: false },
        category: "VH",
        stage: "P1",
        amount_estimate: 35000,
        current_agent_code: "coordinator",
        sla: { decision_due: "2026-12-14T12:00:00+03:00" },
      },
    },
    {
      taskId: 1066233,
      over: {
        client: { name: "ООО «СтройДом»", inn: "231222222222", phone: "+7 918 111-11-11", is_top: false, is_key: true },
        category: "HW",
        type: "defect",
        stage: "P5",
        amount_estimate: 8200,
        current_agent_code: "factory_agent",
        sla: { decision_due: "2026-12-10T12:00:00+03:00" },
      },
    },
    {
      taskId: 1066234,
      over: {
        client: { name: "ООО «Север»", inn: "231333333333", phone: "+7 918 222-22-22", is_top: false, is_key: false },
        stage: "P4",
        current_agent_code: "mechanics_agent",
        sla: { decision_due: "2026-12-11T18:00:00+03:00" },
      },
    },
    {
      taskId: 1066220,
      over: {
        client: { name: "ИП Сидоренко", inn: "231444444444", phone: "+7 918 333-33-33", is_top: false, is_key: false },
        stage: "P5",
        current_agent_code: null,
        agent_blocks: [],
        sla: { decision_due: "2026-12-14T12:00:00+03:00" },
      },
    },
  ];
  for (const s of seeds) {
    const put = await fetch(`${baseUrl}/api/ork/v1/claims/${s.taskId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(s.taskId, s.over ?? {})),
    });
    assert.ok(put.status === 200 || put.status === 201, `claim seed ${s.taskId} status ${put.status}`);
    if (s.approval) {
      const ap = await fetch(`${baseUrl}/api/ork/v1/approvals`, {
        method: "POST",
        headers,
        body: JSON.stringify(approvalBody(s.taskId, typeof s.approval === "object" ? s.approval : {})),
      });
      assert.equal(ap.status, 201, `approval seed ${s.taskId} status ${ap.status}`);
    }
  }
}

function allowHttpFail(u: string, status: number): boolean {
  return status === 403 && u.includes("/api/clients/presentation");
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

describe("ORK claims list screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-claims",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-claims-browser@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=111318, active=TRUE`,
      [u.id],
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active) VALUES
        ('coordinator', 'ork', 'Координатор', 'Приём, классификация, решение, исполнение, закрытие', 1, TRUE),
        ('factory_agent', 'ork', 'Агент фабрики', 'Запрос, ответ и рекламация фабрике', 2, TRUE),
        ('mechanics_agent', 'ork', 'Агент механики', 'Где повредили, запросы внутри, чья вина', 3, TRUE)
       ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title, responsibility = EXCLUDED.responsibility, active = TRUE`,
    );
    await pool.end();
    await seedOrkClaims(fx.baseUrl);
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-claims-browser@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function visit(theme: "light" | "dark", width: number, height: number, saveAs?: string) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const errors: string[] = [];
    const warns: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
      if (msg.type() === "warning") warns.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      if (allowHttpFail(u.replace(fx.baseUrl, ""), r.status())) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    await page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForFunction(
      () => {
        const root = document.getElementById("ork-claims");
        if (!root) return false;
        if (root.innerText.includes("6231")) return true;
        return root.querySelector(".ork-claim-card") !== null || root.querySelector("table.ork-cl-table tbody tr") !== null;
      },
      { timeout: 20_000 },
    );
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    const bodyText = await page.locator("#ork-claims").innerText();
    assert.ok(!bodyText.includes("<span"), `raw HTML in claims list: ${bodyText.slice(0, 200)}`);
    assert.match(bodyText, /№6231/);
    assert.match(bodyText, /ТОП/);
    assert.match(bodyText, /Координатор/);
    assert.match(bodyText, /Агент фабрики/);
    assert.match(bodyText, /№6220/);
    assert.match(bodyText, /Координатор/);
    assert.ok(await page.locator(".ork-cl-seg__badge, .ork-tab-count").count() >= 1, "tab counters expected");
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      return { sw: doc.scrollWidth, cw: doc.clientWidth };
    });
    assert.ok(overflow.sw <= overflow.cw + 1, `horizontal overflow ${overflow.sw} > ${overflow.cw}`);
    assert.match(await page.title(), /Рекламации/);
    if (errors.length) console.error("console errors:", errors);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(warns.length, 0, warns.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  it("desktop 1160 light and dark — no console/http errors", async () => {
    await visit("light", 1160, 900, "/opt/cursor/artifacts/ork-claims-1160-light.png");
    await visit("dark", 1160, 900, "/opt/cursor/artifacts/ork-claims-1160-dark.png");
  });

  it("phone 375 — cards, no horizontal scroll", async () => {
    await visit("light", 375, 812, "/opt/cursor/artifacts/ork-claims-phone-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/ork-claims-phone-dark.png");
  });
});