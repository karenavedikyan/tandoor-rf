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
    await page.locator('label:has([data-oc-pick-agent="coordinator"])').click();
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

    await page.locator("[data-oc-menu]").click();
    await page.locator("[data-oc-edit-group]").click();
    await page.waitForSelector('[data-testid="oc-group-modal"]');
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
    await adminPage.waitForSelector("text=Группа сотрудников", { timeout: 15_000 });
    await shot(adminPage, "ork-grp5v-admin-readonly-1366-light");
    await adminPage.close();

    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]');
    await page.locator('[data-testid="oc-common-members-btn"]').click();
    await page.waitForSelector('[data-testid="oc-common-members-modal"]');
    await shot(page, "ork-grp5v-members-1366-light");
    const addBtn = page.locator('[data-oc-add-common-agent="intake_bot"]');
    if (await addBtn.count()) {
      await addBtn.click();
      await page.waitForSelector('[data-oc-rm-common-agent="intake_bot"]', { timeout: 10_000 });
    }
    await page.locator('[data-oc-members-close][aria-label="Закрыть"]').click();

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

    const expertPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: expertCookie },
    });
    await expertPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await expertPage.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    assert.equal(await expertPage.locator('[data-testid="oc-create-group"]').count(), 0);

    await page.close();
    await otherPage.close();
    await expertPage.close();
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
    await page.close();
  });
});