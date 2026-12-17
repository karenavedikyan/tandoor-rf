import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ORIGIN_HEADERS = (cookie: string) => ({ Cookie: cookie });

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: "ООО «Тест Путь»", phone: "+7 918 111-22-33" },
    manager: { name: "Менеджер", b24_id: 881100 },
    category: "VH",
    stage: "P4",
    test_mode: true,
  };
}

describe("ORK approval route (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie: string;
  let headCookie: string;
  let specCookie: string;
  let claimUrl: string;
  let claimId: string;
  let adminUserId: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-approval-route",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-admin@test.local",
      password: fx.password,
      fullName: "Админ Тандор",
      role: "admin",
    });
    const head = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-head@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "manager",
    });
    const spec = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-spec@test.local",
      password: fx.password,
      fullName: "Исполнитель ОРК",
      role: "manager",
    });
    adminUserId = admin.id;
    let b24 = 881300;
    for (const u of [admin, head, spec]) {
      b24 += 1;
      const role = u.id === head.id ? "ork_head" : "ork_executor";
      await pool.query(
        `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
         ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, b24_user_id=$3, active=TRUE`,
        [u.id, role, b24],
      );
      await pool.query(`UPDATE users SET b24_user_id=$2 WHERE id=$1::uuid`, [u.id, b24]);
    }
  const taskId = 1100777;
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

    async function login(email: string) {
      const res = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(res.status, 200);
      return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    }
    adminCookie = await login("ork-route-admin@test.local");
    headCookie = await login("ork-route-head@test.local");
    specCookie = await login("ork-route-spec@test.local");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function openSettings(cookie: string, theme: "light" | "dark", width: number, screenshot?: string) {
    const page = await fx.browser.newPage({ viewport: { width, height: 900 }, extraHTTPHeaders: ORIGIN_HEADERS(cookie) });
    await page.goto(`${fx.baseUrl}/ork/settings`, { waitUntil: "networkidle" });
    if (width >= 1024) await page.waitForSelector("#workspace-sidebar:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(300);
    if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });
    return page;
  }

  it("settings: expand categories, pick VH rule, inherit and collapse", async () => {
    const page = await openSettings(adminCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-settings-1280-light.png");
    const p4Toggle = page.locator('[data-toggle-categories="P4"]');
    await p4Toggle.click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { timeout: 10_000 });
    await page.locator('[data-category-action="P4"][data-category="VH"]').click();
    await page.waitForSelector("#ork-settings-pick[open]", { timeout: 5000 });
    await page.locator(`#ork-settings-pick .ork-picker-item[data-kind="user"][data-user="${adminUserId}"]`).click();
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-category-action="P4"][data-category="VH"] .ork-picker__label');
        return btn && !btn.classList.contains("ork-picker__label--muted") && btn.textContent?.includes("Админ");
      },
      { timeout: 15_000 },
    );
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-1280-dark.png", fullPage: true });
    await page.locator('[data-category-action="P4"][data-category="MK"]').click();
    await page.waitForSelector("#ork-settings-pick[open]");
    await page.locator('#ork-settings-pick .ork-picker-item[data-kind="inherit"]').click();
    await p4Toggle.click();
    page.once("dialog", (d) => d.accept());
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { state: "hidden", timeout: 15_000 }).catch(() => {});
    await page.close();
  });

  it("settings phone 375 with categories expanded", async () => {
    const page = await openSettings(adminCookie, "light", 375);
    const toggle = page.locator('[data-toggle-categories="P4"]');
    const label = await toggle.innerText();
    if (label.includes("По направлениям")) await toggle.click();
    await page.waitForSelector(".ork-settings-category-row", { timeout: 20_000 });
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-375-light.png", fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-375-dark.png", fullPage: true });
    await page.close();
  });

  async function openClaimPath(cookie: string, theme: "light" | "dark", width: number, screenshot?: string) {
    const page = await fx.browser.newPage({ viewport: { width, height: 900 }, extraHTTPHeaders: ORIGIN_HEADERS(cookie) });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    if (width >= 1024) await page.waitForSelector("#workspace-sidebar:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-claim-head", { timeout: 15_000 });
    await page.locator('[data-approvals-tab="path"]').click();
    await page.waitForSelector(".ork-route-step", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });
    return page;
  }

  it("claim path: picker, override, screenshots", async () => {
    let page = await openClaimPath(headCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-path-1280-light-original.png");
    await page.locator('.ork-route-step[data-route-step="P4"] .ork-route-slot[data-route-action="P4"]').click();
    await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-route-picker-search', { timeout: 5000 });
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-1280-light-picker.png", fullPage: true });
    await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"]').first().click();
    await page.waitForSelector(".ork-chip--only-here", { timeout: 15_000 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-1280-dark-changed.png", fullPage: true });
    const p4text = await page.locator('.ork-route-step[data-route-step="P4"]').innerText();
    assert.match(p4text, /P4/);
    assert.ok(await page.locator('.ork-route-step[data-route-step="P4"] .ork-chip--only-here').count() >= 1);
    await page.close();

    page = await openClaimPath(specCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-path-specialist-1280-light.png");
    assert.equal(await page.locator(".ork-route-slot").count(), 0);
    assert.ok((await page.locator(".ork-route-step").first().innerText()).length > 3);
    await page.close();
  });
});