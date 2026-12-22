import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const ARTIFACTS = "/opt/cursor/artifacts";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

async function seedClaim(pool: Pool, fixture: BrowserHttpFixture, taskId: number, extra: Record<string, unknown> = {}) {
  const put = await fetch(`${fixture.baseUrl}/api/ork/v1/claims/${taskId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
    body: JSON.stringify({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      client: { name: "Браузер клиент " + taskId, phone: "+79990001122" },
      manager: { name: "М", b24_id: 501 },
      category: "VH",
      type: "defect",
      stage: "P1",
      test_mode: true,
      current_agent_code: "coordinator",
      fields: { client_contact: "test@local" },
      ...extra,
    }),
  });
  assert.equal(put.status, 201);
  const claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
    .id;
  return claimId;
}

describe("ork chats screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let cookie = "";
  let expertCookie = "";

  before(async () => {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-chats",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
      },
    });
    pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-chats-browser@test.local",
      password: fx.password,
      fullName: "ОРК Чаты",
      role: "admin",
    });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-chats-expert@test.local",
      password: fx.password,
      fullName: "Эксперт ВХ",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, expert_categories, active)
       SELECT id, 'ork_executor', '{}'::text[], TRUE FROM users WHERE email = 'ork-chats-browser@test.local'
       ON CONFLICT (user_id) DO UPDATE SET active = TRUE, ork_role = 'ork_executor'`,
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, expert_categories, active)
       SELECT id, 'project_expert', ARRAY['VH']::text[], TRUE FROM users WHERE email = 'ork-chats-expert@test.local'
       ON CONFLICT (user_id) DO UPDATE SET ork_role = 'project_expert', expert_categories = ARRAY['VH']::text[], active = TRUE`,
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE)
       ON CONFLICT (code) DO UPDATE SET section = 'ork', title = 'Координатор', active = TRUE`,
    );
    for (const [email, out] of [
      ["ork-chats-browser@test.local", "cookie"],
      ["ork-chats-expert@test.local", "expertCookie"],
    ] as const) {
      const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(login.status, 200);
      const val = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      if (out === "cookie") cookie = val;
      else expertCookie = val;
    }
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  async function shot(page: import("playwright").Page, name: string) {
    await page.screenshot({ path: `${ARTIFACTS}/${name}.png`, fullPage: false });
  }

  it("menu, picker, send, persistence, poll, copy, readonly, layout", async () => {
    const claimA = await seedClaim(pool, fx, 8800101, {
      client: { name: "Клиент А", phone: "+79990001121" },
    });
    const claimB = await seedClaim(pool, fx, 8800102, {
      client: { name: "Второй клиент", phone: "+79990001123" },
    });
    const claimC = await seedClaim(pool, fx, 8800103, {
      client: { name: "Клиент C", phone: "+79990001124" },
    });
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/8800101/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: "Маркер рекламации A", agent_code: "coordinator" }),
    });
    await seedClaim(pool, fx, 8800199, { client: { name: "Закрытая", phone: "+79990001199" } });
    const closedId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = 8800199`)).rows[0]!.id;
    await pool.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [closedId]);

    const manualId = await seedClaim(pool, fx, 8800188);
    await pool.query(`UPDATE ork_claims SET manual_by = (SELECT id FROM users WHERE email = 'ork-chats-browser@test.local') WHERE id = $1::uuid`, [
      manualId,
    ]);

    const noRightId = await seedClaim(pool, fx, 8800177);
    await pool.query(
      `UPDATE ork_claims SET responsible_user_id = (SELECT id FROM users WHERE email = 'ork-chats-browser@test.local') WHERE id = $1::uuid`,
      [noRightId],
    );

    for (const [theme, w, tag] of [
      ["light", 1366, "1366-light"],
      ["dark", 1366, "1366-dark"],
      ["light", 375, "375-light"],
      ["dark", 375, "375-dark"],
    ] as const) {
      const page = await fx.browser.newPage({
        viewport: { width: w, height: w >= 1000 ? 800 : 812 },
        colorScheme: theme,
        extraHTTPHeaders: { Cookie: cookie },
      });
      await page.goto(`${fx.baseUrl}/ork/chats`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="oc-root"]:not(.clients-hidden)', { timeout: 25_000 });
      await page.waitForSelector("text=Чаты", { timeout: 10_000 });
      await page.waitForSelector("#workspace-sidebar .legacy-nav-link.is-active[href='/ork/chats']", {
        timeout: 15_000,
      });
      await page.waitForSelector("#workspace-topbar a[aria-label='Tandoor — личный кабинет']", { timeout: 10_000 });
      const iconBox = await page.locator("#workspace-sidebar .legacy-nav-link.is-active[href='/ork/chats'] svg").boundingBox();
      assert.ok(iconBox && iconBox.width > 0);
      if (w >= 1000) await shot(page, `ork-chats-${tag}-overview`);
      if (w < 1000) await shot(page, `ork-chats-${tag}-list`);
      await page.locator("[data-oc-open-picker]").click();
      await page.waitForSelector("#oc-picker-q", { timeout: 10_000 });
      if (w >= 1000) await shot(page, `ork-chats-${tag}-picker`);
      await page.locator("#oc-picker-q").fill("Второй");
      await page.waitForFunction(() => document.querySelectorAll("[data-oc-pick]").length === 1, undefined, { timeout: 10_000 });
      await page.locator("[data-oc-pick]").click();
      await page.waitForSelector("[data-oc-picker-shade]", { state: "detached", timeout: 10_000 });
      if (w < 1000) {
        await page.waitForSelector(".oc-shell.is-chat", { timeout: 10_000 });
        await shot(page, `ork-chats-${tag}-chat`);
      }
      await page.close();
    }

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    let delayClaimAGet = true;
    await page.route(`**/api/ork/claims/${claimA}/chat**`, async (route) => {
      if (route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      if (delayClaimAGet) {
        delayClaimAGet = false;
        await new Promise((r) => setTimeout(r, 4000));
      }
      await route.continue();
    });

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimB)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#oc-in:not([disabled])", { timeout: 20_000 });

    await page.locator("#oc-in").click();
    await page.locator("#oc-in").pressSequentially("abc", { delay: 5 });
    assert.equal(await page.locator("#oc-in").inputValue(), "abc");
    await page.waitForTimeout(13_000);
    await page.locator("#oc-in").click();
    await page.locator("#oc-in").pressSequentially("def", { delay: 5 });
    assert.equal(await page.locator("#oc-in").inputValue(), "abcdef");

    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimA}"]`).click();
    await page.waitForSelector("[data-oc-picker-shade]", { state: "detached", timeout: 10_000 });
    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimB}"]`).click();
    await page.waitForTimeout(4500);
    assert.match(await page.locator(".oc-sub").innerText(), /Второй клиент/);
    assert.ok(!(await page.locator("#oc-log").innerText()).includes("Маркер рекламации A"));

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimA)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".oc-sub", { timeout: 15_000 });
    const draftA = "текст только для клиента А";
    await page.locator("#oc-in").fill(draftA);
    assert.equal(await page.locator("#oc-in").inputValue(), draftA);
    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimB}"]`).click();
    await page.waitForSelector("[data-oc-picker-shade]", { state: "detached", timeout: 10_000 });
    await page.waitForSelector(".oc-sub", { timeout: 15_000 });
    assert.match(await page.locator(".oc-sub").innerText(), /Второй клиент/);
    assert.equal(await page.locator("#oc-in").inputValue(), "");
    assert.ok(await page.locator(".oc-send").isDisabled());
    const wrongToB = await pool.query<{ text: string }>(
      `SELECT text FROM ork_claim_chat_messages WHERE claim_id = $1::uuid AND text LIKE $2`,
      [claimB, `%${draftA}%`],
    );
    assert.equal(wrongToB.rowCount, 0);

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimA)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#oc-in:not([disabled])", { timeout: 15_000 });
    await page.locator("#oc-in").fill("отправка в A");
    await page.waitForFunction(() => {
      const btn = document.querySelector(".oc-send");
      return btn && !btn.disabled;
    });
    const sendInA = page.waitForResponse(
      (r) => r.request().method() === "POST" && r.url().includes("/chat") && r.url().includes(claimA),
      { timeout: 20_000 },
    );
    await page.locator("[data-oc-do-send]").click();
    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimB}"]`).click();
    await page.waitForSelector("[data-oc-picker-shade]", { state: "detached", timeout: 10_000 });
    assert.equal(await page.locator("#oc-in").getAttribute("disabled"), null);
    await sendInA;
    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimC}"]`).click();
    await page.waitForSelector("[data-oc-picker-shade]", { state: "detached", timeout: 10_000 });
    assert.equal(new URL(page.url()).searchParams.get("claim"), claimC);
    await page.goBack({ waitUntil: "domcontentloaded" });
    assert.equal(new URL(page.url()).searchParams.get("claim"), claimB);
    assert.match(await page.locator(".oc-sub").innerText(), /Второй клиент/);
    await page.goBack({ waitUntil: "domcontentloaded" });
    assert.equal(new URL(page.url()).searchParams.get("claim"), claimA);
    assert.match(await page.locator(".oc-sub").innerText(), /Клиент А/);

    let chatGetFailOnce = 1;
    await page.unroute(`**/api/ork/claims/${claimA}/chat**`);
    await page.route(`**/api/ork/claims/${claimB}/chat**`, async (route) => {
      if (route.request().method() === "GET" && chatGetFailOnce > 0) {
        chatGetFailOnce -= 1;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ message: "Временная ошибка" }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimB)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("text=Временная ошибка", { timeout: 20_000 });
    await page.waitForSelector(".oc-err", { state: "detached", timeout: 30_000 });

    await page.unroute(`**/api/ork/claims/${claimB}/chat**`);
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimB)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#oc-in:not([disabled])", { timeout: 20_000 });
    const msg = "Сообщение из браузерного теста чатов";
    const postWait = page.waitForResponse(
      (r) => r.url().includes("/chat") && r.request().method() === "POST",
      { timeout: 20_000 },
    );
    await page.evaluate((body) => {
      const ta = document.querySelector("#oc-in");
      if (!ta) throw new Error("input missing");
      ta.value = body;
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, msg);
    await page.waitForFunction(() => {
      const btn = document.querySelector(".oc-send");
      return btn && !btn.disabled;
    });
    await page.locator("[data-oc-do-send]").click();
    const postRes = await postWait;
    assert.equal(postRes.status(), 200, await postRes.text().catch(() => ""));
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === "oc-in", undefined, {
      timeout: 5000,
    });
    await page.waitForSelector(`text=${msg}`, { timeout: 15_000 });
    const bubble = page.locator('[data-testid="oc-msg"]').last();
    assert.ok(await bubble.evaluate((el) => el.classList.contains("is-me")));

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(`text=${msg}`, { timeout: 15_000 });
    const url = new URL(page.url());
    assert.equal(url.searchParams.get("claim"), claimB);

    await page.locator("#oc-in").fill("черновик для поллинга");
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/8800102/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: "Ответ агента без перезагрузки", agent_code: "coordinator" }),
    });
    await page.waitForTimeout(13_000);
    await page.waitForSelector("text=Ответ агента без перезагрузки", { timeout: 20_000 });
    assert.equal(await page.locator("#oc-in").inputValue(), "черновик для поллинга");

    const agentMsg = page.locator('[data-testid="oc-msg"]', { hasText: "Ответ агента без перезагрузки" }).first();
    await agentMsg.locator("[data-oc-msgcopy]").click();
    await page.waitForSelector("text=Скопировано", { timeout: 5000 });

    const overflow = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    assert.ok(overflow.sw <= overflow.cw + 2);
    const inputBox = await page.locator("#oc-in").boundingBox();
    assert.ok(inputBox && inputBox.y >= 0 && inputBox.y + inputBox.height <= 800);

    const pollCloseId = await seedClaim(pool, fx, 8800201, {
      client: { name: "Для опроса закрытия", phone: "+79990001201" },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(pollCloseId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#oc-in", { timeout: 15_000 });
    await pool.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [pollCloseId]);
    await page.waitForSelector('[data-testid="oc-readonly"]', { timeout: 25_000 });
    assert.match(await page.locator('[data-testid="oc-readonly"]').innerText(), /закрыта/i);
    await page.waitForSelector("#oc-in", { state: "detached", timeout: 5000 });

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(closedId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-readonly"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="oc-readonly"]').innerText(), /закрыта/i);

    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(manualId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-readonly"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="oc-readonly"]').innerText(), /вручную/i);

    const noRightPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: expertCookie },
    });
    await noRightPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(noRightId)}`, { waitUntil: "domcontentloaded" });
    await noRightPage.waitForSelector('[data-testid="oc-readonly"]', { timeout: 15_000 });
    assert.match(await noRightPage.locator('[data-testid="oc-readonly"]').innerText(), /Писать могут/i);
    await noRightPage.close();
    await page.close();
  });
});