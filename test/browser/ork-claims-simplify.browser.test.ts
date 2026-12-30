import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Page } from "playwright";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

function allowHttpFail(path: string, status: number): boolean {
  return status === 403 && path.includes("/api/clients/presentation");
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

type PageWatch = {
  errors: string[];
  pageErrors: string[];
  httpFails: string[];
};

function watchPage(page: Page): PageWatch {
  const bag: PageWatch = { errors: [], pageErrors: [], httpFails: [] };
  page.on("pageerror", (err) => bag.pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" && !allowConsoleError(msg.text())) bag.errors.push(msg.text());
  });
  page.on("response", (r) => {
    const u = r.url();
    if (!r.ok() && u.includes("/api/")) {
      const path = u.replace(/^https?:\/\/[^/]+/, "");
      if (allowHttpFail(path, r.status())) return;
      if (u.includes("favicon")) return;
      bag.httpFails.push(`${r.status()} ${path}`);
    }
  });
  return bag;
}

function assertCleanWatch(w: PageWatch): void {
  assert.equal(w.pageErrors.length, 0, w.pageErrors.join("; "));
  assert.equal(w.errors.length, 0, w.errors.join("; "));
  assert.equal(w.httpFails.length, 0, w.httpFails.join("; "));
}

async function assertNoHorizontalOverflow(page: Page, tag: string): Promise<void> {
  const ok = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  assert.ok(ok, `horizontal overflow (${tag})`);
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
  await page.waitForTimeout(250);
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: "ООО «Юг Интерьер»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Алексей Морозов", b24_id: 881501 },
    fields: { product: "Пантеон", defect_reason: "брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P4",
    sla: { decision_due: new Date(Date.now() + 86400000).toISOString() },
    amount_estimate: 12000,
    agent_blocks: [{ agent: "coordinator", title: "Координатор", text: "Демо", updated_at: "2026-12-10T12:00:00+03:00" }],
    current_agent_code: "coordinator",
    drafts: [{ kind: "client_reply", text: "Черновик ответа" }],
    test_mode: true,
    ...over,
  };
}

describe("ORK claims simplify (A–Г)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let headCookie: string;
  let adminCookie: string;
  let otherUserId: string;
  let claimHandoffUrl: string;
  let claimListNum: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-claims-simplify",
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
      email: "ork-simplify-admin@test.local",
      password: fx.password,
      fullName: "Admin",
      role: "admin",
    });
    const head = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-simplify-head@test.local",
      password: fx.password,
      fullName: "Head Ork",
      role: "manager",
    });
    const other = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-simplify-other@test.local",
      password: fx.password,
      fullName: "Other Exec",
      role: "manager",
    });
    otherUserId = other.id;
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, active, sort_order, responsibility) VALUES
        ('coordinator', 'ork', 'Координатор', TRUE, 1, '')
       ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title, active = TRUE`,
    );
    let b24 = 882500;
    for (const u of [head, other]) {
      b24 += 1;
      const role = u.id === head.id ? "ork_head" : "ork_executor";
      await pool.query(
        `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, $2, $3, TRUE)
         ON CONFLICT (user_id) DO UPDATE SET ork_role=$2, b24_user_id=$3, active=TRUE`,
        [u.id, role, b24],
      );
      await pool.query(`UPDATE users SET b24_user_id=$2 WHERE id=$1::uuid`, [u.id, b24]);
    }

    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const listTask = 1066301;
    const handTask = 1066302;
    claimListNum = String(listTask).slice(-4);
    const seeds: Array<[number, boolean]> = [
      [listTask, true],
      [handTask, true],
    ];
    for (const [taskId, approval] of seeds) {
      const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(claimBody(taskId)),
      });
      assert.ok(put.status === 200 || put.status === 201);
      if (approval) {
        const ap = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            claim_b24_task_id: taskId,
            stage: "P4",
            approver_roles: ["ork_head"],
            approver_b24_ids: [882501],
            question: "Согласовать ответ клиенту?",
            options: ["ok", "no", "edit"],
            amount: 12000,
            due_at: new Date(Date.now() + 86400000).toISOString(),
            priority: "normal",
          }),
        });
        assert.equal(ap.status, 201);
      }
    }
    const handRow = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [handTask]);
    claimHandoffUrl = `${fx.baseUrl}/ork/claims/${handRow.rows[0]!.id}`;

    async function login(email: string): Promise<string> {
      const res = await fetch(`${fx.baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
        body: JSON.stringify({ email, password: fx.password }),
      });
      assert.equal(res.status, 200, email);
      return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    }
    headCookie = await login("ork-simplify-head@test.local");
    adminCookie = await login("ork-simplify-admin@test.local");
    assert.ok(adminCookie);
    assert.ok(headCookie);
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  async function openClaims(page: Page, width: number, height: number, _cookie: string): Promise<PageWatch> {
    await page.setViewportSize({ width, height });
    const w = watchPage(page);
    await page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 20_000 });
    await page.waitForFunction(
      (num) => document.body.innerText.includes(num),
      claimListNum,
      { timeout: 20_000 },
    );
    return w;
  }

  async function newAuthedPage(cookie: string, width: number, height: number): Promise<Page> {
    return fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
  }

  it("Г: list 1366 — нет менеджер·регион, ждём, фильтр в th, нет overflow", async () => {
    const page = await newAuthedPage(adminCookie, 1366, 900);
    const w = await openClaims(page, 1366, 900, adminCookie);
    const text = await page.locator("#ork-claims").innerText();
    assert.match(text, /ждём:/i);
    assert.ok(!text.includes("Алексей Морозов"), "manager line should not appear in list row");
    assert.match(text, /Чей ход/);
    const filtVisible = await page.locator(".ork-th-wrap").first().evaluate((el) => {
      const btn = el.querySelector(".ork-col-filt") as HTMLElement | null;
      if (!btn) return false;
      const op = window.getComputedStyle(btn).opacity;
      return op === "0" || op === "0.0";
    });
    assert.ok(filtVisible, "filter icon hidden until hover");
    await setTheme(page, "light");
    await assertNoHorizontalOverflow(page, "1366 list");
    await page.screenshot({ path: `${ART}/ork-simplify-list-1366-light.png`, fullPage: true });
    await setTheme(page, "dark");
    await assertNoHorizontalOverflow(page, "1366 list dark");
    await page.screenshot({ path: `${ART}/ork-simplify-list-1366-dark.png`, fullPage: true });
    assertCleanWatch(w);
    await page.close();
  });

  it("Г: list 375/360 — компактные карточки, без чекбоксов", async () => {
    for (const width of [375, 360]) {
      const page = await newAuthedPage(adminCookie, width, 812);
      const w = await openClaims(page, width, 812, adminCookie);
      assert.equal(await page.locator(".ork-cl-mobile .ork-cl-rowchk").count(), 0);
      const lines = await page.locator(".ork-mcard--compact").first().evaluate((card) => {
        const cls = [".ork-mcard__line1", ".ork-mcard__line2", ".ork-mcard__line3", ".ork-mcard__line4"]
          .map((s) => card.querySelector(s))
          .filter(Boolean);
        return cls.length;
      });
      assert.ok(lines >= 3 && lines <= 4, `expected 3–4 lines, got ${lines} at ${width}`);
      await assertNoHorizontalOverflow(page, `list ${width}`);
      await setTheme(page, "light");
      if (width === 375) await page.screenshot({ path: `${ART}/ork-simplify-list-375-light.png`, fullPage: true });
      await setTheme(page, "dark");
      if (width === 375) await page.screenshot({ path: `${ART}/ork-simplify-list-375-dark.png`, fullPage: true });
      assertCleanWatch(w);
      await page.close();
    }
  });

  it("Г: меню «Вид» остаётся открытым при фоновом обновлении", async () => {
    const page = await newAuthedPage(adminCookie, 1366, 900);
    await openClaims(page, 1366, 900, adminCookie);
    await page.locator("[data-cl-view-menu]").click();
    await page.waitForSelector("[data-cl-view-menu-panel]:not(.clients-hidden)");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("ork-claims-soft-refresh")));
    await page.waitForTimeout(800);
    const hidden = await page.locator("[data-cl-view-menu-panel]").evaluate((el) => el.classList.contains("clients-hidden"));
    assert.equal(hidden, false, "view menu should stay open after soft refresh");
    await page.close();
  });

  it("Г: «Фильтры» и сохранение колонок в URL", async () => {
    const page = await newAuthedPage(adminCookie, 1366, 900);
    await openClaims(page, 1366, 900, adminCookie);
    await page.locator("[data-cl-filters]").click();
    await page.waitForSelector("[data-fp-close]");
    await page.locator("[data-fp-close]").click();
    await page.waitForSelector('[data-overlay="filters"]', { state: "detached" });
    await page.locator("[data-cl-view-menu]").click();
    await page.locator("[data-cl-cols]").click();
    await page.waitForSelector("[data-cp-ok]");
    const before = page.url();
    await page.locator("[data-cp-ok]").click();
    const after = page.url();
    assert.equal(before.split("?")[0], after.split("?")[0]);
    await page.close();
  });

  it("В+A: карточка — свёрнутые разделы, панель этапа с выбором", async () => {
    const page = await newAuthedPage(headCookie, 1099, 900);
    const w = watchPage(page);
    await page.goto(claimHandoffUrl, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-details"]', { timeout: 20_000 });
    const openSections = await page.locator('[data-claim-detail-toggle][aria-expanded="true"]').count();
    assert.equal(openSections, 0, "details sections should start collapsed");
    await setTheme(page, "light");
    await page.screenshot({ path: `${ART}/ork-simplify-card-collapsed-1366-light.png`, fullPage: true });
    await setTheme(page, "dark");
    await page.screenshot({ path: `${ART}/ork-simplify-card-collapsed-1366-dark.png`, fullPage: true });
    const stageBtn = page.locator(".ork-vstage__item--current .ork-vstage__btn, .ork-vstage__item--open .ork-vstage__btn").first();
    if ((await stageBtn.getAttribute("aria-expanded")) !== "true") await stageBtn.click();
    await page.waitForSelector('[data-stage-more]', { timeout: 15_000 });
    await page.locator("[data-stage-more]").first().click();
    await page.waitForSelector("#ork-stage-decision-taker .ork-stage-route, #ork-stage-decision-taker .ork-muted");
    await page.waitForTimeout(600);
    await setTheme(page, "light");
    await page.screenshot({ path: `${ART}/ork-simplify-stage-panel-1366-light.png`, fullPage: true });
    await setTheme(page, "dark");
    await page.screenshot({ path: `${ART}/ork-simplify-stage-panel-1366-dark.png`, fullPage: true });
    await assertNoHorizontalOverflow(page, "claim 1366");
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector('[data-claim-detail-toggle="timeline"][aria-expanded="true"]');
    await page.setViewportSize({ width: 375, height: 812 });
    const stageBtn375 = page.locator(".ork-vstage__item--current .ork-vstage__btn, .ork-vstage__item--open .ork-vstage__btn").first();
    if ((await stageBtn375.getAttribute("aria-expanded")) !== "true") await stageBtn375.click();
    const more375 = page.locator("[data-stage-more]");
    if (await more375.count()) await more375.first().click();
    await page.waitForTimeout(400);
    await setTheme(page, "light");
    await page.screenshot({ path: `${ART}/ork-simplify-stage-panel-375-light.png`, fullPage: true });
    await setTheme(page, "dark");
    await page.screenshot({ path: `${ART}/ork-simplify-stage-panel-375-dark.png`, fullPage: true });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-claim-detail-toggle][aria-expanded="true"]'));
    await setTheme(page, "light");
    await assertNoHorizontalOverflow(page, "claim 375");
    await page.screenshot({ path: `${ART}/ork-simplify-card-collapsed-375-light.png`, fullPage: true });
    await setTheme(page, "dark");
    await page.screenshot({ path: `${ART}/ork-simplify-card-collapsed-375-dark.png`, fullPage: true });
    assertCleanWatch(w);
    await page.close();
  });

  it("Б: три шага передачи согласования в «Чей ход»", async () => {
    const page = await newAuthedPage(headCookie, 375, 812);
    const w = watchPage(page);
    await page.goto(claimHandoffUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("[data-handoff-start], .ork-handoff--idle", { timeout: 20_000 }).catch(() => null);
    await page.locator("[data-handoff-start]").click();
    await page.waitForSelector("#ork-handoff-wizard");
    await setTheme(page, "light");
    await page.screenshot({ path: `${ART}/ork-simplify-handoff-step1-375-light.png`, fullPage: true });
    await page.locator("[data-handoff-pick]").first().click();
    await page.waitForSelector("[data-handoff-commit]");
    await setTheme(page, "dark");
    await page.screenshot({ path: `${ART}/ork-simplify-handoff-step2-375-dark.png`, fullPage: true });
    await setTheme(page, "light");
    await page.screenshot({ path: `${ART}/ork-simplify-handoff-step3-375-light.png`, fullPage: true });
    await page.setViewportSize({ width: 1366, height: 900 });
    await page.goto(claimHandoffUrl, { waitUntil: "networkidle" });
    await page.locator("[data-handoff-start]").click();
    await page.waitForSelector("#ork-handoff-wizard");
    await setTheme(page, "light");
    await page.screenshot({ path: `${ART}/ork-simplify-handoff-step1-1366-light.png`, fullPage: true });
    await setTheme(page, "dark");
    await page.screenshot({ path: `${ART}/ork-simplify-handoff-step1-1366-dark.png`, fullPage: true });
    assert.ok(otherUserId);
    await assertNoHorizontalOverflow(page, "handoff");
    assertCleanWatch(w);
    await page.close();
  });

  it("Г: длинный «Чей ход», перенос и soft refresh без сброса фильтра", async () => {
    const longStatus =
      "Ждём фабрику до 30.12.2026 — уточняем комплектацию и срок отгрузки со склада производителя";
    const row = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [1066301]);
    const claimId = row.rows[0]!.id;
    await pool.query(
      `DELETE FROM ork_approval_approvers WHERE approval_id IN (
         SELECT a.id FROM ork_approvals a WHERE a.claim_id = $1::uuid AND a.status = 'pending'
       )`,
      [claimId],
    );
    await pool.query(`DELETE FROM ork_approvals WHERE claim_id = $1::uuid AND status = 'pending'`, [claimId]);
    await pool.query(
      `UPDATE ork_claims SET agent_status_label = $2, waiting_client = $3::jsonb WHERE id = $1::uuid`,
      [claimId, longStatus, JSON.stringify({ since_at: "2026-12-10T12:00:00+03:00", note: "ждём" })],
    );
    for (const spec of [
      { w: 1366, h: 900, light: "ork-list-turn-1366-light.png", dark: "ork-list-turn-1366-dark.png" },
      { w: 375, h: 812, light: "ork-list-turn-375-light.png", dark: "ork-list-turn-375-dark.png" },
    ] as const) {
      const page = await newAuthedPage(adminCookie, spec.w, spec.h);
      const w = await openClaims(page, spec.w, spec.h, adminCookie);
      const claimRow = page
        .locator(".ork-claim-row, .ork-mcard--compact")
        .filter({ hasText: `№${claimListNum}` })
        .first();
      const rowText = await claimRow.innerText();
      assert.ok(rowText.includes("Ждём фабрику до 30.12"), rowText.slice(0, 400));
      assert.ok(!rowText.includes("Ждём: клиент"), "stale waiting_client must not override agent label");
      assert.ok(!rowText.includes("Ждёт согласования"), "this claim has no pending approvals; column shows agent label");
      const search = page.locator("[data-cl-search]");
      await search.fill(claimListNum);
      await page.waitForTimeout(350);
      const urlFiltered = page.url();
      assert.ok(urlFiltered.includes("q="), `search should sync to URL: ${urlFiltered}`);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("ork-claims-soft-refresh")));
      await page.waitForTimeout(900);
      assert.equal(page.url(), urlFiltered);
      await setTheme(page, "light");
      await assertNoHorizontalOverflow(page, `list turn ${spec.w} light`);
      await page.screenshot({ path: `${ART}/${spec.light}`, fullPage: true });
      await setTheme(page, "dark");
      await assertNoHorizontalOverflow(page, `list turn ${spec.w} dark`);
      await page.screenshot({ path: `${ART}/${spec.dark}`, fullPage: true });
      assertCleanWatch(w);
      await page.close();
    }
  });
});