import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

type ClaimSeed = {
  taskId: number;
  over?: Record<string, unknown>;
  approval?: boolean | Record<string, unknown>;
};

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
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
    agent_blocks: [],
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
        amount_estimate: 0,
        current_agent_code: "coordinator",
        sla: { decision_due: "2026-12-10T18:00:00+03:00" },
        client: { name: "ООО «Юг Интерьер»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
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
        current_agent_code: "coordinator",
        sla: { decision_due: "2026-12-11T18:00:00+03:00" },
      },
    },
  ];
  for (const s of seeds) {
    await fetch(`${baseUrl}/api/ork/v1/claims/${s.taskId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(s.taskId, s.over ?? {})),
    });
    if (s.approval) {
      await fetch(`${baseUrl}/api/ork/v1/approvals`, {
        method: "POST",
        headers,
        body: JSON.stringify(approvalBody(s.taskId, typeof s.approval === "object" ? s.approval : {})),
      });
    }
  }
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
        ('coordinator', 'ork', 'Координатор', '', 1, TRUE),
        ('factory_agent', 'ork', 'Агент фабрики', '', 2, TRUE)
       ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title, active = TRUE`,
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
      if (msg.type() === "error") errors.push(msg.text());
      if (msg.type() === "warning") warns.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    await page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-table--claims tbody tr", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    const bodyText = await page.locator("#ork-claims").innerText();
    assert.ok(!bodyText.includes("<span"), `raw HTML in claims list: ${bodyText.slice(0, 200)}`);
    assert.match(bodyText, /№6231/);
    assert.match(bodyText, /ТОП/);
    assert.ok(await page.locator(".ork-tab-count").count() >= 1, "tab counters expected");
    assert.ok(await page.locator(".ork-search-input").count() === 1);
    const searchBorder = await page.locator(".ork-search-input").evaluate((el) => getComputedStyle(el).borderWidth);
    assert.notEqual(searchBorder, "0px", "search input should be styled");
    assert.match(await page.title(), /Рекламации/);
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

  it("phone 375 — no console/http errors", async () => {
    await visit("light", 375, 812, "/opt/cursor/artifacts/ork-claims-phone-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/ork-claims-phone-dark.png");
  });
});