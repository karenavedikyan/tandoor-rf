import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/1/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Тест»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Менеджер", b24_id: 501102 },
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
  };
}

describe("ORK agent question claim UI", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie = "";
  let claimUrl = "";

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-agent-questions",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
        AGENT_WEBHOOK_TOKEN: "test-webhook-token-01",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-aq-ui@test.local",
      password: fx.password,
      fullName: "Адресат вопроса UI",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 501102, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id=501102, active=TRUE`,
      [u.id],
    );
    await pool.query(`UPDATE users SET b24_user_id = 501102 WHERE id = $1::uuid`, [u.id]);
    await pool.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    const taskId = 1096201;
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    await fetch(`${fx.origin}/api/ork/v1/claims/${taskId}`, { method: "PUT", headers, body: JSON.stringify(claimBody(taskId)) });
    await fetch(`${fx.origin}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: taskId,
        stage: "P4",
        kind: "decision",
        question: "Какой вариант выбрать для клиента?",
        options: [
          { key: "o1", label: "Замена" },
          { key: "o2", label: "Отказ" },
        ],
        addressee_b24_id: 501102,
      }),
    });
    const claim = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    claimUrl = `${fx.origin}/ork/claims/${claim.rows[0]!.id}`;
    const login = await fetch(`${fx.origin}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.origin },
      body: JSON.stringify({ email: "ork-aq-ui@test.local", password: fx.password }),
    });
    const setCookie = login.headers.get("set-cookie") ?? "";
    cookie = setCookie.split(";")[0] ?? "";
    await pool.end();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function shot(page: import("playwright").Page, theme: "light" | "dark", width: number, height: number, file: string) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-aq", { timeout: 20_000 });
    await page.screenshot({ path: `${ART}/${file}`, fullPage: true });
  }

  it("captures agent question block at 1366 and 375, light and dark", async () => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
  try {
      const ctx = await browser.newContext();
      await ctx.addCookies([
        { name: cookie.split("=")[0]!, value: cookie.split("=")[1]!, domain: new URL(fx.origin).hostname, path: "/" },
      ]);
      const page = await ctx.newPage();
      await shot(page, "light", 1366, 900, "ork-agent-question-1366-light.png");
      await shot(page, "dark", 1366, 900, "ork-agent-question-1366-dark.png");
      await shot(page, "light", 375, 812, "ork-agent-question-375-light.png");
      await shot(page, "dark", 375, 812, "ork-agent-question-375-dark.png");
      const text = await page.locator(".ork-aq").innerText();
      assert.match(text, /Какой вариант/);
      assert.match(text, /Замена/);
      await ctx.close();
    } finally {
      await browser.close();
    }
  });
});