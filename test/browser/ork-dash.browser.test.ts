import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let fx: BrowserHttpFixture;
let cookie: string;

async function seedClaim(baseUrl: string, taskId: number) {
  const r = await fetch(`${baseUrl}/api/ork/v1/claims/${taskId}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `dash-ui-${taskId}` },
    body: JSON.stringify({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-4),
      b24_url: `https://optovik.bitrix24.ru/tasks/${taskId}`,
      created_at: "2026-12-10T11:51:00+03:00",
      client: { name: "ООО Дашборд", inn: "231234567890", phone: "+7 918 000-00-00", is_top: false, is_key: false },
      manager: { name: "Менеджер", b24_id: 501 },
      fields: { product: "Пантеон", appeal_date: "2026-12-10" },
      category: "VH",
      type: "defect",
      stage: "P3",
      sla: { client_reply_due: new Date(Date.now() - 3600_000).toISOString() },
      amount_estimate: 200_000,
      repeat_of: [],
      agent_blocks: [],
      drafts: [],
      test_mode: true,
    }),
  });
  assert.equal(r.status, 201);
}

function allowHttpFail(path: string, status: number): boolean {
  return status === 403 && path.includes("/api/clients/presentation");
}

describe("ORK dashboard screen (browser)", { concurrency: false }, () => {
  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-dash",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-dash-browser@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=111318, active=TRUE`,
      [u.id],
    );
    await pool.end();
    await seedClaim(fx.baseUrl, 1067101);
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-dash-browser@test.local", password: fx.password }),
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
    page.on("console", (msg) => {
      if (msg.type() === "error" && !/\/api\/clients\/presentation.*403/i.test(msg.text())) errors.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      const p = u.replace(fx.baseUrl, "");
      if (allowHttpFail(p, r.status())) return;
      httpFails.push(`${r.status()} ${p}`);
    });
    await page.goto(`${fx.baseUrl}/ork/dash`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-dash-kpis", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(300);
    const title = await page.locator("#ork-page-title").innerText();
    assert.match(title, /Дашборд рекламаций/);
    const kpi = await page.locator(".ork-dash-kpi").first().innerText();
    assert.ok(kpi.length > 0);
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    await page.close();
  }

  it("renders dashboard and navigates to claims filter", async () => {
    await visit("light", 1280, 900, "/opt/cursor/artifacts/ork-dash-1280-light.png");
    await visit("dark", 1280, 900, "/opt/cursor/artifacts/ork-dash-1280-dark.png");
    await visit("light", 375, 812, "/opt/cursor/artifacts/ork-dash-375-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/ork-dash-375-dark.png");

    const page = await fx.browser.newPage({
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/dash`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-dash-tabs__btn[data-dash-tab='more']");
    await page.locator(".ork-dash-tabs__btn[data-dash-tab='more']").click();
    await page.waitForSelector(".ork-dash-grid--more");
    await page.locator("a.ork-dash-kpi").nth(1).click();
    await page.waitForURL(/\/ork\/claims/);
    assert.match(page.url(), /sla=overdue/);
    await page.close();
  });
});