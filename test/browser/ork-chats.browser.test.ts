import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const ARTIFACTS = "/opt/cursor/artifacts";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

async function assertLogTopBelowFeedBar(page: import("@playwright/test").Page) {
  const ok = await page.evaluate(() => {
    const bar = document.querySelector(".oc-feed-bar");
    const log = document.getElementById("oc-log");
    if (!bar || !log) return true;
    const br = bar.getBoundingClientRect();
    const lr = log.getBoundingClientRect();
    return lr.top >= br.bottom - 1;
  });
  assert.ok(ok, "oc-log must not overlap oc-feed-bar");
}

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
  assert.ok([200, 201].includes(put.status));
  const claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
    .id;
  return claimId;
}

describe("ork chats screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let cookie = "";
  let expertCookie = "";
  let headCookie = "";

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
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-chats-head@test.local",
      password: fx.password,
      fullName: "Руководитель ОРК",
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
      `INSERT INTO ork_profiles (user_id, ork_role, active)
       SELECT id, 'ork_head', TRUE FROM users WHERE email = 'ork-chats-head@test.local'
       ON CONFLICT (user_id) DO UPDATE SET ork_role = 'ork_head', active = TRUE`,
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE)
       ON CONFLICT (code) DO UPDATE SET section = 'ork', title = 'Координатор', active = TRUE`,
    );
    for (const [email, out] of [
      ["ork-chats-browser@test.local", "cookie"],
      ["ork-chats-expert@test.local", "expertCookie"],
      ["ork-chats-head@test.local", "headCookie"],
    ] as const) {
      const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(login.status, 200);
      const val = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      if (out === "cookie") cookie = val;
      else if (out === "expertCookie") expertCookie = val;
      else headCookie = val;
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
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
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
    await page.route(`**/api/ork/claims/${claimB}/chat?**`, async (route) => {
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

    await page.unroute(`**/api/ork/claims/${claimB}/chat?**`);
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
    await page.waitForSelector("text=Скопировано", { timeout: 15_000 });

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

  it("question card UX: errors, busy, cursor, draft tail, mobile scroll", async () => {
    const claimId = await seedClaim(pool, fx, 8800310, {
      client: { name: "UX регресс", phone: "+79990003100" },
    });
    const execUserId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-browser@test.local'`)
    ).rows[0]!.id;
    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser10', $1::uuid, 'P1', 'coordinator', 'decision', 'Проверка ошибок UX',
         '[{"key":"o1","label":"Да","text":null,"kb_entry_id":null},{"key":"o2","label":"Нет","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [claimId, execUserId],
    );
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/8800310/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: "Старое сообщение сверху", agent_code: "coordinator" }),
    });

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-oc-qcard="aq_browser10"]', { timeout: 20_000 });

    await page.locator('[data-oc-qcard="aq_browser10"] [data-oc-q-submit]').click();
    await page.waitForSelector('[data-oc-qcard="aq_browser10"] .oc-q-err', { timeout: 5000 });
    assert.match(await page.locator('[data-oc-qcard="aq_browser10"] .oc-q-err').innerText(), /Выберите вариант/i);

    await page.locator('[data-oc-qcard="aq_browser10"] [data-oc-q-choice="own"]').check();
    await page.locator('[data-oc-qcard="aq_browser10"] [data-oc-q-submit]').click();
    await page.waitForSelector('[data-oc-qcard="aq_browser10"] .oc-q-err', { timeout: 5000 });
    assert.match(await page.locator('[data-oc-qcard="aq_browser10"] .oc-q-err').innerText(), /Напишите ответ/i);

    let failAnswer = true;
    await page.route("**/api/ork/agent-questions/aq_browser10/answer", async (route) => {
      if (failAnswer) {
        failAnswer = false;
        await new Promise((r) => setTimeout(r, 500));
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "SERVER", message: "Сервер недоступен" } }),
        });
        return;
      }
      await route.continue();
    });
    await page.locator('[data-oc-qcard="aq_browser10"] [data-oc-q-choice="o1"]').check();
    const disabledWait = page.waitForFunction(() => {
      const btn = document.querySelector('[data-oc-qcard="aq_browser10"] .oc-q-submit');
      return btn instanceof HTMLButtonElement && btn.disabled;
    });
    await page.locator('[data-oc-qcard="aq_browser10"] [data-oc-q-submit]').click();
    await disabledWait;
    await page.waitForSelector("text=Сервер недоступен", { timeout: 10_000 });

    await page.locator('[data-oc-qcard="aq_browser10"] [data-oc-q-choice="own"]').check();
    await page.locator('[data-oc-q-own="aq_browser10"]').click();
    await page.locator('[data-oc-q-own="aq_browser10"]').fill("abcdef");
    await page.evaluate(() => {
      const ta = document.querySelector('[data-oc-q-own="aq_browser10"]');
      if (!(ta instanceof HTMLTextAreaElement)) throw new Error("no textarea");
      ta.focus();
      ta.setSelectionRange(6, 6);
    });
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/8800310/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: "Новое в ленте", agent_code: "coordinator" }),
    });
    await page.waitForSelector("text=Новое в ленте", { timeout: 25_000 });
    await page.keyboard.type("XYZ", { delay: 15 });
    assert.equal(await page.locator('[data-oc-q-own="aq_browser10"]').inputValue(), "abcdefXYZ");

    const mobile = await fx.browser.newPage({
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await mobile.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await mobile.waitForSelector("[data-oc-thread]", { timeout: 15_000 });
    await mobile.locator('[data-oc-thread="common"]').click();
    await mobile.waitForSelector(".oc-shell.is-chat", { timeout: 10_000 });
    await mobile.waitForFunction(() => {
      const lg = document.getElementById("oc-log");
      if (!lg) return false;
      return lg.scrollHeight - lg.scrollTop - lg.clientHeight < 64;
    });
    await mobile.close();
    await page.close();
  });

  it("agent questions in chat feed: answer, poll, errors, layout shots", async () => {
    const claimId = await seedClaim(pool, fx, 8800301, {
      client: { name: "Вопросы чат", phone: "+79990003001" },
    });
    const execUserId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-browser@test.local'`)
    ).rows[0]!.id;
    const expertUserId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-expert@test.local'`)
    ).rows[0]!.id;
    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser01', $1::uuid, 'P1', 'coordinator', 'decision', 'Выберите вариант из чата',
         '[{"key":"o1","label":"Вариант один","text":null,"kb_entry_id":null},{"key":"o2","label":"Вариант два","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [claimId, execUserId],
    );
    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status,
          answer_text, answered_by_user_id, answered_actor_label, answered_at, test_mode)
       VALUES ('aq_browser02', $1::uuid, 'P1', 'coordinator', 'decision', 'Уже отвечен',
         '[]'::jsonb, $2::uuid, 'stage_role', 'answered', 'Ответ из базы', $2::uuid, 'ОРК Чаты', NOW(), true)`,
      [claimId, execUserId],
    );

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-question"]', { timeout: 20_000 });
    await page.locator('[data-oc-qcard="aq_browser01"] [data-oc-q-choice="o1"]').check();
    await page.locator('[data-oc-qcard="aq_browser01"] [data-oc-q-submit]').click();
    await page.waitForSelector('text=Ответ: Вариант один', { timeout: 15_000 });
    const answered = await pool.query<{ status: string }>(
      `SELECT status FROM ork_agent_questions WHERE id = 'aq_browser01'`,
    );
    assert.equal(answered.rows[0]?.status, "answered");
    const humanMsgs = await pool.query(
      `SELECT 1 FROM ork_claim_chat_messages WHERE claim_id = $1::uuid AND author_kind = 'human' AND text LIKE $2`,
      [claimId, "%Вариант%"],
    );
    assert.equal(humanMsgs.rowCount, 0);

    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser03', $1::uuid, 'P1', 'coordinator', 'decision', 'Свой ответ из чата',
         '[{"key":"o1","label":"А","text":null,"kb_entry_id":null},{"key":"o2","label":"Б","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [claimId, execUserId],
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-oc-qcard="aq_browser03"]', { timeout: 15_000 });
    await page.locator('[data-oc-qcard="aq_browser03"] [data-oc-q-choice="own"]').check();
    await page.waitForFunction(() => {
      const own = document.querySelector('[data-oc-qcard="aq_browser03"] .ork-aq__own');
      return own && !own.classList.contains("clients-hidden");
    });
    await page.locator('[data-oc-q-own="aq_browser03"]').fill("Текст своего ответа");
    await page.locator('[data-oc-qcard="aq_browser03"] [data-oc-q-submit]').click();
    await page.waitForSelector("text=Ответ: Текст своего ответа", { timeout: 15_000 });

    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser04', $1::uuid, 'P1', 'coordinator', 'decision', 'Со стороны',
         '[{"key":"o1","label":"Да","text":null,"kb_entry_id":null},{"key":"o2","label":"Нет","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [claimId, execUserId],
    );
    const bystander = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: expertCookie },
    });
    await bystander.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await bystander.waitForSelector("text=Ждём ответ", { timeout: 15_000 });
    await bystander.reload({ waitUntil: "domcontentloaded" });
    await bystander.waitForSelector('[data-oc-qcard="aq_browser04"]', { timeout: 15_000 });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-oc-qcard="aq_browser04"]', { timeout: 15_000 });
    await page.locator('[data-oc-qcard="aq_browser04"] [data-oc-q-choice="o1"]').check();
    await fetch(`${fx.baseUrl}/api/ork/agent-questions/aq_browser04/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: fx.baseUrl },
      body: JSON.stringify({ option_key: "o2", remember: false }),
    });
    await page.locator('[data-oc-qcard="aq_browser04"] [data-oc-q-submit]').click();
    await page.waitForSelector('[data-oc-qcard="aq_browser04"] .oc-q-err', { timeout: 15_000 });
    await page.waitForSelector("text=уже ответил", { timeout: 15_000 });
    await bystander.reload({ waitUntil: "domcontentloaded" });
    await bystander.waitForSelector("text=Ответ: Нет", { timeout: 25_000 });

    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser07', $1::uuid, 'P1', 'coordinator', 'decision', 'Для опроса',
         '[{"key":"o1","label":"Да","text":null,"kb_entry_id":null},{"key":"o2","label":"Нет","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [claimId, execUserId],
    );
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-oc-qcard="aq_browser07"]', { timeout: 15_000 });
    await page.locator('[data-oc-qcard="aq_browser07"] [data-oc-q-choice="own"]').check();
    await page.waitForFunction(() => {
      const own = document.querySelector('[data-oc-qcard="aq_browser07"] .ork-aq__own');
      return own && !own.classList.contains("clients-hidden");
    });
    await page.locator('[data-oc-q-own="aq_browser07"]').fill("не уйдёт");
    await page.waitForTimeout(13_000);
    assert.equal(await page.locator('[data-oc-q-own="aq_browser07"]').inputValue(), "не уйдёт");
    assert.ok(await page.locator('[data-oc-qcard="aq_browser07"] [data-oc-q-choice="own"]').isChecked());

    const claimB = await seedClaim(pool, fx, 8800302, { client: { name: "Черновик Б", phone: "+79990003002" } });
    await page.locator('[data-oc-q-own="aq_browser07"]').fill("перенос");
    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimB}"]`).click();
    await page.waitForSelector("[data-oc-picker-shade]", { state: "detached", timeout: 10_000 });
    await page.locator("[data-oc-open-picker]").click();
    await page.locator(`[data-oc-pick="${claimId}"]`).click();
    await page.waitForSelector('[data-oc-qcard="aq_browser04"]', { timeout: 15_000 });
    assert.equal(await page.locator('[data-oc-q-own="aq_browser07"]').inputValue(), "");

    await page.waitForSelector("#oc-in:not([disabled])", { timeout: 10_000 });
    let failPost = true;
    await page.route(`**/api/ork/claims/${claimId}/chat`, async (route) => {
      if (route.request().method() === "POST" && failPost) {
        failPost = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ message: "Сбой отправки" }),
        });
        return;
      }
      await route.continue();
    });
    await page.locator("#oc-in").fill("отправка");
    await page.locator("[data-oc-do-send]").click();
    await page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/chat"));
    await page.waitForSelector("text=Сбой отправки", { timeout: 10_000 });
    await page.waitForTimeout(13_000);
    await page.waitForSelector("text=Сбой отправки", { timeout: 5000 });

    let slowPost = true;
    await page.unroute(`**/api/ork/claims/${claimId}/chat`);
    await page.route(`**/api/ork/claims/${claimId}/chat`, async (route) => {
      if (route.request().method() === "POST" && slowPost) {
        slowPost = false;
        await new Promise((r) => setTimeout(r, 600));
        await route.continue();
        return;
      }
      await route.continue();
    });
    await page.locator("#oc-in").fill("Первое сообщение");
    const postOk = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/chat"));
    await page.locator("[data-oc-do-send]").click();
    await page.locator("#oc-in").pressSequentially(" и второе", { delay: 8 });
    const okRes = await postOk;
    assert.equal(okRes.status(), 200);
    await page.waitForFunction(() => {
      const ta = document.querySelector("#oc-in");
      return ta && ta.value === " и второе";
    });

    const readOnlyClaim = await seedClaim(pool, fx, 8800303);
    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser05', $1::uuid, 'P1', 'coordinator', 'decision', 'Без права писать',
         '[{"key":"o1","label":"Да","text":null,"kb_entry_id":null},{"key":"o2","label":"Нет","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [readOnlyClaim, expertUserId],
    );
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [execUserId, readOnlyClaim]);
    const expertPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: expertCookie },
    });
    await expertPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(readOnlyClaim)}`, { waitUntil: "domcontentloaded" });
    await expertPage.waitForSelector('[data-testid="oc-readonly"]', { timeout: 15_000 });
    await expertPage.waitForSelector('[data-oc-q-submit="aq_browser05"]', { timeout: 10_000 });

    const openQClaim = await seedClaim(pool, fx, 8800304, { client: { name: "Только вопрос", phone: "+79990003004" } });
    await pool.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status, test_mode)
       VALUES ('aq_browser06', $1::uuid, 'P1', 'coordinator', 'decision', 'Единственный элемент',
         '[{"key":"o1","label":"Ок","text":null,"kb_entry_id":null},{"key":"o2","label":"Нет","text":null,"kb_entry_id":null}]'::jsonb,
         $2::uuid, 'stage_role', 'open', true)`,
      [openQClaim, execUserId],
    );

    const shotOpenClaim = openQClaim;
    const shotWaitClaim = claimId;
    for (const [theme, w, tag, cookieHeader, claimForShot] of [
      ["light", 375, "open-375-light", cookie, shotOpenClaim],
      ["dark", 375, "open-375-dark", cookie, shotOpenClaim],
      ["light", 1366, "open-1366-light", cookie, shotOpenClaim],
      ["dark", 1366, "open-1366-dark", cookie, shotOpenClaim],
      ["light", 375, "wait-375-light", expertCookie, shotWaitClaim],
      ["dark", 375, "wait-375-dark", expertCookie, shotWaitClaim],
      ["light", 1366, "wait-1366-light", expertCookie, shotWaitClaim],
      ["dark", 1366, "wait-1366-dark", expertCookie, shotWaitClaim],
      ["light", 375, "answered-375-light", cookie, claimId],
      ["dark", 375, "answered-375-dark", cookie, claimId],
      ["light", 1366, "answered-1366-light", cookie, claimId],
      ["dark", 1366, "answered-1366-dark", cookie, claimId],
    ] as const) {
      const p = await fx.browser.newPage({
        viewport: { width: w, height: w >= 1000 ? 800 : 812 },
        colorScheme: theme,
        extraHTTPHeaders: { Cookie: cookieHeader },
      });
      await p.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimForShot)}`, { waitUntil: "domcontentloaded" });
      if (w < 1000) {
        await p.waitForSelector("[data-oc-thread]", { timeout: 15_000 });
        if (!(await p.locator(".oc-shell.is-chat").count())) {
          await p.locator('[data-oc-thread="common"]').click();
        }
        await p.waitForSelector(".oc-shell.is-chat", { timeout: 10_000 });
      }
      await p.waitForSelector('[data-testid="oc-question"]:visible', { timeout: 20_000 });
      const overflow = await p.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
      }));
      assert.ok(overflow.sw <= overflow.cw + 2);
      const btn = p.locator(".oc-q-submit, .oc-q-pick").first();
      if (await btn.count()) {
        const box = await btn.boundingBox();
        assert.ok(!box || box.height >= 44);
      }
      await shot(p, `ork-chats-q-${tag}`);
      await p.close();
    }

    await bystander.close();
    await expertPage.close();
    await page.close();
  });

  it("work feed filter: counts, modes, poll with draft", async () => {
    const claimId = await seedClaim(pool, fx, 8800401);
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Агент ОРК', 'Вести', 1, TRUE)
       ON CONFLICT (code) DO UPDATE SET title = 'Агент ОРК'`,
    );
    const t0 = new Date("2026-06-01T10:00:00.000Z");
    const t1 = new Date("2026-06-01T11:00:00.000Z");
    const t2 = new Date("2026-06-01T12:00:00.000Z");
    await pool.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, agent_code, payload, created_at)
       VALUES ($1::uuid, 'claim_upsert', '', 'ИИ-агент ОРК', 'coordinator', '{"stage":"P1"}'::jsonb, $2),
              ($1::uuid, 'agent_log', 'Скрытая работа агента', 'ИИ-агент ОРК', 'coordinator', '{}'::jsonb, $3),
              ($1::uuid, 'approval_decision', 'Решение видно всегда', 'ОРК Чаты', NULL, '{}'::jsonb, $4)`,
      [claimId, t0, t1, t2],
    );

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-testid=oc-feed-filter]", { timeout: 15_000 });
    await assertLogTopBelowFeedBar(page);
    assert.equal(await page.locator('[data-testid="oc-work-log"]').count(), 0);
    assert.ok(await page.locator('[data-testid="oc-system-log"]').count());
    const impBtn = page.locator('[data-oc-feed-mode="important"] .oc-feed-n');
    assert.equal(await impBtn.innerText(), "1");
    const allBtn = page.locator('[data-oc-feed-mode="all"] .oc-feed-n');
    assert.equal(await allBtn.innerText(), "2");
    await page.locator('[data-oc-feed-mode="all"]').click();
    await page.waitForSelector('[data-testid="oc-work-log"]', { timeout: 5000 });
    assert.equal(await page.locator('[data-oc-feed-mode="all"]').getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('[data-oc-feed-mode="important"]').getAttribute("aria-pressed"), "false");
    await assertLogTopBelowFeedBar(page);
    assert.ok((await page.locator('text=Скрытая работа агента').count()) > 0);

    await pool.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, agent_code, payload, created_at)
       VALUES ($1::uuid, 'agent_log', 'Ещё работа для опроса', 'ИИ-агент ОРК', 'coordinator', '{}'::jsonb, NOW())`,
      [claimId],
    );
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-oc-feed-mode="all"] .oc-feed-n');
        return el && el.textContent === "3";
      },
      { timeout: 25_000 },
    );

    await page.waitForSelector("#oc-in:not([disabled])", { timeout: 10_000 });
    await page.locator("#oc-in").fill("Черновик ");
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/8800401/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: "Свежее в чате", agent_code: "coordinator" }),
    });
    await page.waitForSelector("text=Свежее в чате", { timeout: 25_000 });
    assert.equal(await page.locator("#oc-in").inputValue(), "Черновик ");

    for (const [theme, w, tag] of [
      ["light", 375, "feed-important-375-light"],
      ["dark", 375, "feed-important-375-dark"],
      ["light", 1366, "feed-important-1366-light"],
      ["dark", 1366, "feed-important-1366-dark"],
    ] as const) {
      const p = await fx.browser.newPage({
        viewport: { width: w, height: w >= 1000 ? 800 : 812 },
        colorScheme: theme,
        extraHTTPHeaders: { Cookie: cookie },
      });
      await p.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
      if (w < 1000) {
        await p.waitForSelector("[data-oc-thread]", { timeout: 15_000 });
        await p.locator('[data-oc-thread="common"]').click();
        await p.waitForSelector(".oc-shell.is-chat", { timeout: 10_000 });
      }
      await p.waitForSelector("[data-testid=oc-feed-filter]", { timeout: 15_000 });
      await assertLogTopBelowFeedBar(p);
      const feedBtn = p.locator("[data-oc-feed-mode]").first();
      const box = await feedBtn.boundingBox();
      assert.ok(!box || box.height >= 44);
      const overflow = await p.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
      }));
      assert.ok(overflow.sw <= overflow.cw + 2);
      await shot(p, `ork-chats-${tag}`);
      await p.close();
    }

    for (const [theme, w, tag] of [
      ["light", 375, "feed-all-375-light"],
      ["dark", 375, "feed-all-375-dark"],
      ["light", 1366, "feed-all-1366-light"],
      ["dark", 1366, "feed-all-1366-dark"],
    ] as const) {
      const p = await fx.browser.newPage({
        viewport: { width: w, height: w >= 1000 ? 800 : 812 },
        colorScheme: theme,
        extraHTTPHeaders: { Cookie: cookie },
      });
      await p.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
      if (w < 1000) {
        await p.waitForSelector("[data-oc-thread]", { timeout: 15_000 });
        await p.locator('[data-oc-thread="common"]').click();
        await p.waitForSelector(".oc-shell.is-chat", { timeout: 10_000 });
      }
      await p.waitForSelector("[data-testid=oc-feed-filter]", { timeout: 15_000 });
      await assertLogTopBelowFeedBar(p);
      await p.locator('[data-oc-feed-mode="all"]').click();
      await p.waitForSelector('[data-testid="oc-work-log"]', { timeout: 15_000 });
      await assertLogTopBelowFeedBar(p);
      const overflow = await p.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
      }));
      assert.ok(overflow.sw <= overflow.cw + 2);
      await shot(p, `ork-chats-${tag}`);
      await p.close();
    }
    await page.close();
  });

  it("agents dm: nav, drafts, poll, url, admin foreign, bubble width", async () => {
    const taskDm = 8800501;
    const claimId = await seedClaim(pool, fx, taskDm);
    const browserUserId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-browser@test.local'`)
    ).rows[0]!.id;
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [browserUserId, claimId]);
    await pool.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, agent_code, actor_label)
       VALUES ($1::uuid, 'agent_log', 'работал', 'coordinator', 'ИИ')`,
      [claimId],
    );

    async function agentDmReply(text: string) {
      const threadId = (
        await pool.query<{ id: string }>(
          `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' LIMIT 1`,
          [claimId],
        )
      ).rows[0]?.id;
      assert.ok(threadId);
      await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskDm}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
        body: JSON.stringify({ text, agent_code: "coordinator", thread_id: Number(threadId) }),
      });
    }

    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-agents-section"]', { timeout: 20_000 });
    assert.match(await page.locator('[data-testid="oc-agent-row"] .oc-prev').innerText(), /Ведёт этап/);
    await page.locator('[data-oc-agent="coordinator"]').click();
    await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 15_000 });
    assert.ok(await page.locator('[data-oc-agent="coordinator"].is-sel').count());
    assert.equal(await page.locator('[data-oc-thread="common"].is-sel').count(), 0);
    await page.waitForSelector('[data-testid="oc-dm-empty"]', { timeout: 10_000 });
    assert.match(await page.locator(".oc-hint").innerText(), /администратор/);
    await page.fill("#oc-in", "черновик-агент");
    await page.locator('[data-oc-thread="common"]').click();
    await page.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 10_000 });
    await page.fill("#oc-in", "черновик-общий");
    await page.locator('[data-oc-agent="coordinator"]').click();
    await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 10_000 });
    assert.equal(await page.locator("#oc-in").inputValue(), "черновик-агент");
    await page.fill("#oc-in", "Личное сообщение");
    const sendResp = page.waitForResponse(
      (r) => r.url().includes("/chat?agent=coordinator") && r.request().method() === "POST",
    );
    await page.locator("[data-oc-do-send]").click();
    assert.ok([200, 201].includes((await sendResp).status()));
    await page.waitForSelector('[data-testid="oc-msg"]', { timeout: 15_000 });
    await page.fill("#oc-in", " и дописано во время ожидания");
    await agentDmReply("Ответ агента в ЛС");
    await page.waitForTimeout(13_000);
    await page.waitForSelector("text=Ответ агента в ЛС", { timeout: 20_000 });
    assert.match(await page.locator("#oc-in").inputValue(), /дописано/);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 20_000 });
    assert.ok(page.url().includes("agent=coordinator"));

    const mobile = await fx.browser.newPage({
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await mobile.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await mobile.waitForSelector('[data-oc-agent="coordinator"]', { timeout: 15_000 });
    await mobile.locator('[data-oc-agent="coordinator"]').click();
    await mobile.waitForSelector(".oc-shell.is-chat", { timeout: 10_000 });
    await mobile.locator("[data-oc-back]").click();
    await mobile.waitForSelector(".oc-shell.is-list", { timeout: 10_000 });

    const headId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-head@test.local'`)
    ).rows[0]!.id;
    const claimForeign = await seedClaim(pool, fx, 8800504);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [headId, claimForeign]);
    const headPost = await fetch(`${fx.baseUrl}/api/ork/claims/${claimForeign}/chat?agent=coordinator`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: headCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ text: "Секрет сотрудника" }),
    });
    assert.ok([200, 201].includes(headPost.status));
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimForeign)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-foreign-dms"]', { timeout: 15_000 });
    const foreignBtn = page.locator("[data-oc-foreign-thread]").first();
    const threadAttr = await foreignBtn.getAttribute("data-oc-foreign-thread");
    await foreignBtn.click();
    await page.waitForSelector("text=Переписка сотрудника с агентом", { timeout: 15_000 });
    assert.ok(page.url().includes(`thread=${threadAttr}`));
    assert.ok(await page.locator(`[data-oc-foreign-thread="${threadAttr}"].is-sel`).count());
    const foreignTitle = await page.locator("[data-oc-foreign-thread] .oc-row-title--pair").first().innerText();
    assert.match(foreignTitle, /·/);
    const foreignSub = await page.locator("header.oc-top .oc-sub-line").allInnerTexts();
    assert.equal(foreignSub.length, 2);
    assert.match(foreignSub[0]!, /Руководитель|ОРК/);
    assert.match(foreignSub[1]!, /^№.+ · /);
    const foreignListMobile = await fx.browser.newPage({
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await foreignListMobile.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimForeign)}`, {
      waitUntil: "domcontentloaded",
    });
    await foreignListMobile.waitForSelector("[data-oc-foreign-thread] .oc-row-title--pair", { timeout: 15_000 });
    const foreignRowTitle = foreignListMobile.locator("[data-oc-foreign-thread] .oc-row-title--pair").first();
    const foreignTitleMetrics = await foreignRowTitle.evaluate((el) => {
      const st = getComputedStyle(el);
      const lineHeight = Number.parseFloat(st.lineHeight) || 16;
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        clientHeight: el.clientHeight,
        lineHeight,
        text: (el.textContent || "").trim(),
      };
    });
    assert.match(foreignTitleMetrics.text, /Руководитель/);
    assert.ok(foreignTitleMetrics.scrollWidth <= foreignTitleMetrics.clientWidth + 1);
    assert.ok(foreignTitleMetrics.clientHeight > foreignTitleMetrics.lineHeight * 1.2, "foreign title multi-line");
    await foreignRowTitle.click();
    await foreignListMobile.waitForSelector("header.oc-top .oc-sub-line", { timeout: 15_000 });
    const headerClipped = await foreignListMobile
      .locator("header.oc-top .oc-tt-title, header.oc-top .oc-sub-line")
      .evaluateAll((els) => els.filter((el) => el.scrollWidth > el.clientWidth + 1).length);
    assert.equal(headerClipped, 0, "foreign header not clipped on 375");
    await shot(foreignListMobile, "ork-chats-admin-foreign-open-375-light");
    await foreignListMobile.close();
    await shot(page, "ork-chats-admin-foreign-1366-light");
    const adminForeignDark = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      colorScheme: "dark",
      extraHTTPHeaders: { Cookie: cookie },
    });
    await adminForeignDark.goto(
      `${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimForeign)}&thread=${encodeURIComponent(String(threadAttr))}`,
      { waitUntil: "domcontentloaded" },
    );
    await adminForeignDark.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 15_000 });
    await shot(adminForeignDark, "ork-chats-admin-foreign-1366-dark");

    const expertPage = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: expertCookie },
    });
    await expertPage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await expertPage.waitForSelector('[data-testid="oc-root"]:not(.clients-hidden)', { timeout: 20_000 });
    assert.equal(await expertPage.locator('[data-testid="oc-foreign-dms"]').count(), 0);

    await pool.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    await page.goto(
      `${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&agent=coordinator`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForSelector('[data-testid="oc-readonly"]', { timeout: 15_000 });
    assert.match(await page.locator('[data-testid="oc-readonly"]').innerText(), /закрыта/i);

    const bubbleTask = 8800502;
    const bubbleClaim = await seedClaim(pool, fx, bubbleTask);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [browserUserId, bubbleClaim]);
    const longMsg =
      "Очень длинное сообщение для проверки ширины пузыря на мобильном экране без переноса слов до нужной ширины";
    await fetch(`${fx.baseUrl}/api/ork/claims/${bubbleClaim}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: fx.baseUrl },
      body: JSON.stringify({ text: longMsg }),
    });
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${bubbleTask}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: longMsg + " от агента", agent_code: "coordinator" }),
    });
    const mediumMine = "Хорошо, спасибо";
    const mediumTheirs = "Понял, сделаю";
    await fetch(`${fx.baseUrl}/api/ork/claims/${bubbleClaim}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: fx.baseUrl },
      body: JSON.stringify({ text: mediumMine }),
    });
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${bubbleTask}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: mediumTheirs, agent_code: "coordinator" }),
    });
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${bubbleTask}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({ text: "Да", agent_code: "coordinator" }),
    });
    await fetch(`${fx.baseUrl}/api/ork/claims/${bubbleClaim}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: fx.baseUrl },
      body: JSON.stringify({ text: "Ок" }),
    });
    await pool.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, agent_code, payload)
       VALUES ($1::uuid, 'agent_log', $2, 'ИИ-агент ОРК', 'coordinator', '{}'::jsonb)`,
      [bubbleClaim, longMsg + " работа агента"],
    );
    const bubblePage = await fx.browser.newPage({
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await bubblePage.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(bubbleClaim)}`, {
      waitUntil: "domcontentloaded",
    });
    await bubblePage.waitForSelector('[data-oc-thread="common"]', { timeout: 15_000 });
    await bubblePage.locator('[data-oc-thread="common"]').click();
    await bubblePage.waitForSelector('[data-testid="oc-msg"]', { timeout: 15_000 });
    await bubblePage.waitForSelector("[data-testid=oc-feed-filter]", { timeout: 15_000 });
    await bubblePage.locator('[data-oc-feed-mode="all"]').click();
    await bubblePage.waitForSelector('[data-testid="oc-work-log"]', { timeout: 15_000 });
    const bubbleTextWidth = async (page: import("@playwright/test").Page, selector: string, text: string) =>
      Math.round(
        await page
          .locator(selector)
          .filter({ hasText: text, exact: true })
          .first()
          .evaluate((el) => el.getBoundingClientRect().width),
      );
    const widths = {
      longMine: Math.max(
        ...(await bubblePage.locator(".oc-msg.is-me .oc-text").evaluateAll((els) =>
          els.map((el) => Math.round(el.getBoundingClientRect().width)),
        )),
      ),
      longTheirs: Math.max(
        ...(await bubblePage.locator(".oc-msg:not(.is-me):not(.oc-work) .oc-text").evaluateAll((els) =>
          els.map((el) => Math.round(el.getBoundingClientRect().width)),
        )),
      ),
      work: await bubblePage.locator(".oc-msg.oc-work .oc-text").evaluate((el) => Math.round(el.getBoundingClientRect().width)),
      mediumMine: await bubbleTextWidth(bubblePage, ".oc-msg.is-me .oc-text", mediumMine),
      mediumTheirs: await bubbleTextWidth(bubblePage, ".oc-msg:not(.is-me):not(.oc-work) .oc-text", mediumTheirs),
      shortMine: await bubbleTextWidth(bubblePage, ".oc-msg.is-me .oc-text", "Ок"),
      shortTheirs: await bubbleTextWidth(bubblePage, ".oc-msg:not(.is-me):not(.oc-work) .oc-text", "Да"),
    };
    assert.ok(widths.longMine >= 250, `long mine ${widths.longMine}`);
    assert.ok(widths.longTheirs >= 250, `long theirs ${widths.longTheirs}`);
    assert.ok(widths.work >= 250, `work ${widths.work}`);
    assert.ok(widths.mediumMine > 0 && widths.mediumMine <= 200, `medium mine ${widths.mediumMine}`);
    assert.ok(widths.mediumTheirs > 0 && widths.mediumTheirs <= 200, `medium theirs ${widths.mediumTheirs}`);
    assert.ok(widths.shortMine <= 120, `short mine ${widths.shortMine}`);
    assert.ok(widths.shortTheirs <= 120, `short theirs ${widths.shortTheirs}`);
    console.log("bubble-widths-375", JSON.stringify(widths));

    for (const [theme, w, tag] of [
      ["light", 375, "dm-list-375-light"],
      ["dark", 375, "dm-list-375-dark"],
      ["light", 1366, "dm-list-1366-light"],
      ["dark", 1366, "dm-list-1366-dark"],
    ] as const) {
      const p = await fx.browser.newPage({
        viewport: { width: w, height: w >= 1000 ? 800 : 812 },
        colorScheme: theme,
        extraHTTPHeaders: { Cookie: cookie },
      });
      await p.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&agent=coordinator`, {
        waitUntil: "domcontentloaded",
      });
      if (w < 1000) {
        await p.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 15_000 });
        await shot(p, `ork-chats-${tag.replace("dm-list", "dm-chat")}`);
      } else {
        await p.waitForSelector('[data-testid="oc-agents-section"]', { timeout: 15_000 });
        await shot(p, `ork-chats-${tag.replace("dm-list", "dm-chat")}`);
      }
      const overflow = await p.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
      }));
      assert.ok(overflow.sw <= overflow.cw + 2);
      await shot(p, `ork-chats-${tag}`);
      await p.close();
    }

    await mobile.close();
    await adminForeignDark.close();
    await expertPage.close();
    await bubblePage.close();
    await page.close();
  });

  it("bootstrap: nav click during delayed chat load does not break shell", async () => {
    const taskId = 8800601;
    const claimId = await seedClaim(pool, fx, taskId);
    const browserUserId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-browser@test.local'`)
    ).rows[0]!.id;
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [browserUserId, claimId]);
    for (const width of [375, 1366] as const) {
      const page = await fx.browser.newPage({
        viewport: { width, height: width >= 1000 ? 800 : 812 },
        extraHTTPHeaders: { Cookie: cookie },
      });
      let delay = true;
      await page.route(`**/api/ork/claims/${claimId}/chat?after_id=0**`, async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        if (delay) {
          delay = false;
          await new Promise((r) => setTimeout(r, 2000));
        }
        await route.continue();
      });
      await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
      await page.waitForResponse((r) => r.url().includes("/chat/threads") && r.request().method() === "GET");
      await page.locator('[data-oc-thread="common"]').click();
      await page.waitForResponse((r) => r.url().includes("/chat?") && r.request().method() === "GET", { timeout: 25_000 });
      await page.waitForSelector("#oc-log", { timeout: 20_000 });
      await page.waitForSelector("header.oc-top", { timeout: 10_000 });
      assert.match(await page.locator(".oc-blank, [data-testid=oc-msg], .oc-qcard").first().innerText(), /./);
      await page.close();
    }
  });

  it("route not found shows message on common chat", async () => {
    const claimId = await seedClaim(pool, fx, 8800602);
    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}&thread=999999999`, {
      waitUntil: "domcontentloaded",
    });
    await page.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    await page.waitForSelector("text=Переписка не найдена", { timeout: 15_000 });
    await page.locator('[data-oc-agent="coordinator"]').click();
    await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 15_000 });
    assert.equal(await page.locator(".oc-err").count(), 0);
    await page.close();
  });

  it("read-only claim hides agents without prior dm", async () => {
    const taskId = 8800603;
    const claimId = await seedClaim(pool, fx, taskId);
    const browserUserId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-browser@test.local'`)
    ).rows[0]!.id;
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [browserUserId, claimId]);
    await pool.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    const page = await fx.browser.newPage({
      viewport: { width: 1366, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimId)}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="oc-common-chat"]', { timeout: 20_000 });
    assert.equal(await page.locator('[data-testid="oc-agents-section"]').count(), 0);
    await page.close();
  });

  it("foreign dm list and chat shots mobile", async () => {
    const headId = (
      await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email = 'ork-chats-head@test.local'`)
    ).rows[0]!.id;
    const claimForeign = await seedClaim(pool, fx, 8800604);
    await pool.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [headId, claimForeign]);
    await fetch(`${fx.baseUrl}/api/ork/claims/${claimForeign}/chat?agent=coordinator`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: headCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ text: "коротко" }),
    });
    for (const [theme, tag] of [
      ["light", "375-light"],
      ["dark", "375-dark"],
    ] as const) {
      const page = await fx.browser.newPage({
        viewport: { width: 375, height: 812 },
        colorScheme: theme,
        extraHTTPHeaders: { Cookie: cookie },
      });
      await page.goto(`${fx.baseUrl}/ork/chats?claim=${encodeURIComponent(claimForeign)}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="oc-foreign-dms"]', { timeout: 15_000 });
      await shot(page, `ork-chats-admin-foreign-list-${tag}`);
      const tid = await page.locator("[data-oc-foreign-thread]").first().getAttribute("data-oc-foreign-thread");
      await page.locator("[data-oc-foreign-thread]").first().click();
      await page.waitForSelector('[data-testid="oc-dm-chat"]', { timeout: 15_000 });
      await shot(page, `ork-chats-admin-foreign-open-${tag}`);
      await page.close();
    }
  });
});