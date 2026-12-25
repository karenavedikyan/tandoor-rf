import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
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
    client: { name: "ООО «Дом и сад»", inn: "231234567890", phone: "+7 918 000-00-00", is_top: false, is_key: false },
    manager: { name: "Морозов", b24_id: 501102 },
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена", client_contact: "k5@local" },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
    current_agent_code: "coordinator",
    agent_blocks: [
      { agent: "coordinator", title: "Координатор", text: "Тест K5.", updated_at: "2026-12-10T12:00:00+03:00" },
    ],
    ...over,
  };
}

async function desktopPage(fx: BrowserHttpFixture, cookie: string, width: number): Promise<Page> {
  return fx.browser.newPage({
    viewport: { width, height: 900 },
    extraHTTPHeaders: { Cookie: cookie },
  });
}

describe("ORK claim card K5 polish", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let orkHeadId = "";
  let claimIdP1Missing = "";
  let claimIdP1Question = "";
  let claimIdStallApproval = "";
  let claimIdStallApprovalB = "";
  let claimIdClosed = "";
  let claimIdNoRight = "";
  let salesHeadCookie = "";

  before(async () => {
    mkdirSync(ART, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-k5-polish",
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
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k5-admin@test.local",
      password: fx.password,
      fullName: "Админ К5",
      role: "admin",
    });
    orkHeadId = admin.id;
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_head',501301,TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=501301, active=TRUE`,
      [admin.id],
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('coordinator', 'ork', 'Координатор', TRUE)
       ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title`,
    );
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };

    async function loginCookie() {
      const r = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email: "ork-k5-admin@test.local", password: fx.password }),
      });
      assert.equal(r.status, 200);
      return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    }
    adminCookie = await loginCookie();

    const taskP1 = 1096501;
    const putP1 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskP1}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(
        claimBody(taskP1, {
          stage: "P1",
          fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена", client_contact: "k5@local" },
        }),
      ),
    });
    assert.ok(putP1.status === 200 || putP1.status === 201, await putP1.text());
    claimIdP1Missing = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskP1])).rows[0]!.id;
    for (let i = 0; i < 12; i += 1) {
      const r = await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdP1Missing}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: adminCookie },
        body: JSON.stringify({ text: `Сообщение P1 чат ${i + 1}` }),
      });
      assert.ok(r.status === 200 || r.status === 201, await r.text());
    }

    const taskQ = 1096502;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskQ}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskQ, { stage: "P1" })),
    });
    claimIdP1Question = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskQ])).rows[0]!.id;
    const q = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: taskQ,
        stage: "P1",
        kind: "decision",
        question: "Уточните адрес доставки для приёма.",
        options: [
          { key: "o1", label: "Самовывоз" },
          { key: "o2", label: "Доставка" },
        ],
        addressee_b24_id: 501301,
      }),
    });
    assert.equal(q.status, 201, await q.text());

    const taskStall = 1096503;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskStall}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskStall, { stage: "P5" })),
    });
    claimIdStallApproval = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskStall])).rows[0]!.id;
    const ap = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: taskStall,
        stage: "P5",
        approver_roles: ["ork_head"],
        approver_b24_ids: [501301],
        question: "Согласовать замену после остановки агента?",
        options: ["ok", "no", "edit"],
        amount: 12000,
        draft_kind: "client_reply",
        draft_text: "Согласуем замену.",
        due_at: "2026-12-20T18:00:00+03:00",
        priority: "normal",
      }),
    });
    const apText = await ap.text();
    assert.equal(ap.status, 201, apText);
    const apBody = JSON.parse(apText) as { approval_id?: string };
    assert.ok(apBody.approval_id);
    await pool.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [apBody.approval_id, orkHeadId],
    );
    await pool.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, attempts, next_attempt_at, last_error)
       VALUES ('k5-link-fail', 'claim.comment', '{"event":"claim.comment"}'::jsonb, 'failed', 4, NOW(), 'HTTP_503')
       ON CONFLICT (delivery_id) DO UPDATE SET status='failed', attempts=4, last_error='HTTP_503'`,
    );

    const taskStallB = 1096504;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskStallB}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskStallB, { stage: "P5" })),
    });
    claimIdStallApprovalB = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskStallB])).rows[0]!.id;
    const ap2 = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: taskStallB,
        stage: "P5",
        approver_roles: ["ork_head"],
        approver_b24_ids: [501301],
        question: "Согласовать замену (копия для клика).",
        options: ["ok", "no", "edit"],
        amount: 12000,
        draft_kind: "client_reply",
        draft_text: "Согласуем замену.",
        due_at: "2026-12-20T18:00:00+03:00",
        priority: "normal",
      }),
    });
    const ap2Text = await ap2.text();
    assert.equal(ap2.status, 201, ap2Text);
    const ap2Body = JSON.parse(ap2Text) as { approval_id?: string };
    assert.ok(ap2Body.approval_id);
    await pool.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [ap2Body.approval_id, orkHeadId],
    );

    const sales = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k5-sales@test.local",
      password: fx.password,
      fullName: "РОП Только просмотр",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'sales_head', 501302, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='sales_head', b24_user_id=501302, active=TRUE`,
      [sales.id],
    );
    const loginSales = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-k5-sales@test.local", password: fx.password }),
    });
    assert.equal(loginSales.status, 200);
    salesHeadCookie = loginSales.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    const taskClosed = 1096506;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskClosed}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskClosed, { stage: "P4" })),
    });
    claimIdClosed = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskClosed])).rows[0]!
      .id;
    await pool.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimIdClosed]);

    const taskNoRight = 1096507;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskNoRight}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskNoRight, { stage: "P4" })),
    });
    claimIdNoRight = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskNoRight])).rows[0]!
      .id;

    await pool.end();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function assertNoHorizontalScroll(page: Page) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.ok(overflow, "horizontal scroll");
  }

  async function assertTakeManualCount(page: Page, n: number) {
    assert.equal(await page.locator("[data-claim-take-manual]:visible").count(), n, "take-manual visible count");
  }

  async function assertSummaryWhoPhrase(width: number, claimId: string, pattern: RegExp) {
    const page = await desktopPage(fx, adminCookie, width);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-sum__who-val", { timeout: 25_000 });
    const who = page.locator(".ork-sum__who-val");
    const text = await who.innerText();
    assert.match(text, pattern);
    const overflow = await who.evaluate((el) => getComputedStyle(el).textOverflow);
    assert.notEqual(overflow, "ellipsis");
    assert.doesNotMatch(text, /…/);
    await page.close();
  }

  for (const width of [1100, 1366] as const) {
    it(`2a @${width}: P1 intake missing — no action card, missing line and actions in summary`, async () => {
      const page = await desktopPage(fx, adminCookie, width);
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1Missing}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
      assert.equal(await page.locator('[data-testid="ork-act"]').count(), 0);
      assert.equal(await page.locator(".ork-k4-cards--single").count(), 1);
      const what = await page.locator('[data-testid="ork-sum-what"]').innerText();
      assert.doesNotMatch(what, /Не хватает:/i);
      const turnMissing = await page.locator('[data-testid="ork-turn"] .ork-now__intake-missing').count();
      const sumMissing = await page.locator('[data-testid="ork-sum"] .ork-now__intake-missing').count();
      assert.equal(turnMissing + sumMissing, 0);
      const intakeTile = await page.locator('[data-testid="ork-detail-intake"] .ork-dtile__sub, [data-testid="ork-detail-intake"] .ork-detail-row__sub').first().innerText();
      assert.match(intakeTile, /не хватает|данн/i);
      const chatMsgs = await page.locator(".ork-k4-stage-card .ork-sc-msg").count();
      assert.ok(chatMsgs >= 12, `expected 12+ stage chat messages, got ${chatMsgs}`);
      await page.close();
    });

    it(`2b @${width}: P1 with agent question — action card present`, async () => {
      const page = await desktopPage(fx, adminCookie, width);
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1Question}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-act"]', { timeout: 25_000 });
      assert.equal(await page.locator('[data-testid="ork-act"]').count(), 1);
      await page.close();
    });

    it(`2c @${width}: stalled agent with approval — one take-manual in action card`, async () => {
      const page = await desktopPage(fx, adminCookie, width);
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdStallApproval}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-act"]', { timeout: 25_000 });
      await assertTakeManualCount(page, 1);
      const inAct = await page.locator('[data-testid="ork-act"] [data-claim-take-manual]').count();
      assert.equal(inAct, 1);
      assert.equal(await page.locator("#ork-manual-failure-banner [data-claim-take-manual]").count(), 0);
      await page.close();
    });
  }

  it("2c take-manual click works in action card", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdStallApprovalB}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-act"] [data-claim-take-manual]', { timeout: 25_000 });
    const [takeResp] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes("/take-manual") && r.request().method() === "POST",
        { timeout: 20_000 },
      ),
      page.locator('[data-testid="ork-act"] [data-claim-take-manual]').click(),
    ]);
    assert.equal(takeResp.status(), 200, await takeResp.text());
    await page.close();
  });

  it("375px: single take-manual when stalled, no horizontal scroll", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 375, height: 800 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdStallApproval}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 25_000 });
    await assertTakeManualCount(page, 1);
    assert.equal(await page.locator("#ork-manual-failure-banner [data-claim-take-manual]").count(), 0);
    await assertNoHorizontalScroll(page);
    await page.close();
  });

  it("5: closed claim shows Russian chat hint, not raw codes", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdClosed}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-k4-stage-card, .ork-sc-chat", { timeout: 25_000 });
    const body = await page.locator("#ork-claim").innerText();
    assert.match(body, /Рекламация закрыта/);
    assert.doesNotMatch(body, /\bclosed\b/i);
    await page.close();
  });

  it("5: viewer without chat write right sees Russian hint", async () => {
    const page = await desktopPage(fx, salesHeadCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdNoRight}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-k4-stage-card, .ork-sc-chat", { timeout: 25_000 });
    const body = await page.locator("#ork-claim").innerText();
    assert.match(body, /Писать могут ответственный этапа/);
    assert.doesNotMatch(body, /\bno_right\b/i);
    await page.close();
  });

  it("6: agent stall without approval — summary shows stall, no duplicate red banner", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdNoRight}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum-who"]', { timeout: 25_000 });
    assert.match(await page.locator('[data-testid="ork-sum-who"]').innerText(), /Агент не отвечает/i);
    assert.equal(await page.locator(".ork-manual-failure-banner").count(), 0);
    await page.close();
  });

  for (const width of [1100, 1366, 1920] as const) {
    it(`acceptance: summary who @${width}px — «Агент не отвечает» without ellipsis`, async () => {
      await assertSummaryWhoPhrase(width, claimIdNoRight, /Агент не отвечает/);
    });
    it(`acceptance: summary who @${width}px — «Рекламация закрыта» without ellipsis`, async () => {
      await assertSummaryWhoPhrase(width, claimIdClosed, /Рекламация закрыта/);
    });
  }

  it("acceptance: summary who fits long surname without ellipsis", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdNoRight}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-sum__who-val", { timeout: 25_000 });
    await page.evaluate(() => {
      const el = document.querySelector(".ork-sum__who-val");
      const root = document.getElementById("ork-claim");
      if (!(el instanceof HTMLElement) || !root) return;
      el.textContent = "Константинопольский";
      const k4 = (window as unknown as { OrkClaimK4DesktopUi?: { fitSummaryWhoNames: (r: HTMLElement) => void } })
        .OrkClaimK4DesktopUi;
      k4?.fitSummaryWhoNames(root);
    });
    const who = page.locator(".ork-sum__who-val");
    assert.equal(await who.innerText(), "Константинопольский");
    const overflow = await who.evaluate((el) => getComputedStyle(el).textOverflow);
    assert.notEqual(overflow, "ellipsis");
    await page.close();
  });

  it("acceptance: summary «Подробнее» collapsed by default on desktop", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdNoRight}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    const more = page.locator('[data-testid="ork-sum"] [data-claim-now-more]');
    if ((await more.count()) > 0) {
      assert.equal(await more.getAttribute("aria-expanded"), "false");
      assert.ok((await page.locator('[data-testid="ork-sum"] .ork-now__details.clients-hidden').count()) >= 1);
    }
    await page.close();
  });

  it("9: desktop stage chat opens scrolled to latest messages", async () => {
    const page = await desktopPage(fx, adminCookie, 1100);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1Missing}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-k4-stage-card .ork-sc-list-wrap", { timeout: 25_000 });
    const scroll = await page.evaluate(() => {
      const w = document.querySelector(".ork-k4-stage-card .ork-sc-list-wrap");
      if (!w) return null;
      const max = w.scrollHeight - w.clientHeight;
      return { top: w.scrollTop, max };
    });
    assert.ok(scroll && scroll.max > 20, "expected scrollable stage chat");
    assert.ok(scroll.max - scroll.top < 4, `wanted bottom, top=${scroll.top} max=${scroll.max}`);
    await page.close();
  });

  it("9: user scroll-up is kept after toggling a detail panel", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1Missing}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-k4-stage-card .ork-sc-list-wrap", { timeout: 25_000 });
    await page.evaluate(() => {
      const w = document.querySelector(".ork-k4-stage-card .ork-sc-list-wrap");
      if (w) {
        w.scrollTop = 0;
        w.dispatchEvent(new Event("scroll"));
      }
    });
    await page.locator('[data-testid="ork-detail-intake"]').click();
    await page.waitForTimeout(200);
    const top = await page.evaluate(() => document.querySelector(".ork-k4-stage-card .ork-sc-list-wrap")?.scrollTop ?? -1);
    assert.ok(top >= 0 && top < 8, `scroll should stay near top, got ${top}`);
    await page.close();
  });

  it("10: chat detail tile describes general chat, not stage journal", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1Missing}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-detail-chat"]', { timeout: 25_000 });
    const sub = await page.locator('[data-testid="ork-detail-chat"] .ork-dtile__sub').innerText();
    assert.match(sub, /В общем чате:/);
    assert.match(sub, /сообщени/i);
    assert.doesNotMatch(sub, /сообщ\./);
    await page.close();
  });

  it("7: primary action buttons use linear SVG icons, not checkmark chars", async () => {
    const page = await desktopPage(fx, adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1Question}`, { waitUntil: "networkidle" });
    await page.waitForSelector("[data-aq-submit]", { timeout: 25_000 });
    assert.ok((await page.locator("[data-aq-submit] .ork-act-btn__inner .ork-claim-ico").count()) >= 1);
    const btnText = await page.locator("[data-aq-submit]").innerText();
    assert.doesNotMatch(btnText, /✓/);
    await page.close();
  });

  it("screenshots 2a and 2c (1366 themes + 375)", async () => {
    const shots: Array<{ tag: string; claimId: string }> = [
      { tag: "2a", claimId: claimIdP1Missing },
      { tag: "2c", claimId: claimIdStallApproval },
    ];
    for (const theme of ["light", "dark"] as const) {
      for (const s of shots) {
        const page = await desktopPage(fx, adminCookie, 1366);
        await page.goto(`${fx.baseUrl}/ork/claims/${s.claimId}`, { waitUntil: "networkidle" });
        await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${ART}/ork-k5-${s.tag}-1366-${theme}.png`, fullPage: true });
        await page.close();
      }
    }
    for (const s of shots) {
      const page = await fx.browser.newPage({
        viewport: { width: 375, height: 900 },
        extraHTTPHeaders: { Cookie: adminCookie },
      });
      await page.goto(`${fx.baseUrl}/ork/claims/${s.claimId}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-sum"], [data-testid="ork-turn"]', { timeout: 25_000 });
      await page.screenshot({ path: `${ART}/ork-k5-${s.tag}-375-light.png`, fullPage: true });
      await page.close();
    }
  });
});