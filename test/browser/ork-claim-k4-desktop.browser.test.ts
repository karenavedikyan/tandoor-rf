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
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
    ...over,
  };
}

type Rect = { left: number; right: number; width: number; height: number };

async function rects(page: Page, selectors: string[]): Promise<(Rect | null)[]> {
  return page.evaluate((sels) => {
    return sels.map((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width, height: r.height };
    });
  }, selectors);
}

function assertClose(a: number, b: number, label: string, tol = 1) {
  assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} vs ${b} (tol ${tol})`);
}

function rectsOverlap(a: Rect, b: Rect) {
  return !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
}

async function assertDetailTilesContained(page: Page) {
  const errors = await page.locator('[data-testid="ork-details"]').evaluate((root) => {
    const out: string[] = [];
    const tiles = [...root.querySelectorAll(".ork-dtile")];
    for (let t = 0; t < tiles.length; t += 1) {
      const tile = tiles[t]!;
      const tr = tile.getBoundingClientRect();
      const parts = [...tile.querySelectorAll(".ork-dtile__icon-wrap, .ork-dtile__chev, .ork-dtile__title, .ork-dtile__sub")];
      for (let i = 0; i < parts.length; i += 1) {
        const ri = parts[i]!.getBoundingClientRect();
        const cls = parts[i]!.className;
        if (ri.left < tr.left - 1 || ri.right > tr.right + 1 || ri.top < tr.top - 1 || ri.bottom > tr.bottom + 1) {
          out.push("outside:" + t + ":" + cls);
        }
        for (let j = i + 1; j < parts.length; j += 1) {
          const rj = parts[j]!.getBoundingClientRect();
          const overlap =
            !(ri.right <= rj.left + 0.5 || ri.left >= rj.right - 0.5 || ri.bottom <= rj.top + 0.5 || ri.top >= rj.bottom - 0.5);
          if (overlap) out.push("overlap:" + t + ":" + cls + ":" + parts[j]!.className);
        }
      }
    }
    return out;
  });
  assert.deepEqual(errors, []);
}

describe("ORK claim card K4 desktop", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let addrCookie = "";
  let expertCookie = "";
  let claimIdAddr = "";
  let claimIdShot2a = "";
  let claimIdOther = "";
  let claimIdClosed = "";
  let claimIdExpert = "";
  let claimIdDraft = "";
  let claimIdChat = "";
  let claimIdP1 = "";
  let expertUserId = "";

  before(async () => {
    mkdirSync(ART, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-k4-desktop",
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
      email: "ork-k4-admin@test.local",
      password: fx.password,
      fullName: "Админ К4",
      role: "admin",
    });
    const addr = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k4-addr@test.local",
      password: fx.password,
      fullName: "Адресат К4",
      role: "manager",
    });
    const expert = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k4-expert@test.local",
      password: fx.password,
      fullName: "Корниенко Екатерина",
      role: "manager",
    });
    expertUserId = expert.id;
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_head',501201,TRUE) ON CONFLICT DO NOTHING`,
      [admin.id],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_executor',501202,TRUE) ON CONFLICT DO NOTHING`,
      [addr.id],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories)
       VALUES ($1::uuid,'project_expert',501203,TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', expert_categories=ARRAY['VH']::text[], active=TRUE`,
      [expert.id],
    );
    await pool.query(`UPDATE users SET b24_user_id = 501202 WHERE id = $1::uuid`, [addr.id]);
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const taskShot = 1096400;
    const putShot = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskShot}`, { method: "PUT", headers, body: JSON.stringify(claimBody(taskShot)) });
    assert.ok(putShot.status === 200 || putShot.status === 201, await putShot.text());
    await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: taskShot,
        stage: "P4",
        kind: "decision",
        question: "Клиент просит компенсацию за простой 4 часа. Нормы компенсации за простой в базе нет. Как поступить?",
        options: [
          { key: "o1", label: "Предложить новую дату" },
          { key: "o2", label: "Передать эксперту" },
        ],
        addressee_b24_id: 501202,
      }),
    });
    claimIdShot2a = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskShot])).rows[0]!.id;

    const task = 1096401;
    const put1 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${task}`, { method: "PUT", headers, body: JSON.stringify(claimBody(task)) });
    assert.ok(put1.status === 200 || put1.status === 201, await put1.text());
    const q1 = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: task,
        stage: "P4",
        kind: "decision",
        question: "Клиент просит компенсацию за простой 4 часа. Нормы компенсации за простой в базе нет. Как поступить?",
        options: [
          { key: "o1", label: "Предложить новую дату" },
          { key: "o2", label: "Передать эксперту" },
        ],
        addressee_b24_id: 501202,
      }),
    });
    assert.equal(q1.status, 201, await q1.text());
    claimIdAddr = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [task])).rows[0]!.id;

    const task2 = 1096402;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${task2}`, { method: "PUT", headers, body: JSON.stringify(claimBody(task2)) });
    const q2 = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: task2,
        stage: "P4",
        kind: "decision",
        question: "Вопрос на адресата",
        options: [{ key: "o1", label: "Да" }, { key: "o2", label: "Нет" }],
        addressee_b24_id: 501202,
      }),
    });
    assert.equal(q2.status, 201, await q2.text());
    claimIdOther = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [task2])).rows[0]!.id;

    const taskClosed = 1096403;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskClosed}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(
        claimBody(taskClosed, {
          stage: "P7",
          closed_at: "2026-12-08T12:00:00+03:00",
          fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена", decision_label: "Замена сердцевины замка со склада, деталь возвращена" },
        }),
      ),
    });
    claimIdClosed = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskClosed])).rows[0]!.id;

    const taskExpert = 1096404;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskExpert}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskExpert, { stage: "P6" })),
    });
    claimIdExpert = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskExpert])).rows[0]!.id;
    await pool.query(
      `INSERT INTO ork_claim_expert_requests (claim_id, expert_user_id, requested_by_user_id, question_text, requested_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz)`,
      [claimIdExpert, expert.id, admin.id, "Ответить по запросу ОРК по контролю сроков.", "2026-12-12T09:10:00+03:00"],
    );

    const taskDraft = 1096405;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskDraft}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(
        claimBody(taskDraft, {
          stage: "F1",
          category: "VH",
          amount_estimate: 54000,
          drafts: [{ kind: "client_reply", text: "Напоминаем: по рекламации на 54 000 ₽ ответ ожидался 10.12. Просим подтвердить сумму возмещения." }],
        }),
      ),
    });
    claimIdDraft = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskDraft])).rows[0]!.id;

    const taskChat = 1096406;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskChat}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskChat, { stage: "P2" })),
    });
    claimIdChat = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskChat])).rows[0]!.id;

    const taskP1 = 1096407;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskP1}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(
        claimBody(taskP1, {
          stage: "P1",
          fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена", client_contact: "k4@local" },
        }),
      ),
    });
    claimIdP1 = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskP1])).rows[0]!.id;

    async function login(email: string) {
      const r = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(r.status, 200);
      return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    }
    adminCookie = await login("ork-k4-admin@test.local");
    addrCookie = await login("ork-k4-addr@test.local");
    expertCookie = await login("ork-k4-expert@test.local");
    const seedChat = await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdChat}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: addrCookie },
      body: JSON.stringify({ text: "Сообщение для этапа P2" }),
    });
    assert.ok(seedChat.status === 200 || seedChat.status === 201, await seedChat.text());
    await pool.end();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function desktopPage(cookie: string, width = 1366) {
    const page = await fx.browser.newPage({
      viewport: { width, height: 900 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    return page;
  }

  it("2a: addressee question summary and action card", async () => {
    const page = await desktopPage(addrCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdAddr}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    assert.equal(await page.locator('[data-testid="ork-turn"]').count(), 0);
    const who = await page.locator('[data-testid="ork-sum-who"]').innerText();
    assert.match(who, /Кого ждём/i);
    assert.match(who, /Вас/);
    const what = await page.locator('[data-testid="ork-sum-what"]').innerText();
    assert.match(what, /Что нужно сделать/i);
    assert.match(what, /Ответьте на вопрос агента/);
    const next = await page.locator('[data-testid="ork-sum-next"]').innerText();
    assert.match(next, /Агент получит ответ и продолжит этап/);
    assert.match(next, /Затем:/);
    await page.waitForSelector('[data-testid="ork-act"]');
    assert.match(await page.locator('[data-testid="ork-act"]').innerText(), /Ваше действие/);
    await page.locator('[data-aq-choice="o1"]').click();
    await page.locator("[data-aq-submit]").click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="ork-act"]'), undefined, { timeout: 20_000 });
    assert.equal(await page.locator('[data-testid="ork-act"]').count(), 0);
    assert.match(await page.locator('[data-testid="ork-sum-who"]').innerText(), /Агента/);
    assert.ok(await page.locator(".ork-k4-cards--single").count() >= 1);
    await page.close();
  });

  it("2b: waiting on other employee", async () => {
    const page = await desktopPage(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdOther}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    assert.match(await page.locator('[data-testid="ork-sum-who"]').innerText(), /Адресат К4|Кого ждём/);
    assert.match(await page.locator('[data-testid="ork-sum-what"]').innerText(), /Чего ждём/i);
    assert.match(await page.locator('[data-testid="ork-sum-what"]').innerText(), /Нужно ответить на вопрос агента/);
    assert.match(await page.locator('[data-testid="ork-act"]').innerText(), /Что можно сделать/);
    await page.locator('[data-testid="ork-aq-self"]').click();
    assert.ok((await page.locator(".ork-aq__radio").count()) > 0);
    await page.locator("[data-aq-self-cancel]").click();
    await page.close();
  });

  it("2c: expert wait — single stage card", async () => {
    const page = await desktopPage(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdExpert}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    assert.match(await page.locator('[data-testid="ork-sum-who"]').innerText(), /Корниенко Екатерина/);
    assert.match(await page.locator('[data-testid="ork-sum-what"]').innerText(), /Эксперт/i);
    assert.equal(await page.locator('[data-testid="ork-act"]').count(), 0);
    assert.equal(await page.locator(".ork-k4-cards--single").count(), 1);
    await page.close();
  });

  it("2d: closed claim", async () => {
    const page = await desktopPage(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdClosed}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    assert.match(await page.locator('[data-testid="ork-sum-who"]').innerText(), /Рекламация закрыта/);
    assert.match(await page.locator('[data-testid="ork-sum-what"]').innerText(), /Итог/i);
    assert.match(await page.locator('[data-testid="ork-sum-next"]').innerText(), /Работа по рекламации завершена/);
    const pressed = page.locator('[data-testid="ork-stage-P7"][aria-pressed="true"]');
    assert.equal(await pressed.count(), 1);
    assert.equal(await page.locator('[data-testid="ork-act"]').count(), 0);
    await page.close();
  });

  it("2e: pending draft action buttons in left card", async () => {
    const page = await desktopPage(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdDraft}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-act"]', { timeout: 25_000 });
    const act = await page.locator('[data-testid="ork-act"]').innerText();
    assert.match(act, /Ваше действие|Согласовать|Править/);
    await page.locator('[data-draft-edit-place="need"], [data-draft-edit]').first().click();
    await page.waitForSelector("#ork-draft-edit-text");
    await page.locator("[data-draft-cancel-edit]").click();
    await page.close();
  });

  it("3: row alignment and equal cards at 1366", async () => {
    const page = await desktopPage(addrCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdAddr}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    const [sum, stages, cards, details] = await rects(page, [
      '[data-testid="ork-sum"]',
      '[data-testid="ork-stages"]',
      ".ork-k4-cards",
      '[data-testid="ork-details"]',
    ]);
    assert.ok(sum && stages && cards && details);
    assertClose(sum!.left, stages!.left, "sum/stages left");
    assertClose(sum!.right, stages!.right, "sum/stages right");
    assertClose(stages!.left, cards!.left, "stages/cards left");
    assertClose(stages!.right, cards!.right, "stages/cards right");
    assertClose(cards!.left, details!.left, "cards/details left");
    assertClose(cards!.right, details!.right, "cards/details right");
    const act = await page.locator('[data-testid="ork-act"]').count();
    if (act > 0) {
      const [left, right] = await rects(page, ['[data-testid="ork-act"]', '[data-testid="ork-stage-card"]']);
      assert.ok(left && right);
      assertClose(left!.width, right!.width, "card widths");
      assertClose(left!.height, right!.height, "card heights", 2);
      const whatCell = await rects(page, ['[data-testid="ork-sum-what"]']);
      const gapMid = cards!.left + cards!.width / 2;
      if (whatCell[0]) assertClose(whatCell[0]!.right, gapMid, "sum col2 right over card gap", 8);
    }
    await page.close();
  });

  it("5: stage more strip and detail tiles rows", async () => {
    const page = await desktopPage(adminCookie);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdOther}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-card"]', { timeout: 25_000 });
    await page.locator('[data-stage-more]').first().click();
    await page.waitForSelector('[data-testid="ork-stage-more"]');
    const tiles = await page.locator(".ork-dtile").count();
    assert.ok(tiles >= 7);
    const rows = await page.locator(".ork-dtiles__row").count();
    if (tiles >= 8) {
      assert.equal(rows, 2);
      const top = await page.locator(".ork-dtiles__row").first().locator(".ork-dtile").count();
      const bottom = await page.locator(".ork-dtiles__row").nth(1).locator(".ork-dtile").count();
      assert.equal(top, Math.ceil(tiles / 2));
      assert.equal(bottom, Math.floor(tiles / 2));
    } else {
      assert.equal(rows, 1);
      assert.equal(await page.locator(".ork-dtiles__row").first().locator(".ork-dtile").count(), tiles);
    }
    await page.locator('[data-stage-more-close]').click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="ork-stage-more"]'));
    await page.close();
  });

  it("6: resize preserves draft and stage selection", async () => {
    const page = await desktopPage(addrCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdChat}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 25_000 });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 20_000 });
    await page.locator('[data-testid="ork-stage-chat-input"]').fill("resize-draft-k4");
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 15_000 });
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 15_000 });
    assert.ok((await page.locator('[data-testid="ork-stages"] [aria-pressed="true"]').count()) >= 1);
    assert.equal(await page.locator('[data-testid="ork-stage-chat-input"]').inputValue(), "resize-draft-k4");
    await page.close();
  });

  it("4/6: enter sends stage chat; list scroll cap", async () => {
    const page = await desktopPage(addrCookie);
    await page.addInitScript(() => {
      (window as unknown as { __orkClaimChatPollMs: number }).__orkClaimChatPollMs = 800;
    });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdChat}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 25_000 });
    const outgoing = "k4-enter-" + Date.now();
    await page.locator('[data-testid="ork-stage-chat-input"]').fill(outgoing);
  await page.locator('[data-testid="ork-stage-chat-input"]').press("Enter");
    await page.waitForSelector(`[data-testid="ork-stage-chat-msg"]:has-text("${outgoing}")`, { timeout: 15_000 });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    for (let i = 0; i < 12; i += 1) {
      await fetch(`${fx.baseUrl}/api/ork/claims/${claimIdChat}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: addrCookie },
        body: JSON.stringify({ text: `bulk-${i}-${Date.now()}` }),
      });
    }
    await pool.end();
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 25_000 });
    const cardH = await page.locator('[data-testid="ork-stage-card"]').evaluate((el) => el.getBoundingClientRect().height);
    assert.ok(cardH <= 704, `stage card height ${cardH}`);
    const list = page.locator(".ork-sc-list-wrap");
    const scrollable = await list.evaluate((el) => el.scrollHeight > el.clientHeight + 4);
    assert.ok(scrollable);
    const lastVisible = await page.locator('[data-testid="ork-stage-chat-msg"]').last().isVisible();
    assert.ok(lastVisible);
    await page.close();
  });

  it("7: detail tiles containment, focus, classification label", async () => {
    for (const w of [1100, 1366, 1920] as const) {
      const page = await desktopPage(adminCookie, w);
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdOther}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-details"] .ork-dtile', { timeout: 25_000 });
      await assertDetailTilesContained(page);
      if (w === 1100) {
        const label = await page.locator('[data-testid="ork-stage-P2"] .ork-hstage__label').innerText();
        assert.match(label.replace(/\s+/g, " "), /Классификация/);
        assert.ok(!/Классификаци\s*\n\s*я/.test(label), `broken label: ${JSON.stringify(label)}`);
        assert.ok(!/Классификаци\s*\/\s*я/.test(label), `broken label: ${JSON.stringify(label)}`);
      }
      await page.close();
    }
    const page = await desktopPage(adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdOther}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-claim-detail-toggle="timeline"]', { timeout: 20_000 });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector('[data-claim-detail-toggle="timeline"][aria-expanded="true"]');
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-claim-detail-toggle") === "timeline",
      undefined,
      { timeout: 5000 },
    );
    await page.locator('[data-claim-detail-collapse="timeline"]').click();
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-claim-detail-toggle") === "timeline",
      undefined,
      { timeout: 5000 },
    );
    await page.close();
  });

  it("7b: intake-style checks at 1366 desktop", async () => {
    const page = await desktopPage(adminCookie, 1366);
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP1}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
    await page.waitForSelector('[data-testid="ork-detail-intake"] .ork-detail-row__title', { timeout: 15_000 });
    assert.equal(await page.locator('[data-claim-detail-toggle][aria-expanded="true"]').count(), 0);
    await page.locator('[data-testid="ork-stage-P1"]').click();
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-stage-code") === "P1", undefined, {
      timeout: 5000,
    });
    const more = page.locator('[data-stage-more]').first();
    if ((await more.count()) > 0) {
      await more.click();
      await page.waitForSelector('[data-testid="ork-stage-more"]', { timeout: 15_000 });
      await page.waitForFunction(
        () => document.activeElement?.getAttribute("data-stage-more") != null,
        undefined,
        { timeout: 5000 },
      );
    }
    await page.close();
  });

  it("8: no horizontal scroll on key widths", async () => {
    for (const w of [1099, 1100, 1366, 1920] as const) {
      const page = await desktopPage(addrCookie, w);
      const errs: string[] = [];
      page.on("pageerror", (e) => errs.push(String(e)));
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdShot2a}`, { waitUntil: "networkidle" });
      await page.waitForSelector(w >= 1100 ? '[data-testid="ork-sum"]' : '[data-testid="ork-turn"]', { timeout: 25_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
      assert.ok(overflow, `overflow at ${w}px`);
      assert.equal(errs.length, 0, `console errors at ${w}: ${errs.join("; ")}`);
      await page.close();
    }
  });

  it("screenshots 2a–2d and widths", async () => {
    const shots: Array<{ id: string; claimId: string; cookie: string }> = [
      { id: "2a", claimId: claimIdShot2a, cookie: addrCookie },
      { id: "2b", claimId: claimIdOther, cookie: adminCookie },
      { id: "2c", claimId: claimIdExpert, cookie: adminCookie },
      { id: "2d", claimId: claimIdClosed, cookie: adminCookie },
    ];
    for (const theme of ["light", "dark"] as const) {
      for (const s of shots) {
        const page = await desktopPage(s.cookie, 1366);
        await page.goto(`${fx.baseUrl}/ork/claims/${s.claimId}`, { waitUntil: "networkidle" });
        await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${ART}/ork-k4-${s.id}-1366-${theme}.png`, fullPage: true });
        await page.close();
      }
    }
    for (const w of [1100, 1920] as const) {
      const page = await desktopPage(addrCookie, w);
      await page.goto(`${fx.baseUrl}/ork/claims/${claimIdShot2a}`, { waitUntil: "networkidle" });
      await page.waitForSelector('[data-testid="ork-sum"]', { timeout: 25_000 });
      await page.screenshot({ path: `${ART}/ork-k4-2a-${w}-light.png`, fullPage: false });
      await page.close();
    }
  });
});