import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «СтройДом»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Морозов Алексей", b24_id: 501 },
    fields: {
      realization_no: "Р-77",
      realization_date: "2026-12-01",
      appeal_date: "2026-12-10",
      product: "Пантеон",
      qty: 1,
      defect_reason: "Дефект",
      client_requirement: "Замена",
      media: [],
    },
    category: "VH",
    type: "defect",
    stage: "P5",
    test_mode: true,
    current_agent_code: "coordinator",
    agent_blocks: [
      {
        agent: "coordinator",
        title: "Координатор",
        task: "Вести претензию",
        status: "working",
        kind: "result",
        text: "В работе. " + "x".repeat(200),
        updated_at: "2026-12-10T09:15:00+03:00",
      },
      {
        agent: "expert",
        title: "Эксперт",
        status: "done",
        kind: "proposal",
        text: "Типовое решение.",
        updated_at: "2026-12-10T08:00:00+03:00",
      },
      {
        agent: "factory_agent",
        title: "Агент фабрики",
        status: "working",
        text: "Ждём фабрику.",
        updated_at: "2026-12-10T07:00:00+03:00",
      },
    ],
  };
}

describe("ORK claim agent work block (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;
  let claimUrl: string;
  let claimId: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-claim-agent-work",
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
      email: "ork-agent-work-browser@test.local",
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
      `INSERT INTO ork_agents (code, section, title, active) VALUES
       ('coordinator', 'ork', 'Координатор', TRUE),
       ('expert', 'ork', 'Эксперт', TRUE),
       ('factory_agent', 'ork', 'Агент фабрики', TRUE)
       ON CONFLICT (code) DO NOTHING`,
    );
    const taskId = 1066240;
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(claimBody(taskId)),
    });
    assert.ok(put.status === 200 || put.status === 201);
    const row = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [taskId]);
    claimId = row.rows[0]!.id;
    claimUrl = `${fx.baseUrl}/ork/claims/${claimId}`;
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-agent-work-browser@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function openClaim(theme: "light" | "dark", width: number, saveAs?: string) {
    const page = await fx.browser.newPage({ viewport: { width, height: 900 }, extraHTTPHeaders: { Cookie: cookie } });
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(300);
    await page.waitForSelector("#ork-claim-agents", { timeout: 10_000 });
    const text = await page.locator("#ork-claim-agents").innerText();
    assert.match(text, /Работа агентов/);
    assert.match(text, /Поручено:/);
    assert.match(text, /Показать полностью/);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.ok(overflow);
    assert.equal(errors.filter((e) => !/favicon|403.*presentation/i.test(e)).length, 0, errors.join("; "));
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: false });
    await page.close();
  }

  it("375px light shows agent work rows", async () => {
    await openClaim("light", 375, "test/browser/.attachments-ork-claim-agent-work/claim-agent-work-375-light.png");
  });

  it("1366px dark shows agent work rows", async () => {
    await openClaim("dark", 1366, "test/browser/.attachments-ork-claim-agent-work/claim-agent-work-1366-dark.png");
  });

  it("timeline navigation highlights agent row", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: cookie } });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-timeline-item--nav", { timeout: 15_000 });
    await page.locator(".ork-timeline-item--nav").first().click();
    await page.waitForTimeout(600);
    const flashed = await page.locator(".ork-agent-work-row.ork-timeline-flash").count();
    assert.ok(flashed >= 1);
    await page.close();
  });
});