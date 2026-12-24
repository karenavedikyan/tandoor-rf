import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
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
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
    ...over,
  };
}

describe("ORK claim card K3 screen", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let addrCookie = "";
  let expertCookie = "";
  let claimIdAddr = "";
  let claimIdOther = "";
  let claimIdChat = "";
  let claimIdClosed = "";
  let claimIdEmptyHist = "";

  before(async () => {
    mkdirSync(ART, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-k3-screen",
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
      email: "ork-k3-admin@test.local",
      password: fx.password,
      fullName: "Админ К3",
      role: "admin",
    });
    const addr = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k3-addr@test.local",
      password: fx.password,
      fullName: "Адресат К3",
      role: "manager",
    });
    const expert = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k3-expert@test.local",
      password: fx.password,
      fullName: "Эксперт К3",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_head',501101,TRUE) ON CONFLICT DO NOTHING`,
      [admin.id],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_executor',501102,TRUE) ON CONFLICT DO NOTHING`,
      [addr.id],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories)
       VALUES ($1::uuid,'project_expert',501103,TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', expert_categories=ARRAY['VH']::text[], active=TRUE`,
      [expert.id],
    );
    await pool.query(`UPDATE users SET b24_user_id = 501102 WHERE id = $1::uuid`, [addr.id]);
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const task = 1096301;
    const put1 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${task}`, { method: "PUT", headers, body: JSON.stringify(claimBody(task)) });
    assert.ok(put1.status === 200 || put1.status === 201, await put1.text());
    const q1 = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: task,
        stage: "P4",
        kind: "decision",
        question: "Клиент просит компенсацию за простой. Как поступить?",
        options: [
          { key: "o1", label: "Предложить новую дату" },
          { key: "o2", label: "Передать эксперту" },
        ],
        addressee_b24_id: 501102,
      }),
    });
    assert.equal(q1.status, 201, await q1.text());
    const row = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [task]);
    claimIdAddr = row.rows[0]!.id;

    const task2 = 1096302;
    const put2 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${task2}`, { method: "PUT", headers, body: JSON.stringify(claimBody(task2)) });
    assert.ok(put2.status === 200 || put2.status === 201, await put2.text());
    const q2a = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: task2,
        stage: "P4",
        kind: "decision",
        question: "Вопрос на адресата",
        options: [
          { key: "o1", label: "Да" },
          { key: "o2", label: "Нет" },
        ],
        addressee_b24_id: 501102,
      }),
    });
    assert.equal(q2a.status, 201, await q2a.text());
    claimIdOther = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [task2])).rows[0]!.id;

    const task3 = 1096303;
    const put3 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${task3}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(task3, { stage: "P2" })),
    });
    assert.ok(put3.status === 200 || put3.status === 201, await put3.text());
    claimIdChat = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [task3])).rows[0]!.id;

    const taskClosed = 1096304;
    const put4 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskClosed}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(
        claimBody(taskClosed, { stage: "P7", closed_at: "2026-12-20T12:00:00+03:00", current_agent_code: "coordinator" }),
      ),
    });
    assert.ok(put4.status === 200 || put4.status === 201, await put4.text());
    claimIdClosed = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskClosed])).rows[0]!
      .id;

    const taskEmpty = 1096305;
    const putEmpty = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskEmpty}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskEmpty, { stage: "P1" })),
    });
    assert.ok(putEmpty.status === 200 || putEmpty.status === 201, await putEmpty.text());
    claimIdEmptyHist = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskEmpty]))
      .rows[0]!.id;

    async function login(email: string) {
      const r = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(r.status, 200);
      return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    }
    adminCookie = await login("ork-k3-admin@test.local");
    addrCookie = await login("ork-k3-addr@test.local");
    expertCookie = await login("ork-k3-expert@test.local");

    const seedChat = await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdChat}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: addrCookie },
      body: JSON.stringify({ text: "Сообщение для этапа P2 — одно" }),
    });
    assert.ok(seedChat.status === 200 || seedChat.status === 201, await seedChat.text());
    const seedChat2 = await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdChat}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: addrCookie },
      body: JSON.stringify({ text: "Второе сообщение этапа" }),
    });
    assert.ok(seedChat2.status === 200 || seedChat2.status === 201, await seedChat2.text());

    await pool.end();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function page375(cookie: string) {
    const page = await fx.browser.newPage({
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    return page;
  }

  it("layout: turn, stages, details on 375px", async () => {
    const page = await page375(addrCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdAddr}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 25_000 });
    await page.waitForSelector('[data-testid="ork-stages"]');
    await page.waitForSelector('[data-testid="ork-details"]');
    const turn = await page.locator('[data-testid="ork-turn"]').innerText();
    assert.match(turn, /Ход за вами/);
    assert.match(turn, /Ответьте на вопрос агента/);
    assert.match(turn, /Дальше:/);
    assert.equal(await page.locator('[data-claim-detail-toggle][aria-expanded="true"]').count(), 0);
    const cap = await page.locator(".ork-vstage__item--current .ork-vstage__cap").first().innerText();
    assert.equal(cap.trim(), "сейчас");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.ok(overflow);
    await page.close();
  });

  it("admin sees waiting state and answer-self flow", async () => {
    const page = await page375(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdOther}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 25_000 });
    const turn = await page.locator('[data-testid="ork-turn"]').innerText();
    assert.match(turn, /Ждём:/);
    assert.equal(await page.locator(".ork-aq__radio").count(), 0);
    await page.locator('[data-testid="ork-aq-self"]').click();
    assert.ok((await page.locator(".ork-aq__radio").count()) > 0);
    await page.locator("[data-aq-self-cancel]").click();
    assert.equal(await page.locator(".ork-aq__radio").count(), 0);
    await page.close();
  });

  it("expert without right: no answer buttons", async () => {
    const page = await page375(expertCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdOther}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 25_000 });
    assert.equal(await page.locator("[data-aq-submit]").count(), 0);
    assert.equal(await page.locator('[data-testid="ork-aq-self"]').count(), 0);
    await page.close();
  });

  async function countStageMsgsWithText(page: import("playwright").Page, text: string): Promise<number> {
    return page.evaluate((needle) => {
      let n = 0;
      document.querySelectorAll('[data-testid="ork-stage-chat-msg"]').forEach((el) => {
        if ((el.textContent || "").includes(needle)) n += 1;
      });
      return n;
    }, text);
  }

  it("stage chat shows server messages and send keeps focus in field", async () => {
    const page = await page375(addrCookie);
    await page.addInitScript(() => {
      (window as unknown as { __orkClaimChatPollMs: number }).__orkClaimChatPollMs = 700;
    });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdChat}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat"]', { timeout: 25_000 });
    const chatText = await page.locator('[data-testid="ork-stage-chat"]').innerText();
    assert.match(chatText, /Сообщение для этапа P2/);
    assert.match(chatText, /Второе сообщение этапа/);
    const outgoing = "К3 отправка " + Date.now();
    await page.locator('[data-testid="ork-stage-chat-input"]').fill(outgoing);
    await page.locator('[data-testid="ork-stage-chat-send"]').click();
    await page.waitForSelector(`[data-testid="ork-stage-chat-msg"]:has-text("${outgoing}")`, { timeout: 15_000 });
    const msgText = await page.locator(`[data-testid="ork-stage-chat-msg"]:has-text("${outgoing}")`).first().innerText();
    assert.match(msgText, /Вы/);
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="ork-stage-chat-input"]');
        return el === document.activeElement;
      },
      undefined,
      { timeout: 5000 },
    );
    await page.close();
  });

  it("empty stage history: message stays on current stage only", async () => {
    const page = await page375(addrCookie);
    await page.addInitScript(() => {
      (window as unknown as { __orkClaimChatPollMs: number }).__orkClaimChatPollMs = 700;
    });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdEmptyHist}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 25_000 });
    const msg = "empty-hist-" + Date.now();
    await page.locator('[data-testid="ork-stage-chat-input"]').fill(msg);
    await page.locator('[data-testid="ork-stage-chat-send"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-sc-msg-id^="local-"]'), undefined, { timeout: 20_000 });
    await page.waitForTimeout(1800);
    assert.equal(await countStageMsgsWithText(page, msg), 1);
    await page.locator('[data-testid="ork-stage-P2"]').click();
    await page.waitForSelector('[data-testid="ork-stage-P2"][aria-expanded="true"]', { timeout: 15_000 });
    assert.equal(await countStageMsgsWithText(page, msg), 0);
    await page.close();
  });

  it("after send one visible copy per stage and details count matches server", async () => {
    const page = await page375(addrCookie);
    await page.addInitScript(() => {
      (window as unknown as { __orkClaimChatPollMs: number }).__orkClaimChatPollMs = 700;
    });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdChat}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 25_000 });
    const outgoing = "dedupe-k3-" + Date.now();
    await page.locator('[data-testid="ork-stage-chat-input"]').fill(outgoing);
    await page.locator('[data-testid="ork-stage-chat-send"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-sc-msg-id^="local-"]'), undefined, { timeout: 20_000 });
    await page.waitForTimeout(1800);
    assert.equal(await countStageMsgsWithText(page, outgoing), 1);
    await page.waitForTimeout(1800);
    assert.equal(await countStageMsgsWithText(page, outgoing), 1);
    const chatApi = await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdChat}/chat?after_id=0`, {
      headers: { Cookie: addrCookie, Origin: fx.baseUrl },
    });
    const chatJson = (await chatApi.json()) as { messages: unknown[] };
    assert.equal(chatApi.status, 200);
    const sub = await page.locator('[data-testid="ork-detail-chat"] .ork-detail-row__sub').innerText();
    const n = chatJson.messages.length;
    const mod10 = n % 10;
    const mod100 = n % 100;
    const word =
      mod100 >= 11 && mod100 <= 14
        ? "сообщений"
        : mod10 === 1
          ? "сообщение"
          : mod10 >= 2 && mod10 <= 4
            ? "сообщения"
            : "сообщений";
    assert.match(sub, new RegExp(`В общем чате: ${n} ${word}`));
    assert.match(sub, /последним писал человек/i);
    await page.close();
  });

  it("stage chat input focus and selection survive chat poll", async () => {
    const page = await page375(addrCookie);
    await page.addInitScript(() => {
      (window as unknown as { __orkClaimChatPollMs: number }).__orkClaimChatPollMs = 600;
    });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdChat}`, { waitUntil: "networkidle" });
    const input = page.locator('[data-testid="ork-stage-chat-input"]');
    await input.waitFor({ timeout: 25_000 });
    await input.click();
    await input.fill("черновик к3");
    await input.evaluate((el) => el.setSelectionRange(3, 8));
    await page.waitForTimeout(1400);
    let focused = await page.evaluate(
      () => document.activeElement?.getAttribute("data-testid") === "ork-stage-chat-input",
    );
    assert.ok(focused);
    let sel = await input.evaluate((el) => ({ s: el.selectionStart, e: el.selectionEnd }));
    assert.equal(sel.s, 3);
    assert.equal(sel.e, 8);
    const bump = await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdChat}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: addrCookie },
      body: JSON.stringify({ text: "poll bump " + Date.now() }),
    });
    assert.ok(bump.status === 200 || bump.status === 201, await bump.text());
    await page.waitForTimeout(1400);
    focused = await page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "ork-stage-chat-input");
    assert.ok(focused);
    sel = await input.evaluate((el) => ({ s: el.selectionStart, e: el.selectionEnd, v: el.value }));
    assert.equal(sel.v, "черновик к3");
    assert.equal(sel.s, 3);
    assert.equal(sel.e, 8);
    await page.close();
  });

  it("closed claim: user can expand a stage; Escape closes open step", async () => {
    const page = await page375(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdClosed}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stages"]', { timeout: 25_000 });
    const closingCap = page.locator('.ork-vstage__item:has([data-testid="ork-stage-P7"]) .ork-vstage__cap');
    assert.equal(await closingCap.count(), 0);
    const btn = page.locator('[data-testid="ork-stage-P1"]');
    await btn.click();
    await page.waitForSelector('[data-testid="ork-stage-P1"][aria-expanded="true"]');
    await btn.focus();
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="ork-stage-P1"][aria-expanded="false"]');
    await page.close();
  });

  it("chat link in details", async () => {
    const page = await page375(addrCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdAddr}`, { waitUntil: "networkidle" });
    const href = await page.locator('[data-testid="ork-detail-chat"]').getAttribute("href");
    assert.match(href ?? "", new RegExp(`/ork/chats\\?claim=${claimIdAddr}`));
    await page.close();
  });

  it("screenshots turn and stages 375 light/dark", async () => {
    for (const theme of ["light", "dark"] as const) {
      const page = await page375(addrCookie);
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdAddr}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 25_000 });
      await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${ART}/ork-k3-turn-375-${theme}.png`, fullPage: true });
      await page.screenshot({ path: `${ART}/ork-k3-stages-375-${theme}.png`, fullPage: false });
      await page.close();
    }
  });
});