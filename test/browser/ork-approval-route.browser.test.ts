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
  let pool: Pool;
  let adminCookie: string;
  let headCookie: string;
  let specCookie: string;
  let directorCookie: string;
  let directorUserId: string;
  let claimUrl: string;
  let claimId: string;
  let taskId: number;
  let adminUserId: string;
  let brokenTargetUserId: string;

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
    pool = new Pool({ connectionString: fx.databaseUrl, max: 5 });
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
    const director = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-director@test.local",
      password: fx.password,
      fullName: "Директор Тестов",
      role: "director",
    });
    const spec = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-spec@test.local",
      password: fx.password,
      fullName: "Исполнитель ОРК",
      role: "manager",
    });
    adminUserId = admin.id;
    directorUserId = director.id;
    const brokenTarget = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-route-broken-ui@test.local",
      password: fx.password,
      fullName: "Сломанный Согласующий",
      role: "manager",
    });
    brokenTargetUserId = brokenTarget.id;
    let b24 = 881300;
    for (const u of [admin, head, director, spec]) {
      b24 += 1;
      const role = u.id === head.id ? "ork_head" : "ork_executor";
      await pool.query(
        `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
         ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, b24_user_id=$3, active=TRUE`,
        [u.id, role, b24],
      );
      await pool.query(`UPDATE users SET b24_user_id=$2 WHERE id=$1::uuid`, [u.id, b24]);
    }
    taskId = 1100777;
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
    directorCookie = await login("ork-route-director@test.local");

    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "role", approver_role: "director" }),
    });
  });

  after(async () => {
    await pool.end();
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

  async function pathTabCount(page: Awaited<ReturnType<typeof openClaimPath>>) {
    const el = page.locator('[data-approvals-tab="path"] .ork-count');
    if ((await el.count()) === 0) return 0;
    return Number((await el.innerText()).trim());
  }

  async function isUiVisible(page: Awaited<ReturnType<typeof openClaimPath>>, selector: string) {
    const loc = page.locator(selector);
    if ((await loc.count()) === 0) return false;
    return loc.first().evaluate((el) => {
      const st = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      return (
        st.display !== "none" &&
        st.visibility !== "hidden" &&
        Number(st.opacity) > 0 &&
        box.width > 0 &&
        box.height > 0
      );
    });
  }

  async function pickInDialog(page: Awaited<ReturnType<typeof openSettings>>, selector: string) {
    await page.locator(selector).click();
    await page.waitForSelector("#ork-settings-pick[open]", { timeout: 5000 });
  }

  it("settings: inherit, none, broken rule, collapse with confirm", async () => {
    await pool.query(`DELETE FROM ork_approval_category_rules WHERE action_code='P4'`);
    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "role", approver_role: "director" }),
    });

    const page = await openSettings(adminCookie, "light", 1280);
    await page.locator('[data-toggle-categories="P4"]').click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { timeout: 10_000 });

    await pickInDialog(page, '[data-category-action="P4"][data-category="VH"]');
    await page.locator('#ork-settings-pick .ork-picker-item[data-kind="inherit"]').click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-category-action="P4"][data-category="VH"] .ork-picker__label');
      return btn && btn.classList.contains("ork-picker__label--muted") && btn.textContent?.includes("Как общий");
    }, { timeout: 15_000 });
    const vhHint = await page.locator('[data-category-action="P4"][data-category="VH"]').locator("xpath=..").locator(".ork-settings-category-row__hint").innerText();
    assert.match(vhHint, /подтверждает/);

    await pickInDialog(page, '[data-category-action="P4"][data-category="MK"]');
    await page.locator('#ork-settings-pick .ork-picker-item[data-kind="none"]').click();
    await page.waitForFunction(() => {
      const lbl = document.querySelector('[data-category-action="P4"][data-category="MK"] .ork-picker__label');
      return lbl && /Без подтверждения/.test(lbl.textContent || "");
    }, { timeout: 15_000 });
    const mkHint = await page.locator('[data-category-action="P4"][data-category="MK"]').locator("xpath=..").locator(".ork-settings-category-row__hint").innerText();
    assert.match(mkHint, /без подтверждения/i);

    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4/category/VH`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "user", approver_user_id: brokenTargetUserId }),
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    await page.locator('[data-toggle-categories="P4"]').click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { timeout: 10_000 });
    await pool.query(`UPDATE users SET status='disabled' WHERE id=$1::uuid`, [brokenTargetUserId]);
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".ork-settings-table", { timeout: 15_000 });
    await page.locator('[data-toggle-categories="P4"]').click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"].ork-picker--broken', { timeout: 15_000 });
    assert.ok((await page.locator('[data-category-action="P4"][data-category="VH"].ork-picker--broken').count()) >= 1);
    assert.match(await page.locator(".ork-settings-category-row__hint--err").innerText(), /недоступен/i);
    await pool.query(`UPDATE users SET status='active' WHERE id=$1::uuid`, [brokenTargetUserId]);

    page.once("dialog", (d) => d.accept());
    await page.locator('[data-toggle-categories="P4"]').click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { state: "hidden", timeout: 15_000 });
    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "role", approver_role: "director" }),
    });
    await page.close();
  });

  it("settings responsive 1280 and 375 themes", async () => {
    const page = await openSettings(adminCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-settings-1280-light.png");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-1280-dark.png", fullPage: true });
    await page.setViewportSize({ width: 375, height: 900 });
    const toggle = page.locator('[data-toggle-categories="P4"]');
    if ((await toggle.innerText()).includes("По направлениям")) await toggle.click();
    await page.waitForSelector(".ork-settings-category-row", { timeout: 20_000 });
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-375-light.png", fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-settings-375-dark.png", fullPage: true });
    await page.close();
  });

  it("claim path: edits, counter, branch, done, errors, specialist, geometry", async () => {
    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "role", approver_role: "director" }),
    });

    let page = await openClaimPath(headCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-path-1280-light-original.png");
    assert.equal(await pathTabCount(page), 0);
    assert.ok((await page.locator(".ork-route-step").allTextContents()).every((t) => !t.includes("M1")));
    assert.equal(await isUiVisible(page, "[data-route-reset-all]"), false);

    const p4Step = page.locator('.ork-route-step[data-route-step="P4"]');
    await p4Step.locator('.ork-route-slot[data-route-slot="1"]').click();
    await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"]', { timeout: 5000 });
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-1280-light-picker.png", fullPage: true });
  await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"]').first().click();
    await page.waitForSelector('.ork-route-step[data-route-step="P4"] .ork-chip--only-here', { timeout: 15_000 });
    assert.equal(await pathTabCount(page), 1);
    assert.equal(await isUiVisible(page, "[data-route-reset-all]"), true);
    let p4Label = await p4Step.locator('.ork-route-slot[data-route-slot="1"] .ork-picker__label').innerText();
    assert.match(p4Label, /Админ|Директор|Облучкова|Исполнитель/);

    if ((await p4Step.locator("[data-route-add-second]").count()) > 0) {
      await p4Step.locator("[data-route-add-second]").click();
      await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"]', { timeout: 5000 });
      await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"]').nth(1).click();
      await page.waitForSelector('.ork-route-step[data-route-step="P4"] .ork-route-slot[data-route-slot="2"]', { timeout: 15_000 });
    }
    const slotBoxes = await p4Step.locator(".ork-route-slot").evaluateAll((nodes) =>
      nodes.slice(0, 2).map((n) => n.getBoundingClientRect()),
    );
    assert.ok(slotBoxes.length >= 2);
    assert.ok(Math.abs(slotBoxes[0]!.top - slotBoxes[1]!.top) < 6);
    const rowBox = await p4Step.locator(".ork-route-step__row").boundingBox();
    assert.ok(rowBox && rowBox.height <= 60);

    assert.ok((await p4Step.locator('.ork-route-slot[data-route-slot="2"]').count()) > 0);
    await p4Step.locator('.ork-route-slot[data-route-slot="2"]').click();
    await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"]', { timeout: 10_000 });
    const noneBtn = page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="none"]');
    await noneBtn.waitFor({ state: "visible", timeout: 5000 });
    await noneBtn.click();
    await page.waitForSelector(
      '.ork-route-step[data-route-step="P4"] .ork-route-step__note--ok:not(.clients-hidden)',
      { timeout: 20_000 },
    );
    await page.waitForFunction(() => {
      const step = document.querySelector('.ork-route-step[data-route-step="P4"]');
      return Boolean(step && /Без второго/.test(step.textContent || ""));
    }, { timeout: 15_000 });
    assert.match(await p4Step.innerText(), /Без второго/);
    const slot2Label = p4Step.locator('.ork-route-slot[data-route-slot="2"] .ork-picker__label');
    if ((await slot2Label.count()) > 0) {
      assert.doesNotMatch(await slot2Label.innerText(), /Без подтверждения/);
    }

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-1280-dark-changed.png", fullPage: true });
    const chipColor = await page.locator(".ork-chip--only-here").evaluate((el) => getComputedStyle(el).color);
    assert.ok(chipColor, chipColor);

    await page.route(`**/api/ork/claims/${claimId}/approval-route/P4`, async (route) => {
      await route.fulfill({
        status: 422,
        contentType: "application/json",
        body: JSON.stringify({ error: "Тестовая ошибка под строкой" }),
      });
    });
    await p4Step.locator('.ork-route-slot[data-route-slot="1"]').click();
    await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"]', { timeout: 5000 });
    await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"]').first().click();
    await page.waitForSelector('.ork-route-step[data-route-step="P4"] .ork-route-step__error:not(.clients-hidden)', { timeout: 10_000 });
    assert.match(await p4Step.locator("[data-route-error-for]").innerText(), /Тестовая ошибка под строкой/);
    await page.unrouteAll();

    await p4Step.locator("[data-route-reset-step]").click();
    await page.waitForFunction(() => !document.querySelector('.ork-route-step[data-route-step="P4"] .ork-chip--only-here'), { timeout: 15_000 });
    assert.equal(await pathTabCount(page), 0);
    assert.equal(await isUiVisible(page, "[data-route-reset-all]"), false);
    const resetNote = await p4Step.locator("[data-route-note-for]").innerText();
    assert.match(resetNote, /возвращён|правилам/i);

    const addSel = page.locator("#ork-route-addable");
    if ((await addSel.locator("option").count()) > 1) {
      const val = await addSel.locator("option").nth(1).getAttribute("value");
      if (val) {
        await addSel.selectOption(val);
        await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="' + val + '"]', { timeout: 5000 });
        await page.locator('.ork-route-inline-picker[data-route-picker-for="' + val + '"] .ork-picker-item[data-route-pick="user"]').first().click();
        await page.waitForSelector('.ork-route-step[data-route-step="' + val + '"] .ork-chip--only-here', { timeout: 15_000 });
        assert.ok(await pathTabCount(page) >= 1);
        await page.locator("[data-route-reset-all]").click();
        await page.waitForFunction(
          () => !document.querySelector("[data-route-reset-all]") || getComputedStyle(document.querySelector("[data-route-reset-all]")!).display === "none",
          { timeout: 15_000 },
        );
        assert.equal(await isUiVisible(page, "[data-route-reset-all]"), false);
      }
    }

    await page.close();

    const appr = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        claim_b24_task_id: taskId,
        stage: "P4",
        section: "ork",
        object_type: "claim",
        agent_code: "coordinator",
        question: "Пройденный P4",
        options: ["ok"],
        due_at: new Date(Date.now() + 86400000).toISOString(),
        priority: "normal",
      }),
    });
    assert.equal(appr.status, 201);
    const approvalId = (await appr.json()).approval_id as string;
    const dec = await fetch(`${fx.baseUrl}/api/ork/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: directorCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ decision: "ok" }),
    });
    assert.equal(dec.status, 200);
    const stageMove = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: headCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ stage: "P5" }),
    });
    assert.equal(stageMove.status, 200);

    page = await openClaimPath(headCookie, "light", 1280);
    const doneStep = page.locator('.ork-route-step[data-route-step="P4"]');
    assert.match(await doneStep.innerText(), /пройден/i);
    assert.equal(await doneStep.locator("[data-route-action]").count(), 0);
    assert.ok(await doneStep.locator(".ork-route-done-text").count() >= 1);
    await page.close();

    page = await openClaimPath(specCookie, "light", 1280, "/opt/cursor/artifacts/ork-approval-path-specialist-1280-light.png");
    assert.equal(await page.locator(".ork-route-slot").count(), 0);
    assert.ok((await page.locator(".ork-route-step").first().innerText()).length > 3);
    await page.close();

    page = await openClaimPath(headCookie, "light", 375);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-375-light.png", fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-approval-path-375-dark.png", fullPage: true });
    await page.close();
  });

  it("claim path: inline picker search keeps focus and filters", async () => {
    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await pool.query(
      `DELETE FROM ork_approval_approvers WHERE approval_id IN (SELECT id FROM ork_approvals WHERE claim_id=$1::uuid)`,
      [claimId],
    );
    await pool.query(`DELETE FROM ork_approvals WHERE claim_id=$1::uuid`, [claimId]);
    await pool.query(`UPDATE ork_claims SET stage='P4' WHERE id=$1::uuid`, [claimId]);
    const page = await openClaimPath(headCookie, "light", 1280);
    const p4Step = page.locator('.ork-route-step[data-route-step="P4"]');
    await p4Step.locator('.ork-route-slot[data-route-slot="1"]').click();
    await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"]', { timeout: 5000 });
    const routeSearch = page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-route-picker-search');
    await routeSearch.pressSequentially("адм", { delay: 45 });
    assert.equal(await routeSearch.inputValue(), "адм");
    assert.equal(await routeSearch.evaluate((el) => el === document.activeElement), true);
    assert.ok((await page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="user"]').count()) >= 1);
    await routeSearch.press("Escape");
    await page.waitForFunction(
      () => !document.querySelector('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-route-picker-search'),
      { timeout: 5000 },
    );
    await p4Step.locator('.ork-route-slot[data-route-slot="1"]').click();
    await routeSearch.waitFor({ state: "visible", timeout: 5000 });
    await page.locator(".ork-route-hint").click();
    await page.waitForFunction(
      () => !document.querySelector('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-route-picker-search'),
      { timeout: 5000 },
    );
    await page.close();
  });

  it("settings: no horizontal overflow at 390 with categories expanded", async () => {
    const page = await openSettings(adminCookie, "light", 390);
    const toggle = page.locator('[data-toggle-categories="P4"]');
    if ((await toggle.innerText()).includes("По направлениям")) await toggle.click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { timeout: 15_000 });
    const fit = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const layout = document.querySelector(".ork-settings-layout");
      return {
        doc: document.documentElement.scrollWidth <= vw + 1,
        layout: !layout || (layout as HTMLElement).scrollWidth <= (layout as HTMLElement).clientWidth + 1,
      };
    });
    assert.ok(fit.doc && fit.layout);
    await page.setViewportSize({ width: 360, height: 900 });
    await page.waitForTimeout(200);
    const fit360 = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.ok(fit360);
    await page.close();
  });

  it("claim path: open request slot1 gap and answered chip", async () => {
    async function cleanupApprovals() {
      await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
      await pool.query(
        `DELETE FROM ork_approval_approvers WHERE approval_id IN (SELECT id FROM ork_approvals WHERE claim_id=$1::uuid)`,
        [claimId],
      );
      await pool.query(`DELETE FROM ork_approvals WHERE claim_id=$1::uuid`, [claimId]);
      await pool.query(`UPDATE ork_claims SET stage='P4' WHERE id=$1::uuid`, [claimId]);
      await pool.query(`UPDATE users SET status='active' WHERE role='director'`);
    }
    await cleanupApprovals();
    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "role", approver_role: "director" }),
    });

    let approvalId = "";
    try {
      let appr = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          claim_b24_task_id: taskId,
          stage: "P4",
          section: "ork",
          object_type: "claim",
          agent_code: "coordinator",
          question: "Ответил первый",
          options: ["ok"],
          due_at: new Date(Date.now() + 86400000).toISOString(),
          priority: "normal",
        }),
      });
      assert.equal(appr.status, 201);
      approvalId = String((await appr.json()).approval_id);
      let routePut = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/approval-route/P4`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: headCookie, Origin: fx.baseUrl },
        body: JSON.stringify({
          slot1: { approver_kind: "role", approver_role: "director" },
          slot2: { approver_kind: "user", approver_user_id: adminUserId },
        }),
      });
      assert.equal(routePut.status, 200);
      const dec = await fetch(`${fx.baseUrl}/api/ork/approvals/${approvalId}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: directorCookie, Origin: fx.baseUrl },
        body: JSON.stringify({ decision: "ok", comment: "вижу" }),
      });
      assert.equal(dec.status, 200);
      let page = await openClaimPath(headCookie, "light", 1280);
      await page.waitForSelector(".ork-route-slot-answered", { timeout: 15_000 });
      assert.equal(await page.locator('.ork-route-step[data-route-step="P4"] .ork-route-slot[data-route-slot="1"]').count(), 0);
      assert.match(await page.locator('.ork-route-step[data-route-step="P4"] .ork-route-slot-answered').innerText(), /да/i);
      await page.close();

      await pool.query(`DELETE FROM ork_approval_approvers WHERE approval_id = $1`, [approvalId]);
      await pool.query(`DELETE FROM ork_approvals WHERE id = $1`, [approvalId]);
      approvalId = "";

      await pool.query(`UPDATE users SET status='disabled' WHERE role='director'`);
      appr = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
        method: "POST",
        headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          claim_b24_task_id: taskId,
          stage: "P4",
          section: "ork",
          object_type: "claim",
          agent_code: "coordinator",
          question: "Без живого первого",
          options: ["ok"],
          due_at: new Date(Date.now() + 86400000).toISOString(),
          priority: "normal",
        }),
      });
      assert.equal(appr.status, 201);
      approvalId = String((await appr.json()).approval_id);
      routePut = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/approval-route/P4`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Cookie: headCookie, Origin: fx.baseUrl },
        body: JSON.stringify({
          slot1: { approver_kind: "role", approver_role: "director" },
          slot2: { approver_kind: "user", approver_user_id: adminUserId },
        }),
      });
      assert.equal(routePut.status, 200);
      await pool.query(
        `DELETE FROM ork_approval_approvers WHERE approval_id = $1 AND approver_slot = 1 AND decision IS NULL`,
        [approvalId],
      );
      page = await openClaimPath(headCookie, "light", 1280);
      await page.waitForSelector('.ork-route-step[data-route-step="P4"] .ork-route-slot[data-route-slot="1"]', { timeout: 15_000 });
      assert.ok((await page.locator('.ork-route-step[data-route-step="P4"] .ork-route-slot[data-route-slot="1"]').count()) >= 1);
      await page.close();
    } finally {
      if (approvalId) {
        await pool.query(`DELETE FROM ork_approval_approvers WHERE approval_id = $1`, [approvalId]);
        await pool.query(`DELETE FROM ork_approvals WHERE id = $1`, [approvalId]);
      }
      await cleanupApprovals();
    }
  });

  it("claim path: override chip with open pending request", async () => {
    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await pool.query(`UPDATE ork_claims SET stage='P4' WHERE id=$1::uuid`, [claimId]);
    await pool.query(
      `DELETE FROM ork_approval_approvers WHERE approval_id IN (SELECT id FROM ork_approvals WHERE claim_id=$1::uuid)`,
      [claimId],
    );
    await pool.query(`DELETE FROM ork_approvals WHERE claim_id=$1::uuid`, [claimId]);
    const appr = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
      method: "POST",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        claim_b24_task_id: taskId,
        stage: "P4",
        section: "ork",
        object_type: "claim",
        agent_code: "coordinator",
        question: "Открытый P4",
        options: ["ok"],
        due_at: new Date(Date.now() + 86400000).toISOString(),
        priority: "normal",
      }),
    });
    assert.equal(appr.status, 201);
    const routePut = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/approval-route/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: headCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ slot1: { approver_kind: "user", approver_user_id: adminUserId } }),
    });
    assert.equal(routePut.status, 200);

    const page = await openClaimPath(headCookie, "light", 1280);
    const p4 = page.locator('.ork-route-step[data-route-step="P4"]');
    assert.ok(await p4.locator(".ork-chip--only-here").count() >= 1);
    assert.ok(await p4.locator("[data-route-reset-step]").count() >= 1);
    await page.close();
  });

  it("picker prototype: first rows, hints, source labels, narrow layout", async () => {
    const headRow = await pool.query<{ id: string }>(
      "SELECT id::text FROM users WHERE email=$1",
      ["ork-route-head@test.local"],
    );
    const headUserId = headRow.rows[0]!.id;
    await pool.query(`DELETE FROM ork_approval_category_rules WHERE action_code='P4'`);
    await fetch(`${fx.baseUrl}/api/ork/settings/approvals/P4`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ approver_kind: "user", approver_user_id: headUserId }),
    });

    async function pickerOverflowOk(page: Awaited<ReturnType<typeof openSettings>>) {
      return page.evaluate(() => {
        const dlg = document.querySelector("#ork-settings-pick");
        const list = document.querySelector("#ork-settings-pick .ork-picker-list");
        const vw = document.documentElement.clientWidth;
        return {
          doc: document.documentElement.scrollWidth <= vw + 1,
          dlg: !dlg || (dlg as HTMLElement).scrollWidth <= (dlg as HTMLElement).clientWidth + 1,
          list: !list || (list as HTMLElement).scrollWidth <= (list as HTMLElement).clientWidth + 1,
        };
      });
    }

    let page = await openSettings(adminCookie, "light", 390);
    await page.locator('[data-toggle-categories="P4"]').click();
    await page.waitForSelector('[data-category-action="P4"][data-category="VH"]', { timeout: 10_000 });
    await page.locator('[data-category-action="P4"][data-category="VH"]').click();
    await page.waitForSelector("#ork-settings-pick[open]", { timeout: 5000 });
    const catItems = page.locator("#ork-settings-pick .ork-picker-item");
    assert.match(await catItems.nth(0).locator("strong").innerText(), /Как общий/);
    assert.match(await catItems.nth(0).locator(".ork-picker-item__hint").innerText(), /Облучкова/);
    assert.match(await catItems.nth(1).locator("strong").innerText(), /Без подтверждения/);
    assert.equal(await catItems.nth(1).locator(".ork-picker-item__hint").count(), 0);
    const ropCat = page.locator('#ork-settings-pick .ork-picker-item[data-kind="role"][data-role="rop"] .ork-picker-item__hint');
    assert.match(await ropCat.innerText(), /своя команда/);
    const specCat = page.locator('#ork-settings-pick .ork-picker-item[data-kind="role"][data-role="ork_specialist"] .ork-picker-item__hint');
    assert.match(await specCat.innerText(), /любой из \d+/);
    await page.locator("#ork-settings-pick [data-picker-search]").fill("обл");
    await page.waitForFunction(() => {
      const none = document.querySelector('#ork-settings-pick .ork-picker-item[data-kind="none"]');
      const inherit = document.querySelector('#ork-settings-pick .ork-picker-item[data-kind="inherit"]');
      return !none && !inherit;
    }, { timeout: 5000 });
    let fit = await pickerOverflowOk(page);
    assert.ok(fit.doc && fit.dlg && fit.list);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-picker-category-390-light.png", fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-picker-category-390-dark.png", fullPage: true });
    await page.keyboard.press("Escape");
    await page.close();

    page = await openSettings(adminCookie, "light", 1280);
    await page.locator('[data-action="P4"]').click();
    await page.waitForSelector("#ork-settings-pick[open]", { timeout: 5000 });
    const generalNone = page.locator('#ork-settings-pick .ork-picker-item[data-kind="none"]');
    assert.match(await generalNone.locator("strong").innerText(), /Без подтверждения/);
    assert.match(await generalNone.locator(".ork-picker-item__hint").innerText(), /Агент не спрашивает/);
    await page.close();

    await pool.query(`DELETE FROM ork_claim_approval_route WHERE claim_id=$1::uuid`, [claimId]);
    await pool.query(
      `DELETE FROM ork_approval_approvers WHERE approval_id IN (SELECT id FROM ork_approvals WHERE claim_id=$1::uuid)`,
      [claimId],
    );
    await pool.query(`DELETE FROM ork_approvals WHERE claim_id=$1::uuid`, [claimId]);
    await pool.query(`UPDATE ork_claims SET stage='P4' WHERE id=$1::uuid`, [claimId]);
    page = await openClaimPath(headCookie, "light", 390);
    await page.waitForSelector('.ork-route-step[data-route-step="P4"] .ork-route-slot-source', { timeout: 10_000 });
    assert.ok((await page.locator('.ork-route-step[data-route-step="P4"] .ork-route-slot-source').first().innerText()).length > 0);
    await page.locator('.ork-route-step[data-route-step="P4"] .ork-route-slot[data-route-slot="1"]').click();
    await page.waitForSelector('.ork-route-inline-picker[data-route-picker-for="P4"]', { timeout: 5000 });
    const routeNone = page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="none"]');
    assert.match(await routeNone.locator("strong").innerText(), /Без подтверждения/);
    assert.match(await routeNone.locator(".ork-picker-item__hint").innerText(), /Агент не спрашивает/);
    const routeRop = page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="role"][data-role="rop"] .ork-picker-item__hint');
    assert.match(await routeRop.innerText(), /своя команда/);
    const routeSearch = page.locator('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-route-picker-search');
    await routeSearch.fill("ди");
    await page.waitForFunction(() => !document.querySelector('.ork-route-inline-picker[data-route-picker-for="P4"] .ork-picker-item[data-route-pick="none"]'), {
      timeout: 5000,
    });
    const routeFit = await page.evaluate(() => {
      const host = document.querySelector('.ork-route-inline-picker[data-route-picker-for="P4"]');
      const vw = document.documentElement.clientWidth;
      return !host || ((host as HTMLElement).scrollWidth <= vw + 1 && document.documentElement.scrollWidth <= vw + 1);
    });
    assert.ok(routeFit);
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-picker-route-390-light.png", fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: "/opt/cursor/artifacts/ork-picker-route-390-dark.png", fullPage: true });
    await page.close();
  });
});