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
    amount_estimate: 250_000,
    client_is_key: true,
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
  let disabledUserId: string;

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
    const brokenRuleUser = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-broken@test.local",
      password: fx.password,
      fullName: "Сломанный Соглас",
      role: "manager",
    });
    adminUserId = admin.id;
    disabledUserId = brokenRuleUser.id;
    let b24 = 881300;
    for (const u of [admin, head, spec, brokenRuleUser]) {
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

    await pool.query(
      `INSERT INTO ork_approval_category_rules (action_code, category, approver_kind, approver_user_id, approver_role, broken, updated_at, updated_by)
       VALUES ('P4', 'VH', 'user', $1::uuid, NULL, TRUE, NOW(), $2::uuid)
       ON CONFLICT (action_code, category) DO UPDATE SET approver_kind='user', approver_user_id=$1::uuid, broken=TRUE`,
      [disabledUserId, adminUserId],
    );
    await pool.query(`UPDATE users SET status='disabled' WHERE id=$1::uuid`, [disabledUserId]);
    await pool.end();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function ensureP4CategoriesOpen(page: Awaited<ReturnType<BrowserHttpFixture["browser"]["newPage"]>>) {
    const row = page.locator('[data-category-action="P4"][data-category="VH"]');
    if (await row.count()) return;
    const toggle = page.locator('[data-toggle-categories="P4"]');
    if (/По направлениям/i.test(await toggle.innerText())) {
      await toggle.click();
      await row.waitFor({ timeout: 10_000 });
    }
  }

  async function waitCategoryRowLabel(page: Awaited<ReturnType<BrowserHttpFixture["browser"]["newPage"]>>, action: string, cat: string, pattern: RegExp) {
    await page.waitForFunction(
      ({ act, c, src, fl }) => {
        const el = document.querySelector(`[data-category-action="${act}"][data-category="${c}"] .ork-picker__label`);
        return el && new RegExp(src, fl).test(el.textContent || "");
      },
      { act: action, c: cat, src: pattern.source, fl: pattern.flags.replace("g", "") },
      { timeout: 20_000 },
    );
  }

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

  it("settings: broken rule, inherit/none labels, picker highlight, collapse", async () => {
    const page = await openSettings(adminCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-settings-1280-light.png");
    const p4Toggle = page.locator('[data-toggle-categories="P4"]');
    await p4Toggle.click();
    const vh = page.locator('[data-category-action="P4"][data-category="VH"]');
    await vh.waitFor({ timeout: 10_000 });
    assert.ok(await vh.evaluate((el) => el.classList.contains("ork-picker--broken")));
    assert.match(await page.locator(".ork-settings-category-row__hint--err").first().innerText(), /Сотрудник недоступен/i);

    await vh.click();
    await page.waitForSelector("#ork-settings-pick[open]");
    await page.locator('#ork-settings-pick .ork-picker-item[data-kind="inherit"]').click();
    await page.waitForResponse(
      (r) => r.request().method() === "DELETE" && r.url().includes("/settings/approvals/P4/category/VH"),
      { timeout: 15_000 },
    );
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    await ensureP4CategoriesOpen(page);
    const vhAfterInherit = page.locator('[data-category-action="P4"][data-category="VH"]');
    await vhAfterInherit.waitFor({ timeout: 10_000 });
    assert.ok(!(await vhAfterInherit.evaluate((el) => el.classList.contains("ork-picker--broken"))));
    assert.match(await vhAfterInherit.locator(".ork-picker__label").innerText(), /Как общий/i);

    await vhAfterInherit.click();
    await page.waitForSelector("#ork-settings-pick[open]");
    await page.locator('#ork-settings-pick .ork-picker-item[data-kind="none"]').click();
    await page.waitForResponse(
      (r) => r.request().method() === "PUT" && r.url().includes("/settings/approvals/P4/category/VH"),
      { timeout: 15_000 },
    );
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    await ensureP4CategoriesOpen(page);
    const vhAfterNone = page.locator('[data-category-action="P4"][data-category="VH"]');
    await waitCategoryRowLabel(page, "P4", "VH", /без подтверждения/i);
    assert.match(await vhAfterNone.locator(".ork-picker__label").innerText(), /без подтверждения/i);
    await vhAfterNone.click();
    await page.waitForSelector("#ork-settings-pick[open]");
    assert.equal(await page.locator("#ork-settings-pick .ork-picker-item--current").count(), 1);
    await page.evaluate(() => {
      const d = document.getElementById("ork-settings-pick");
      if (d && "close" in d && d.open) d.close();
    });

    const toggleAfterNone = page.locator('[data-toggle-categories="P4"]');
    if (/Один на все направления/i.test(await toggleAfterNone.innerText())) {
      page.once("dialog", (dialog) => dialog.accept());
      await toggleAfterNone.click();
    }
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { state: "hidden", timeout: 15_000 });

    await page.setViewportSize({ width: 375, height: 900 });
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-375-light.png", fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-1280-dark.png", fullPage: true });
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

  it("claim path: overrides, geometry 1280/375, specialist read-only", async () => {
    let page = await openClaimPath(headCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-path-1280-light-original.png");
    const texts = await page.locator(".ork-route-step").allInnerTexts();
    assert.ok(!texts.some((t) => /\bM1\b|\bF1\b/.test(t)));

    const p4 = page.locator('.ork-route-step[data-route-step="P4"]');
    await p4.locator('.ork-route-slot[data-route-slot="1"]').click();
    await page.locator(`.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"][data-user="${adminUserId}"]`).click();
    await page.waitForSelector(".ork-chip--only-here", { timeout: 15_000 });

    if (await p4.locator('[data-route-slot="2"]').count()) {
      await p4.locator('[data-route-slot="2"]').click();
      await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="none"]').click();
      await page.waitForSelector('.ork-route-step[data-route-step="P4"] [data-route-slot="2"] .ork-picker__label', { timeout: 15_000 });
      await page.waitForFunction(() => {
        const el = document.querySelector('.ork-route-step[data-route-step="P4"] [data-route-slot="2"] .ork-picker__label');
        return el && /Без второго/i.test(el.textContent || "");
      });
      assert.match(await p4.innerText(), /Без второго/i);
    }

    const pathCount = page.locator('[data-approvals-tab="path"] .ork-count');
    assert.ok(await pathCount.isVisible());
    const countBeforeReset = Number((await pathCount.innerText()).trim());

    await p4.locator("[data-route-reset-step]").click();
    await page.waitForFunction(() => {
      const chip = document.querySelector('.ork-route-step[data-route-step="P4"] .ork-chip--only-here');
      return !chip;
    }, { timeout: 15_000 });

    await p4.locator('.ork-route-slot[data-route-slot="1"]').click();
    await page.locator(`.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"][data-user="${adminUserId}"]`).click();
    await page.waitForSelector(".ork-chip--only-here", { timeout: 15_000 });

    await page.route(`**/api/ork/claims/${claimId}/approval-route/P4`, async (route) => {
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "Тестовая ошибка сохранения" } }),
      });
    });
    await p4.locator('.ork-route-slot[data-route-slot="1"]').click();
    await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="none"]').click();
    const rowErr = p4.locator('[data-route-error-for="P4"]');
    await rowErr.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(await rowErr.innerText(), /Тестовая ошибка сохранения/i);
    await page.unroute(`**/api/ork/claims/${claimId}/approval-route/P4`);

    const resetAll = page.locator("[data-route-reset-all]");
    if (await resetAll.isVisible()) {
      await resetAll.click();
      await page.waitForFunction(() => !document.querySelector(".ork-chip--only-here"), { timeout: 15_000 });
      assert.ok(!(await pathCount.isVisible().catch(() => false)) || Number((await pathCount.innerText()).trim()) < countBeforeReset);
    }

    const addSel = page.locator("#ork-route-addable");
    if (await addSel.count()) {
      const firstOpt = await addSel.locator("option").nth(1).getAttribute("value");
      if (firstOpt) {
        await addSel.selectOption(firstOpt);
        await page.waitForSelector(`.ork-route-step[data-route-step="${firstOpt}"]`, { timeout: 10_000 });
        await page.locator(`.ork-route-step[data-route-step="${firstOpt}"] [data-route-reset-step]`).click();
        await page.waitForSelector(`.ork-route-step[data-route-step="${firstOpt}"]`, { state: "hidden", timeout: 15_000 }).catch(() => {});
      }
    }

    const mainBox = await p4.locator(".ork-route-step__main").boundingBox();
    assert.ok(mainBox && mainBox.height <= 60);
    const slotBoxes = await p4.locator(".ork-route-slot").all();
    if (slotBoxes.length >= 2) {
      const b1 = await slotBoxes[0]!.boundingBox();
      const b2 = await slotBoxes[1]!.boundingBox();
      assert.ok(b1 && b2 && Math.abs(b1.y - b2.y) < 8);
    }

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-1280-dark-changed.png", fullPage: true });
    await page.setViewportSize({ width: 375, height: 900 });
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-375-light.png", fullPage: true });
    await page.close();

    page = await openClaimPath(specCookie, "light", 1280);
    assert.equal(await page.locator(".ork-route-slot").count(), 0);
    await page.close();
  });

  it("done step read-only summary", async () => {
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    await pool.query(`UPDATE ork_claims SET stage='P5' WHERE id=$1::uuid`, [claimId]);
    await pool.end();
    const page = await openClaimPath(headCookie, "light", 1280);
    const p4 = page.locator('.ork-route-step[data-route-step="P4"]');
    assert.equal(await p4.locator(".ork-route-slot").count(), 0);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-done-1280.png", fullPage: true });
    await page.close();
    const pool2 = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    await pool2.query(`UPDATE ork_claims SET stage='P4' WHERE id=$1::uuid`, [claimId]);
    await pool2.end();
  });
});