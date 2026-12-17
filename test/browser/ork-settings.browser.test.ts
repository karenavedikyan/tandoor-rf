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

describe("ORK approval settings screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie: string;
  let specialistCookie: string;
  let ropCookie: string;
  let adminUserId: string;
  let specialistUserId: string;
  let disposableOrkUserId: string;
  let factoryExpertUserId: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-settings",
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
      email: "ork-settings-admin@test.local",
      password: fx.password,
      fullName: "Админ Тандор",
      role: "admin",
    });
    const specialist = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-settings-spec@test.local",
      password: fx.password,
      fullName: "Исполнитель ОРК",
      role: "manager",
    });
    const rop = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-settings-rop@test.local",
      password: fx.password,
      fullName: "Гончаренко Дмитрий",
      role: "rop",
    });
    const newcomer = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-settings-new@test.local",
      password: fx.password,
      fullName: "Новый Сотрудник ЛК",
      role: "manager",
    });
    const disposable = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-settings-drop@test.local",
      password: fx.password,
      fullName: "На удаление из ОРК",
      role: "manager",
    });
    const factoryExpert = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-settings-factory@test.local",
      password: fx.password,
      fullName: "Ксения Фабрика",
      role: "manager",
    });
    adminUserId = admin.id;
    specialistUserId = specialist.id;
    disposableOrkUserId = disposable.id;
    factoryExpertUserId = factoryExpert.id;
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, ork_roles, b24_user_id, active, factory_coordinator, expert_categories) VALUES
        ($1::uuid, 'ork_head', ARRAY['ork_head']::text[], 111318, TRUE, FALSE, ARRAY[]::text[]),
        ($2::uuid, 'ork_executor', ARRAY['ork_executor']::text[], 111319, TRUE, FALSE, ARRAY[]::text[]),
        ($3::uuid, 'sales_head', ARRAY['sales_head']::text[], 12, TRUE, FALSE, ARRAY[]::text[]),
        ($4::uuid, 'client_manager', ARRAY['client_manager']::text[], 111320, TRUE, FALSE, ARRAY[]::text[]),
        ($5::uuid, 'project_expert', ARRAY['project_expert']::text[], 111321, TRUE, TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET
         ork_role = EXCLUDED.ork_role,
         ork_roles = EXCLUDED.ork_roles,
         b24_user_id = EXCLUDED.b24_user_id,
         active = EXCLUDED.active,
         factory_coordinator = EXCLUDED.factory_coordinator,
         expert_categories = EXCLUDED.expert_categories`,
      [admin.id, specialist.id, rop.id, disposable.id, factoryExpert.id],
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
    adminCookie = await login("ork-settings-admin@test.local");
    specialistCookie = await login("ork-settings-spec@test.local");
    ropCookie = await login("ork-settings-rop@test.local");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function visitSettings(cookie: string, theme: "light" | "dark", width: number, height: number, saveAs?: string) {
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
    await page.goto(`${fx.baseUrl}/ork/settings`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await Promise.race([
      page.waitForSelector("#ork-settings .ork-settings-table", { state: "visible", timeout: 15_000 }),
      page.waitForSelector("#ork-state:not(.clients-hidden)", { timeout: 15_000 }),
    ]);
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    return { page, errors, warns, httpFails, saveAs };
  }

  it("admin: settings table, Russian labels, journal — 1160 light/dark", async () => {
    for (const theme of ["light", "dark"] as const) {
      const { page, errors, warns, httpFails, saveAs } = await visitSettings(
        adminCookie,
        theme,
        1160,
        900,
        theme === "dark" ? "/opt/cursor/artifacts/ork-settings-1160-dark.png" : "/opt/cursor/artifacts/ork-settings-1160-light.png",
      );
      const text = await page.locator("#ork-settings").innerText();
      assert.match(text, /Приём/);
      assert.match(text, /Специалист ОРК|Ксения|Админ/);
      assert.match(text, /Второй ответ на «Решении»/);
      assert.match(text, /Как приходит запрос/);
      assert.match(text, /Согласования/);
      assert.match(text, /Сотрудники/);
      assert.match(text, /Без подтверждения/);
      assert.ok(await page.locator(".ork-picker__chev").count() >= 2);
      assert.ok(await page.locator(".ork-settings-none__chev").count() >= 1);
      assert.ok(!text.includes("<span"), `raw HTML: ${text.slice(0, 120)}`);
      assert.match(await page.locator("#ork-page-title").innerText(), /Настройка рекламаций/);
      assert.match(await page.locator("#ork-page-subtitle").innerText(), /Кто подтверждает действия агента/);
      const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
      assert.ok(overflow.sw <= overflow.cw + 1);
      assert.equal(errors.length, 0, errors.join("; "));
      assert.equal(warns.length, 0, warns.join("; "));
      assert.equal(httpFails.length, 0, httpFails.join("; "));
      if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
      await page.close();
    }
  });

  it("admin: picker panel and journal entry after save", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 900 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/settings`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    await page.click('button[data-settings-tab="journal"]');
    await page.waitForSelector(".ork-journal-list", { timeout: 5000 });
    const beforeJournal = await page.locator(".ork-journal-list").innerText();
    assert.match(beforeJournal, /Изменений пока нет/);
    await page.click('button[data-settings-tab="approvals"]');
    await page.waitForSelector(".ork-settings-table", { timeout: 5000 });
    await page.locator('[data-action="P1"]').click();
    await page.waitForSelector("#ork-settings-pick[open]", { timeout: 5000 });
    await page.locator("#ork-settings-pick .ork-picker-item[data-kind='role'][data-role='rop']").click();
    await page.waitForFunction(
      () => document.querySelector('[data-action="P1"] .ork-picker__label')?.textContent?.includes("РОП"),
      { timeout: 15_000 },
    );
    await page.click('button[data-settings-tab="journal"]');
    await page.waitForFunction(
      () => {
        const t = document.querySelector(".ork-journal-list")?.textContent || "";
        return t.length > 0 && !t.includes("Изменений пока нет");
      },
      { timeout: 15_000 },
    );
    const after = await page.locator(".ork-journal-list").innerText();
    assert.match(after, /Приём|второй ответ/);
    assert.match(after, /Админ/);
    await page.close();
  });

  it("admin: phone 375 light/dark", async () => {
    for (const theme of ["light", "dark"] as const) {
      const { page, errors, warns, httpFails } = await visitSettings(
        adminCookie,
        theme,
        375,
        812,
        theme === "dark" ? "/opt/cursor/artifacts/ork-settings-phone-dark.png" : undefined,
      );
      await page.waitForSelector(".ork-settings-table", { timeout: 10_000 });
      const pickBox = await page.locator(".ork-settings-row__pick").first().boundingBox();
      const actionBox = await page.locator(".ork-settings-row__action").first().boundingBox();
      assert.ok(pickBox && actionBox);
      assert.ok(pickBox.y > actionBox.y, "picker must be below action title on phone");
      assert.ok(Math.abs(pickBox.width - actionBox.width) < 4, "picker should be full width on phone");
      assert.equal(errors.length, 0, errors.join("; "));
      assert.equal(warns.length, 0, warns.join("; "));
      assert.equal(httpFails.length, 0, httpFails.join("; "));
      await page.close();
    }
  });

  it("specialist: no settings nav; direct URL shows forbidden, not approvals list", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 900 },
      extraHTTPHeaders: { Cookie: specialistCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/approvals`, { waitUntil: "networkidle" });
    await page.waitForSelector("#workspace-sidebar", { timeout: 15_000 });
    const nav = await page.locator("#workspace-sidebar").innerText();
    assert.ok(!nav.includes("Настройка"), `settings nav must be hidden: ${nav}`);
    await page.goto(`${fx.baseUrl}/ork/settings`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-state:not(.clients-hidden)", { timeout: 15_000 });
    const stateText = await page.locator("#ork-state").innerText();
    assert.match(stateText, /Нет доступа/);
    assert.match(stateText, /Настройки ОРК доступны координатору, администратору и директору/);
    assert.equal(await page.locator(".ork-approval-card").count(), 0);
    await page.close();
  });

  it("employees: search focus, draft, factory, expert role, validations, add and remove", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 900 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    const errors: string[] = [];
    const httpFails: string[] = [];
    const putUrls: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
    });
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      if (allowHttpFail(u.replace(fx.baseUrl, ""), r.status())) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    page.on("request", (req) => {
      if (req.method() === "PUT" && req.url().includes("/api/ork/admin/profiles/")) putUrls.push(req.url());
    });
    await page.goto(`${fx.baseUrl}/ork/settings?tab=employees`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-emp-search", { timeout: 15_000 });
    const search = page.locator("#ork-emp-search");
    const rowCount = () => page.locator("#ork-emp-list .ork-emp-row").count();
    assert.ok((await rowCount()) >= 4, "expected several employees in seed");
    await search.click();
    await page.keyboard.type("Ксе");
    assert.equal(await search.evaluate((el) => document.activeElement === el), true);
    assert.equal(await rowCount(), 1, "search «Ксе» must leave one row");
    assert.match(await page.locator("#ork-emp-list").innerText(), /Ксения/);
    await search.fill("");
    await page.locator(`[data-emp-edit="${factoryExpertUserId}"]`).click();
    await page.waitForSelector("[data-emp-factory]", { timeout: 5000 });
    assert.equal(await page.locator("[data-emp-factory]").isChecked(), true);
    await page.locator("[data-emp-factory]").click();
    await page.locator("[data-emp-save]").click();
    await page.waitForFunction(
      () => !document.querySelector(".ork-emp-form"),
      { timeout: 15_000 },
    );
    await page.locator(`[data-emp-edit="${factoryExpertUserId}"]`).click();
    await page.waitForSelector("[data-emp-factory]", { timeout: 5000 });
    assert.equal(await page.locator("[data-emp-factory]").isChecked(), false);
    await page.locator("[data-emp-factory]").click();
    await page.locator("[data-emp-save]").click();
    await page.waitForFunction(() => !document.querySelector(".ork-emp-form"), { timeout: 15_000 });
    await page.locator(`[data-emp-edit="${factoryExpertUserId}"]`).click();
    await page.waitForSelector("[data-emp-factory]", { timeout: 5000 });
    assert.equal(await page.locator("[data-emp-factory]").isChecked(), true);
    await page.locator("[data-emp-cancel]").click();

    await page.locator(`[data-emp-edit="${specialistUserId}"]`).click();
    await page.waitForSelector('[data-emp-role="project_expert"]', { timeout: 5000 });
    await page.locator('[data-emp-role="project_expert"]').click();
    await page.waitForSelector('[data-emp-cat="VH"]', { timeout: 5000 });
    await page.locator('[data-emp-cat="VH"]').click();
    await page.locator("[data-emp-save]").click();
    await page.waitForFunction(() => !document.querySelector(".ork-emp-form"), { timeout: 15_000 });
    assert.match(await page.locator("#ork-emp-list").innerText(), /Эксперт проекта|ВХ/);

    await page.locator(`[data-emp-edit="${specialistUserId}"]`).click();
    await page.waitForSelector("[data-emp-save]", { timeout: 5000 });
    while ((await page.locator("[data-emp-role].ork-role-tag--on").count()) > 0) {
      await page.locator("[data-emp-role].ork-role-tag--on").first().click();
    }
    await page.locator("[data-emp-save]").click();
    assert.match(await page.locator("[data-emp-form-err]").innerText(), /Выберите хотя бы одну роль/);
    await page.locator('[data-emp-role="project_expert"]').click();
    await page.locator("[data-emp-save]").click();
    assert.match(await page.locator("[data-emp-form-err]").innerText(), /Эксперту нужно хотя бы одно направление/);
    await page.locator("[data-emp-cancel]").click();

    putUrls.length = 0;
    await page.locator(`[data-emp-edit="${disposableOrkUserId}"]`).click();
    await page.waitForSelector("[data-emp-remove]", { timeout: 5000 });
    page.once("dialog", async (dialog) => {
      await dialog.accept();
    });
    await page.locator("[data-emp-remove]").click();
    await page.waitForFunction(
      (id) => !document.querySelector(`[data-emp-row="${id}"]`),
      disposableOrkUserId,
      { timeout: 15_000 },
    );
    assert.equal(putUrls.length, 1, `expected single PUT, got: ${putUrls.join("; ")}`);

    await page.locator("#ork-emp-add-btn").click();
    await page.waitForSelector(".ork-emp-add", { timeout: 5000 });
    await page.locator(`[data-emp-pick]`).filter({ hasText: "Новый Сотрудник" }).first().click();
    await page.locator('[data-emp-role="client_manager"]').click();
    await page.fill("[data-emp-b24]", "441122");
    await page.locator("[data-emp-save]").click();
    await page.waitForFunction(
      () => /Новый Сотрудник/.test(document.querySelector(".ork-emp-list")?.textContent || ""),
      { timeout: 15_000 },
    );

    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    await page.close();
  });

  it("connection: executor, webhook test, admin copies", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 900 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
    });
    await page.goto(`${fx.baseUrl}/ork/settings?tab=connection`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-executor-card", { timeout: 15_000 });
    const text = await page.locator("#ork-settings").innerText();
    assert.match(text, /Исполнитель/);
    assert.match(text, /Проверить связь/);
    assert.match(text, /Копии администратору/);
    assert.match(text, /Дублировать все уведомления ОРК/);
    await page.click("#ork-webhook-test");
    await page.waitForTimeout(800);
    assert.equal(errors.length, 0, errors.join("; "));
    await page.close();
  });

  it("connection: webhook delivery labels, claim number, event filter", async () => {
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const claimNo = "770042";
    const deliveryTaken = "browser-settings-webhook-taken";
    const deliveryArchived = "browser-settings-webhook-archived";
    await pool.query(
      `DELETE FROM ork_agent_webhook_outbox WHERE delivery_id IN ($1, $2)`,
      [deliveryTaken, deliveryArchived],
    );
    await pool.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, delivered_at)
       VALUES ($1, 'claim.taken', $3::jsonb, 'delivered', NOW()),
              ($2, 'claim.archived', $4::jsonb, 'delivered', NOW())`,
      [
        deliveryTaken,
        deliveryArchived,
        JSON.stringify({ claim_no: claimNo, claim_b24_task_id: 770042 }),
        JSON.stringify({ claim_no: claimNo, claim_b24_task_id: 770042 }),
      ],
    );
    const page = await fx.browser.newPage({
      viewport: { width: 375, height: 740 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    const errors: string[] = [];
    const httpFails: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
    });
    page.on("response", (res) => {
      const u = res.url();
      const st = res.status();
      if (st >= 400 && !allowHttpFail(u, st)) httpFails.push(`${st} ${u}`);
    });
    await page.goto(`${fx.baseUrl}/ork/settings?tab=connection`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-webhook-log", { timeout: 15_000 });
    const logText = await page.locator("#ork-webhook-log").innerText();
    assert.doesNotMatch(logText, /№—/);
    assert.doesNotMatch(logText, /\bclaim\./);
    assert.doesNotMatch(logText, /\bapproval\./);
    assert.match(logText, new RegExp(`№${claimNo}`));
    const filter = page.locator("#ork-webhook-event-filter");
    assert.equal(await filter.evaluate((el) => el.tagName), "SELECT");
    const firstOpt = await filter.locator("option").first().innerText();
    assert.match(firstOpt, /Все события/);
    await filter.selectOption("claim.archived");
    await page.waitForFunction(
      (no) => {
        const t = document.querySelector("#ork-webhook-log")?.textContent || "";
        return t.includes("в архиве") && t.includes(`№${no}`) && !t.includes("взята в работу");
      },
      claimNo,
      { timeout: 10_000 },
    );
    const scrollW = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(scrollW <= 1, `horizontal overflow ${scrollW}px`);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    await page.close();
    await pool.query(`DELETE FROM ork_agent_webhook_outbox WHERE delivery_id IN ($1, $2)`, [deliveryTaken, deliveryArchived]);
    await pool.end();
  });

  it("ROP: settings screen loads", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 900 },
      extraHTTPHeaders: { Cookie: ropCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/settings`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    const nav = await page.locator("#workspace-sidebar").innerText();
    assert.match(nav, /Настройка/);
    await page.close();
  });
});