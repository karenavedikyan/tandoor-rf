import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/1/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «К7 Дизайн»", inn: "231234567891", phone: "+7 918 000-00-07", is_top: false, is_key: false },
    manager: { name: "Куратор К7", b24_id: 501701 },
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена", client_contact: "k7@local" },
    category: "VH",
    type: "defect",
    stage: "P1",
    test_mode: true,
    ...over,
  };
}

describe("ORK claim card K7 design", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let claimId = "";

  before(async () => {
    mkdirSync(ART, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-k7-design",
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
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 4 });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k7-admin@test.local",
      password: fx.password,
      fullName: "Админ К7",
      role: "admin",
    });
    const adminRow = await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email=$1`, ["ork-k7-admin@test.local"]);
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_head',501711,TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [adminRow.rows[0]!.id],
    );
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-k7-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const taskId = 1096701;
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(claimBody(taskId)),
    });
    assert.ok(put.status === 200 || put.status === 201, await put.text());
    claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows[0]!.id;
    for (let i = 0; i < 8; i += 1) {
      await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: adminCookie },
        body: JSON.stringify({ text: `K7 этап чат ${i + 1}` }),
      });
    }
    await pool.end();
  });

  after(async () => {
    if (fx) await stopBrowserHttpFixture(fx);
  });

  it("@1366 stage dots are 24px, chat list flat, full chat link with icon", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-hstage__dot--current", { timeout: 25_000 });
    const dot = await page.locator(".ork-hstage__dot--current").first().boundingBox();
    assert.ok(dot && dot.width >= 23 && dot.width <= 25);
    const bg = await page.locator(".ork-k4-stage-card .ork-sc-msg").first().evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.match(bg, /rgba\(0,\s*0,\s*0,\s*0\)|transparent/i);
    const full = page.locator(".ork-k4-card__head--stage .ork-sc-full");
    assert.ok((await full.count()) >= 1);
    assert.ok((await full.locator(".ork-claim-ico").count()) >= 1);
    const deco = await full.evaluate((el) => getComputedStyle(el).textDecorationLine);
    assert.notEqual(deco, "underline");
    assert.equal(errors.length, 0, errors.join("\n"));
    await page.close();
  });

  it("@375 detail rows show left icons", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-details"] .ork-detail-row__icon-wrap', { timeout: 25_000 });
    const n = await page.locator('[data-testid="ork-details"] .ork-detail-row__icon-wrap').count();
    assert.ok(n >= 3);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false);
    await page.close();
  });

  it("screenshots 375 and 1366 light and dark themes", async () => {
    for (const theme of ["light", "dark"] as const) {
      for (const spec of [
        { w: 375, h: 900, name: "375" },
        { w: 1366, h: 900, name: "1366" },
      ] as const) {
        const page = await fx.browser.newPage({
          viewport: { width: spec.w, height: spec.h },
          extraHTTPHeaders: { Cookie: adminCookie },
        });
        await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
        await page.waitForSelector(".ork-k4-stage-card .ork-sc-list, .ork-vstage-chat-well .ork-sc-list", {
          timeout: 25_000,
        });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForTimeout(200);
        await page.screenshot({ path: `${ART}/ork-k7-claim-${spec.name}-${theme}.png`, fullPage: true });
        await page.close();
      }
    }
  });
});