import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

function allowHttpFail(u: string, status: number): boolean {
  return status === 403 && (u.includes("/api/clients/presentation") || u.includes("/api/profile/tanbot"));
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

describe("ORK stages settings screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie: string;
  let ropCookie: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-stages-settings",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: "test-agent-key-0123456789abcdef-XYZ",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-stages-ui-admin@test.local",
      password: fx.password,
      fullName: "Админ UI этапов",
      role: "admin",
    });
    const rop = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-stages-ui-rop@test.local",
      password: fx.password,
      fullName: "Гончаренко Дмитрий",
      role: "rop",
    });
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, stages, categories, last_seen_at)
       VALUES ('coordinator', 'ork', 'Координатор', 'Процесс', 1, TRUE, ARRAY['P1']::text[], ARRAY[]::text[], NOW())
       ON CONFLICT (code) DO NOTHING`,
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES
        ($1::uuid, 'ork_head', 111318, TRUE),
        ($2::uuid, 'sales_head', 12, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [admin.id, rop.id],
    );
    await pool.end();

    async function login(email: string) {
      const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(login.status, 200);
      return login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    }
    adminCookie = await login("ork-stages-ui-admin@test.local");
    ropCookie = await login("ork-stages-ui-rop@test.local");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function openStagesTab(cookie: string, theme: "light" | "dark", width: number, height = 900) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      if (allowHttpFail(u.replace(fx.baseUrl, ""), r.status())) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    await page.goto(`${fx.baseUrl}/ork/settings?tab=stages`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector('button[data-settings-tab="stages"]', { timeout: 15_000 });
    assert.match(await page.locator("#ork-page-subtitle").innerText(), /Названия этапов/);
    await page.waitForSelector(".ork-stages-panel", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(350);
    return { page, errors, httpFails };
  }

  async function assertClean(errors: string[], httpFails: string[]) {
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
  }

  it("list — 1280 light/dark and 375 light", async () => {
    for (const [theme, width, path] of [
      ["light", 1280, "/opt/cursor/artifacts/ork-stages-list-1280-light.png"],
      ["dark", 1280, "/opt/cursor/artifacts/ork-stages-list-1280-dark.png"],
      ["light", 375, "/opt/cursor/artifacts/ork-stages-list-375-light.png"],
    ] as const) {
      const { page, errors, httpFails } = await openStagesTab(adminCookie, theme, width);
      const text = await page.locator(".ork-stages-panel").innerText();
      assert.match(text, /Процесс \(P\)/);
      assert.match(text, /Механика \(M\)/);
      assert.match(text, /Как это работает/);
      await page.screenshot({ path, fullPage: true });
      await assertClean(errors, httpFails);
      await page.close();
    }
  });

  it("edit base stage form with code hint", async () => {
    const { page, errors, httpFails } = await openStagesTab(adminCookie, "light", 1280);
    await page.locator('.ork-stages-row[data-stage-code="P1"]').click();
    await page.waitForSelector("#ork-stages-form", { timeout: 10_000 });
    const formText = await page.locator("#ork-stages-form").innerText();
    assert.match(formText, /Изменить этап/);
    assert.match(formText, /Базовый этап: можно переименовать и скрыть, удалить нельзя/);
    assert.match(formText, /Код P1/);
    assert.match(await page.locator(".ork-stages-preview").innerText(), /Так увидят в карточке и в MAX/);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-stages-edit-base-1280-light.png", fullPage: true });
    await assertClean(errors, httpFails);
    await page.close();
  });

  it("new stage form with preview", async () => {
    const { page, errors, httpFails } = await openStagesTab(adminCookie, "light", 1280);
    await page.click("#ork-stages-new");
    await page.waitForSelector("#ork-stages-form", { timeout: 10_000 });
    await page.fill('[name="title"]', "Дополнительный контроль");
    await page.fill('[name="scale_short"]', "Контроль");
    const preview = await page.locator(".ork-stages-preview").innerText();
    assert.match(preview, /Дополнительный контроль/);
    assert.match(preview, /Контроль/);
    assert.match(await page.locator("#ork-stages-form").innerText(), /Код присвоится сам:/);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-stages-new-1280-light.png", fullPage: true });
    await assertClean(errors, httpFails);
    await page.close();
  });

  it("delete custom stage confirmation", async () => {
    const { page, errors, httpFails } = await openStagesTab(adminCookie, "light", 1280);
    await page.click("#ork-stages-new");
    await page.waitForSelector("#ork-stages-form", { timeout: 10_000 });
    await page.fill('[name="title"]', "Этап для удаления UI");
    await page.fill('[name="scale_short"]', "Удал UI");
    await page.selectOption('[name="group"]', "M");
    await page.locator('[name="after_code"]').selectOption("M5");
    await page.click('#ork-stages-form button[type="submit"]');
  await page.waitForSelector('.ork-stages-row:has-text("Этап для удаления UI")', { timeout: 20_000 });
    const row = page.locator('.ork-stages-row:has-text("Этап для удаления UI")');
    const code = await row.getAttribute("data-stage-code");
    assert.ok(code);
    await page.locator(`.ork-stages-row[data-stage-code="${code}"]`).click();
    await page.waitForSelector("[data-stage-delete]", { timeout: 10_000 });
    page.once("dialog", async (dialog) => {
      assert.match(dialog.message(), /Удалить «Этап для удаления UI»/);
      assert.match(dialog.message(), /перевести вручную/);
      await dialog.dismiss();
    });
    await page.click("[data-stage-delete]");
    await page.waitForTimeout(300);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-stages-delete-confirm-1280-light.png", fullPage: true });
    await assertClean(errors, httpFails);
    await page.close();
  });

  it("non-admin read-only view", async () => {
    const { page, errors, httpFails } = await openStagesTab(ropCookie, "light", 1280);
    const text = await page.locator(".ork-stages-panel").innerText();
    assert.match(text, /Меняет администратор/);
    assert.equal(await page.locator("#ork-stages-new").count(), 0);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-stages-readonly-1280-light.png", fullPage: true });
    await assertClean(errors, httpFails);
    await page.close();
  });
});