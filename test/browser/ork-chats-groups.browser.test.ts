import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const ARTIFACTS = "/opt/cursor/artifacts";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

async function seedClaim(pool: Pool, fx: BrowserHttpFixture, taskId: number, extra: Record<string, unknown> = {}) {
  const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
    body: JSON.stringify({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      client: { name: "Группы клиент " + taskId, phone: "+79990001122" },
      manager: { name: "М", b24_id: 501 },
      category: "VH",
      type: "defect",
      stage: "P1",
      test_mode: true,
      current_agent_code: "coordinator",
      fields: {},
      ...extra,
    }),
  });
  assert.ok([200, 201].includes(put.status));
  return (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
}

describe("ork chats groups ui (5v)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let ownerCookie = "";
  let otherCookie = "";
  let adminCookie = "";
  let expertCookie = "";
  let ownerId = "";
  let otherId = "";

  before(async () => {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-chats-groups",
      extraEnv: { ORK_ENABLED: "true", ORK_AGENT_API_KEY: AGENT_KEY, ORK_MESSENGER_DELIVERY_ENABLED: "false" },
    });
    pool = new Pool({ connectionString: fx.databaseUrl, max: 4 });
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', '', 1, TRUE),
              ('intake_bot', 'ork', 'Приёмщик', '', 2, TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE, section = 'ork'`,
    );
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  before(async () => {
    ownerId = (
      await createTestUser({
        databaseUrl: fx.databaseUrl,
        email: "ork-grp5v-owner@test.local",
        password: fx.password,
        fullName: "Владелец 5v",
        role: "manager",
      })
    ).id;
    otherId = (
      await createTestUser({
        databaseUrl: fx.databaseUrl,
        email: "ork-grp5v-other@test.local",
        password: fx.password,
        fullName: "Другой 5v",
        role: "manager",
      })
    ).id;
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-grp5v-admin@test.local",
      password: fx.password,
      fullName: "Админ 5v",
      role: "admin",
    });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-grp5v-expert@test.local",
      password: fx.password,
      fullName: "Эксперт 5v",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active)
       VALUES ($1::uuid, 'ork_head', TRUE), ($2::uuid, 'ork_head', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [ownerId, otherId],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, expert_categories, active)
       SELECT id, 'project_expert', ARRAY['VH']::text[], TRUE FROM users WHERE email = 'ork-grp5v-expert@test.local'
       ON CONFLICT (user_id) DO UPDATE SET ork_role = 'project_expert', expert_categories = ARRAY['VH']::text[], active = TRUE`,
    );
    ownerCookie = await login("ork-grp5v-owner@test.local");
    otherCookie = await login("ork-grp5v-other@test.local");
    adminCookie = await login("ork-grp5v-admin@test.local");
    expertCookie = await login("ork-grp5v-expert@test.local");
  });

  async function login(email: string) {
    const res = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email, password: fx.password }),
    });
    assert.equal(res.status, 200);
    return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  }

  async function shot(page: import("playwright").Page, name: string) {
    await page.screenshot({ path: `${ARTIFACTS}/${name}.png`, fullPage: false });
  }

  async function assertChatNoHScroll(page: import("playwright").Page) {
    const log = page.locator("#oc-log, .oc-scroll").first();
    if ((await log.count()) === 0) return;
    const metrics = await log.evaluate((el) => ({ sl: el.scrollLeft, sw: el.scrollWidth, cw: el.clientWidth }));
    assert.ok(metrics.sl === 0, "scrollLeft=" + metrics.sl);
    assert.ok(metrics.sw <= metrics.cw + 2, "scrollWidth " + metrics.sw + " > " + metrics.cw);
  }

  async function assertMenuItemsElementFromPoint(page: import("playwright").Page) {
    await page.waitForSelector(".oc-shell.is-chat", { timeout: 15_000 });
    const menuBtn = page.locator("header.oc-top [data-oc-menu]");
    await menuBtn.evaluate((el) => {
      if (el instanceof HTMLElement) el.click();
    });
    await page.waitForFunction(() => document.querySelector("[data-oc-menu]")?.getAttribute("aria-expanded") === "true");
    await page.waitForFunction(() => {
      const m = document.querySelector(".oc-menu");
      return Boolean(m && m.querySelector("[role='menuitem']"));
    });
    const items = page.locator(".oc-menu [role='menuitem']");
    const n = await items.count();
    assert.ok(n >= 1);
    for (let i = 0; i < n; i += 1) {
      const ok = await items.nth(i).evaluate((el) => {
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        return hit === el || (hit instanceof Node && el.contains(hit));
      });
      assert.ok(ok, "menuitem " + i);
    }
  }

  async function closePage(page: import("playwright").Page) {
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
  }

  async function assertOverlayFocusTrapAfterList(page: import("playwright").Page, listSelector: string) {
    const win = page.locator("[data-oc-modal-win]").first();
    await page.waitForSelector(listSelector, { timeout: 20_000 });
    await page.waitForFunction(() => {
      const w = document.querySelector("[data-oc-modal-win]");
      return w instanceof HTMLElement && w.contains(document.activeElement);
    });
    for (let i = 0; i < 16; i += 1) await page.keyboard.press("Shift+Tab");
    assert.ok(await win.evaluate((el) => el.contains(document.activeElement)), "Shift+Tab вышел из окна");
    for (let i = 0; i < 16; i += 1) await page.keyboard.press("Tab");
    assert.ok(await win.evaluate((el) => el.contains(document.activeElement)), "Tab вышел из окна");
  }

  async function withDelayedCandidates(page: import("playwright").Page, claimId: string) {
    await page.unrouteAll({ behavior: "wait" });
    await page.route(`**/api/ork/claims/${claimId}/chat/candidates`, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
  }

  it("lifecycle: create, chat, edit, delete, dm convert, members, rights, drafts", async () => {
    const taskId = 8805101;
    const claimId = await seedClaim(pool, fx, taskId);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: ownerCookie },
    });

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-groups-section"]', { timeout: 20_000 });
    await shot(page, "ork-grp5v-list-1366-light");

    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]', { timeout: 10_000 });
    await page.locator('[data-oc-modal-save]').click();
    await page.waitForSelector("text=Отметьте хотя бы одного", { timeout: 5000 });
    await page.locator('[data-oc-modal-close][aria-label="Закрыть"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]', { state: "detached", timeout: 5000 });

    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await shot(page, "ork-grp5v-modal-create-1366-light");
    const coordLabel = page.locator('label:has([data-oc-pick-agent="coordinator"])');
    await coordLabel.click();
    await page.waitForFunction(() => {
      const inp = document.querySelector('[data-oc-pick-agent="coordinator"]');
      const lab = inp && inp.closest(".oc-ck");
      return Boolean(lab && lab.classList.contains("on"));
    });
    await coordLabel.click();
    await page.waitForFunction(() => {
      const inp = document.querySelector('[data-oc-pick-agent="coordinator"]');
      const lab = inp && inp.closest(".oc-ck");
      return Boolean(lab && !lab.classList.contains("on"));
    });
    await coordLabel.click();
    await page.locator(`label:has([data-oc-pick-user="${otherId}"])`).click();
    await page.fill("#oc-g-title", "Склад и координатор");
    const createResp = page.waitForResponse((r) => r.url().includes("/chat/groups") && r.request().method() === "POST");
    await page.locator('[data-oc-modal-save]').click();
    assert.equal((await createResp).status(), 201);
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 15_000 });

    await page.fill("#oc-in", "Привет группе");
    const send1 = page.waitForResponse((r) => r.url().includes("/chat?thread_id=") && r.request().method() === "POST");
    await page.locator("[data-oc-do-send]").click();
    assert.ok([200, 201].includes((await send1).status()));

    const otherPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: otherCookie },
    });
    const threadId = new URL(page.url()).searchParams.get("thread");
    assert.ok(threadId);
    await otherPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await otherPage.waitForSelector("text=Привет группе", { timeout: 20_000 });
    await otherPage.fill("#oc-in", "Ответ другого");
    await otherPage.locator("[data-oc-do-send]").click();
    await page.waitForSelector("text=Ответ другого", { timeout: 20_000 });
    await shot(page, "ork-grp5v-group-chat-1366-light");

    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]');
    await page.fill("#oc-in", "в общую");
    await page.locator("[data-oc-do-send]").click();
    await page.waitForSelector("text=в общую");
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="oc-common-row"] .oc-prev');
      return Boolean(el && el.textContent && el.textContent.startsWith("Вы:"));
    });

    await page.locator(`[data-oc-group-thread="${threadId}"]`).click();
    await page.waitForSelector('[data-testid="oc-group-chat"]');
    await page.fill("#oc-in", "ещё в группу");
    await page.locator("[data-oc-do-send]").click();
    await page.waitForSelector("text=ещё в группу");
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="oc-common-row"] .oc-prev');
      return Boolean(el && el.textContent && el.textContent.startsWith("Вы:"));
    });

    await page.locator("[data-oc-menu]").click();
    await page.locator("[data-oc-edit-group]").click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    assert.equal(await page.locator('[data-oc-modal-shade="1"]').count(), 1);
    assert.equal(await page.locator(".oc-menu").count(), 0);
    await shot(page, "ork-grp5v-modal-edit-1366-light");
    await page.locator('label:has([data-oc-pick-agent="intake_bot"])').click();
    await page.locator('[data-oc-modal-save]').click();
    await page.waitForSelector('[data-testid="oc-group-system"]', { timeout: 15_000 });

    const adminPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await adminPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await adminPage.waitForSelector("text=Группы сотрудников", { timeout: 15_000 });
    assert.equal(await adminPage.locator('[data-testid="oc-create-group"]').count(), 1);
    await shot(adminPage, "ork-grp5v-admin-readonly-1366-light");
    await adminPage.close();

    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]');
    const membersBtn = page.locator('[data-testid="oc-common-members-btn"]');
    await membersBtn.waitFor();
    await membersBtn.click();
    await page.waitForSelector('[data-testid="oc-common-members-modal"]');
    await page.waitForSelector("text=Добавить сотрудника", { timeout: 10_000 });
    await shot(page, "ork-grp5v-members-1366-light");
    await page.locator('[data-oc-add-common-agent="intake_bot"]').click();
    await page.waitForSelector('[data-oc-rm-common-agent="intake_bot"]', { timeout: 10_000 });
    await page.locator(`[data-oc-add-common-user]`).first().click();
    await page.waitForSelector(`[data-oc-rm-common-user]`, { timeout: 10_000 });
    const rmUser = page.locator("[data-oc-rm-common-user]").first();
    const rmId = await rmUser.getAttribute("data-oc-rm-common-user");
    assert.ok(rmId);
    await rmUser.click();
    await page.waitForFunction(
      (id) => !document.querySelector(`[data-oc-rm-common-user="${id}"]`),
      rmId,
      { timeout: 10_000 },
    );
    await page.locator('[data-oc-rm-common-agent="intake_bot"]').click();
    await page.waitForSelector('[data-oc-add-common-agent="intake_bot"]', { timeout: 10_000 });

    await page.locator('[data-oc-members-close][aria-label="Закрыть"]').click();
    await page.waitForSelector('[data-testid="oc-common-members-modal"]', { state: "detached" });

    await page.setViewportSize({ width: 375, height: 812 });
    if (await page.locator(".oc-shell.is-chat").count()) await page.locator("[data-oc-back]").click();
    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 10_000 });
    await page.waitForSelector("header.oc-top [data-oc-menu]", { state: "visible", timeout: 15_000 });
    await page.waitForFunction(() => {
      const btn = document.querySelector("header.oc-top [data-oc-menu]");
      if (!btn) return false;
      const r = btn.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && r.x >= 0 && r.right <= 375;
    });
    await assertChatNoHScroll(page);
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 15_000 });
    for (const w of [375, 320] as const) {
      await page.setViewportSize({ width: w, height: 812 });
      await assertMenuItemsElementFromPoint(page);
      await page.keyboard.press("Escape");
      await assertChatNoHScroll(page);
    }
    await page.setViewportSize({ width: 375, height: 812 });
    await assertMenuItemsElementFromPoint(page);
    await shot(page, "ork-grp5v-menu-375-light");
    await page.keyboard.press("Escape");

    for (const [theme, vp, tag] of [
      ["light", { width: 375, height: 812 }, "375-light"],
      ["dark", { width: 375, height: 812 }, "375-dark"],
      ["light", { width: 1366, height: 800 }, "1366-light"],
      ["dark", { width: 1366, height: 800 }, "1366-dark"],
    ] as const) {
      await page.setViewportSize(vp);
      await page.emulateMedia({ colorScheme: theme });
      await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="oc-groups-section"]');
      await shot(page, `ork-grp5v-list-${tag}`);
    }

    await page.setViewportSize({ width: 375, height: 812 });
    if (await page.locator(".oc-shell.is-list").count()) {
      await page.locator('[data-oc-thread="common"]').click();
      await page.waitForSelector('[data-testid="oc-common-chat"]');
    }
    const hbtn = page.locator('[data-testid="oc-common-members-btn"]');
    await hbtn.waitFor();
    const box = await hbtn.boundingBox();
    assert.ok(box && box.height >= 44);
    await hbtn.click();
    await page.waitForSelector("text=Добавить сотрудника");
    const memRows = page.locator("[data-testid='oc-common-members-modal'] .oc-mem");
    assert.ok((await memRows.count()) >= 1);

    const expertPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: expertCookie },
    });
    await expertPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await expertPage.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    assert.equal(await expertPage.locator('[data-testid="oc-create-group"]').count(), 0);

    await closePage(page);
    await closePage(otherPage);
    await closePage(expertPage);
  });

  it("dm converts to group keeping history", async () => {
    const taskId = 8805102;
    const claimId = await seedClaim(pool, fx, taskId);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: ownerCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&agent=coordinator`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 20_000 });
    await page.fill("#oc-in", "история лс");
    await page.locator("[data-oc-do-send]").click();
    await page.waitForSelector('[data-testid="oc-msg"]');
    await page.locator('[data-testid="oc-dm-add-btn"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await page.waitForSelector("#oc-g-title", { timeout: 5000 });
    await shot(page, "ork-grp5v-modal-convert-1366-light");
    await page.locator(`label:has([data-oc-pick-user="${otherId}"])`).click();
    await page.locator('[data-oc-modal-save]').click();
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 20_000 });
    await page.waitForSelector("text=история лс");
    await page.waitForSelector('[data-testid="oc-group-system"]');
    await page.locator("[data-oc-menu]").click();
    await page.locator("[data-oc-delete-group]").click();
    await shot(page, "ork-grp5v-delete-1366-light");
    await page.locator("[data-oc-delete-yes]").click();
    await page.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 15_000 });

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".oc-shell.is-list", { timeout: 15_000 });
    await page.waitForSelector('[data-testid="oc-groups-section"]', { timeout: 15_000 });
    await closePage(page);
  });

  it("modal errors, double submit, tab trap, orphan draft, closed claim members, groups count", async () => {
    const taskId = 8805103;
    const claimId = await seedClaim(pool, fx, taskId);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);

    const created = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/chat/groups`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: ownerCookie },
      body: JSON.stringify({ title: "Удалим", agent_codes: ["coordinator"], user_ids: [] }),
    });
    assert.equal(created.status, 201);
    const threadId = Number((await created.json()).thread_id);
    assert.ok(threadId > 0);

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: ownerCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 15_000 });

    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await page.locator('label:has([data-oc-pick-agent="intake_bot"])').click();
    await page.route(`**/api/ork/claims/${claimId}/chat/groups`, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "сервер упал" }) }),
    );
    await page.locator('[data-oc-modal-save]').click();
    await page.waitForSelector("text=сервер упал", { timeout: 8000 });
    assert.equal(await page.locator('[data-testid="oc-group-modal"]').count(), 1);
    await page.waitForFunction(() => {
      const b = document.querySelector("[data-oc-modal-save]");
      return b === document.activeElement;
    });
    await page.unrouteAll({ behavior: "wait" });

    await page.locator('[data-oc-modal-close]').first().click();

    const groupsHead = page.locator('[data-testid="oc-groups-section"] h3 span');
    const countText = await groupsHead.innerText();
    assert.equal(countText.trim(), "2");

    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector("#oc-in");
    await page.fill("#oc-in", "черновик общий");
    await page.locator(`[data-oc-group-thread="${threadId}"]`).click();
    await page.waitForSelector("#oc-in");
    await page.fill("#oc-in", "черновик группы");
    await page.locator('[data-oc-thread="common"]').click();
    assert.equal(await page.locator("#oc-in").inputValue(), "черновик общий");
    await page.locator(`[data-oc-group-thread="${threadId}"]`).click();
    assert.equal(await page.locator("#oc-in").inputValue(), "черновик группы");
    await page.route(`**/api/ork/claims/${claimId}/chat?*thread_id=${threadId}*`, (route) => {
      if (route.request().method() !== "GET") return route.continue();
      return route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ message: "Переписка не найдена" }),
      });
    });
    await page.locator('[data-oc-thread="common"]').click();
    await page.locator(`[data-oc-group-thread="${threadId}"]`).click();
    await page.waitForSelector('[data-testid="oc-orphan-draft"]', { timeout: 15_000 });
    await page.unrouteAll({ behavior: "wait" });
    assert.equal(await page.locator("text=Группа недоступна").count(), 1);
    await page.locator("[data-oc-dismiss-orphan]").click();
    await page.waitForSelector('[data-testid="oc-orphan-draft"]', { state: "detached" });

    await withDelayedCandidates(page, claimId);
    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await assertOverlayFocusTrapAfterList(page, '[data-testid="oc-modal-agents"]');
    await page.unrouteAll({ behavior: "wait" });
    await page.locator('[data-oc-modal-close]').first().click();

    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await page.locator('label:has([data-oc-pick-agent="intake_bot"])').click();
    let posts = 0;
    await page.route(`**/api/ork/claims/${claimId}/chat/groups`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts += 1;
      await new Promise((r) => setTimeout(r, 1200));
      return route.continue();
    });
    const saveBtn = page.locator("[data-oc-modal-save]");
    await saveBtn.click();
    await page.waitForFunction(() => {
      const b = document.querySelector("[data-oc-modal-save]");
      return b instanceof HTMLButtonElement && b.disabled;
    });
    await saveBtn.click({ force: true });
    await page.waitForTimeout(200);
    assert.equal(posts, 1);
    await page.unrouteAll({ behavior: "wait" });
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 20_000 });
    const extraGroups = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'group' AND deleted_at IS NULL`,
      [claimId],
    );
    assert.equal(extraGroups.rows[0]!.n, "2");

    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await page.locator('[data-oc-modal-close]').first().click();
    await page.route(`**/api/ork/claims/${claimId}/chat/candidates`, (route) => route.abort());
    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await page.waitForSelector("text=Не удалось загрузить список", { timeout: 10_000 });
    await page.locator('[data-oc-retry-candidates]').click();
    await page.unrouteAll({ behavior: "wait" });
    await page.locator('[data-oc-modal-close]').first().click();

    await page.route(`**/api/ork/claims/${claimId}/chat/candidates`, async (route) => {
      await new Promise((r) => setTimeout(r, 2000));
      await route.continue();
    });
    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await page.waitForFunction(() => {
      const btn = document.querySelector("[data-oc-modal-save]");
      return btn instanceof HTMLButtonElement && btn.disabled;
    });
    await page.waitForSelector('[data-testid="oc-modal-agents"]', { timeout: 15_000 });
    await page.unrouteAll({ behavior: "wait" });
    await page.locator('[data-oc-modal-close]').first().click();

    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]');
    await page.locator('[data-testid="oc-common-members-btn"]').click();
    await page.waitForSelector('[data-testid="oc-common-members-modal"]');
    await page.locator('[data-oc-add-common-agent="intake_bot"]').click();
    await page.waitForSelector('[data-oc-rm-common-agent="intake_bot"]', { timeout: 10_000 });
    await page.waitForFunction(() => {
      const b = document.querySelector('[data-oc-rm-common-agent="intake_bot"]');
      return b === document.activeElement;
    });
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector('[data-testid="oc-common-members-btn"]') === document.activeElement);

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 15_000 });
    await page.locator("[data-oc-menu]").click();
    await page.locator("[data-oc-delete-group]").click();
    await page.waitForSelector('[data-testid="oc-delete-group-modal"]');
    assert.equal(await page.locator(".oc-menu").count(), 0);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.matches("[data-oc-menu]"));

    await pool.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-readonly"]', { timeout: 15_000 });
    assert.equal(await page.locator('[data-testid="oc-create-group"]').count(), 0);
    const closedMembers = page.locator('[data-testid="oc-common-members-btn"]');
    assert.equal(await closedMembers.count(), 1);
    await closedMembers.click();
    await page.waitForSelector('[data-testid="oc-common-members-modal"]');
    assert.equal(await page.locator("[data-oc-rm-common-agent]").count(), 0);

    await closePage(page);
  });

  it("5v4: self hidden in edit, slow candidates title, members errors and dedupe, members focus", async () => {
    const taskId = 8805104;
    const claimId = await seedClaim(pool, fx, taskId);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);

    const created = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/chat/groups`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: ownerCookie },
      body: JSON.stringify({ title: "Старое", agent_codes: ["coordinator"], user_ids: [otherId] }),
    });
    assert.equal(created.status, 201);
    const threadId = Number((await created.json()).thread_id);

    const otherPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: otherCookie },
    });
    await otherPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await otherPage.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 20_000 });
    await otherPage.locator("[data-oc-menu]").click();
    await otherPage.locator("[data-oc-edit-group]").click();
    await otherPage.waitForSelector('[data-testid="oc-group-modal"]');
    await otherPage.waitForSelector('[data-testid="oc-modal-agents"]', { timeout: 15_000 });
    assert.equal(await otherPage.locator(`[data-oc-pick-user="${otherId}"]`).count(), 0);

    await otherPage.route(`**/api/ork/claims/${claimId}/chat/candidates`, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await otherPage.locator('[data-oc-modal-close]').first().click();
    await otherPage.locator("[data-oc-menu]").click();
    await otherPage.locator("[data-oc-edit-group]").click();
    await otherPage.waitForSelector('[data-testid="oc-group-modal"]');
    await otherPage.fill("#oc-g-title", "Новое");
    await otherPage.waitForSelector('[data-testid="oc-modal-agents"]', { timeout: 10_000 });
    assert.equal(await otherPage.locator("#oc-g-title").inputValue(), "Новое");
    await otherPage.unrouteAll({ behavior: "wait" });
    await closePage(otherPage);

    const ownerPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: ownerCookie },
    });
    let membersGets = 0;
    ownerPage.on("request", (req) => {
      if (req.method() === "GET" && req.url().includes("/chat/members")) membersGets += 1;
    });
    await ownerPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, {
      waitUntil: "domcontentloaded",
    });
    await ownerPage.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    await ownerPage.waitForTimeout(600);
    assert.equal(membersGets, 1, "members GET count on open common");
    await ownerPage.fill("#oc-in", "тест участников");
    await ownerPage.locator("[data-oc-do-send]").click();
    await ownerPage.waitForSelector("text=тест участников");

    await ownerPage.route(`**/api/ork/claims/${claimId}/chat/members`, (route) => {
      if (route.request().method() === "GET") return route.abort();
      return route.continue();
    });
    await ownerPage.reload({ waitUntil: "domcontentloaded" });
    await ownerPage.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    await ownerPage.waitForSelector("text=тест участников", { timeout: 15_000 });
    await ownerPage.waitForSelector('[data-testid="oc-create-group"]', { timeout: 10_000 });
    await ownerPage.waitForSelector('[data-testid="oc-groups-section"]', { timeout: 10_000 });
    await ownerPage.unrouteAll({ behavior: "wait" });

    await ownerPage.route(`**/api/ork/claims/${claimId}/chat/members`, (route) => {
      if (route.request().method() === "GET") {
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "members 500" }) });
      }
      return route.continue();
    });
    const membersOpen = ownerPage.locator('[data-testid="oc-common-members-btn"]');
    await membersOpen.click();
    await ownerPage.waitForSelector("text=members 500", { timeout: 10_000 });
    await ownerPage.waitForSelector('[data-oc-retry-members-load]', { timeout: 5000 });
    await ownerPage.unrouteAll({ behavior: "wait" });

    await ownerPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await ownerPage.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    await membersOpen.click();
    await ownerPage.waitForSelector('[data-testid="oc-common-members-modal"]');
    await ownerPage.waitForSelector('[data-oc-add-common-agent="intake_bot"]', { timeout: 15_000 });
    await ownerPage.locator('[data-oc-add-common-agent="intake_bot"]').click();
    await ownerPage.waitForSelector('[data-oc-rm-common-agent="intake_bot"]', { timeout: 10_000 });

    await closePage(ownerPage);
  });

  it("5v05: focus stays inside all five overlays after list load", async () => {
    const taskId = 8805105;
    const claimId = await seedClaim(pool, fx, taskId);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);

    const created = await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/chat/groups`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: ownerCookie },
      body: JSON.stringify({ title: "Фокус", agent_codes: ["coordinator"], user_ids: [otherId] }),
    });
    assert.equal(created.status, 201);
    const threadId = Number((await created.json()).thread_id);

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: ownerCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-groups-section"]', { timeout: 20_000 });

    await withDelayedCandidates(page, claimId);
    await page.locator('[data-testid="oc-create-group"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await assertOverlayFocusTrapAfterList(page, '[data-testid="oc-modal-agents"]');
    await page.locator('[data-oc-modal-close]').first().click();
    await page.unrouteAll({ behavior: "wait" });

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=${threadId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-group-chat"]', { timeout: 15_000 });

    await withDelayedCandidates(page, claimId);
    await page.locator("[data-oc-menu]").click();
    await page.locator("[data-oc-edit-group]").click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await assertOverlayFocusTrapAfterList(page, '[data-testid="oc-modal-agents"]');
    await page.locator('[data-oc-modal-close]').first().click();
    await page.unrouteAll({ behavior: "wait" });

    await withDelayedCandidates(page, claimId);
    await page.locator('[data-testid="oc-group-members-btn"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await assertOverlayFocusTrapAfterList(page, '[data-testid="oc-modal-agents"]');
    await page.locator('[data-oc-modal-close]').first().click();
    await page.unrouteAll({ behavior: "wait" });

    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]');
    await withDelayedCandidates(page, claimId);
    await page.locator('[data-testid="oc-common-members-btn"]').click();
    await page.waitForSelector('[data-testid="oc-common-members-modal"]');
    await assertOverlayFocusTrapAfterList(page, '[data-oc-add-common-agent="intake_bot"]');
    await page.keyboard.press("Escape");
    await page.unrouteAll({ behavior: "wait" });

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&agent=coordinator`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 15_000 });
    await withDelayedCandidates(page, claimId);
    await page.locator('[data-testid="oc-dm-add-btn"]').click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
    await assertOverlayFocusTrapAfterList(page, '[data-testid="oc-modal-agents"]');
    await page.locator('[data-oc-modal-close]').first().click();
    await page.unrouteAll({ behavior: "wait" });

    await closePage(page);
  });
});