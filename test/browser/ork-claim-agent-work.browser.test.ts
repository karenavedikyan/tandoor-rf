import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
import { linkUserToEmployee } from "../helpers/access-db-fixtures";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ARTIFACTS = "/opt/cursor/artifacts";
const FIXTURE_ATTACH = "test/browser/.attachments-ork-claim-agent-work";
const CLIENT_GUID = "b2000000-0000-4000-8000-000000009902";
const EMPLOYEE_GUID = "e2000000-0000-4000-8000-000000009902";

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «СтройДом»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Морозов Алексей", b24_id: 501 },
    fields: {
      realization_no: "Р-77",
      realization_date: "2026-12-01",
      appeal_date: "2026-12-10",
      product: "Пантеон",
      qty: 1,
      defect_reason: "Дефект",
      client_requirement: "Замена",
      media: [],
    },
    category: "VH",
    type: "defect",
    stage: "P5",
    test_mode: true,
    current_agent_code: "coordinator",
    drafts: [{ kind: "client_reply", text: "Черновик ответа клиенту." }],
    agent_blocks: [
      {
        agent: "coordinator",
        title: "Координатор",
        task: "Вести претензию",
        status: "working",
        kind: "result",
        text: "В работе. " + "x".repeat(200),
        updated_at: "2026-12-10T09:15:00+03:00",
      },
      {
        agent: "expert",
        title: "Эксперт",
        status: "done",
        kind: "proposal",
        text: "Типовое решение.",
        updated_at: "2026-12-10T08:00:00+03:00",
      },
      {
        agent: "factory_agent",
        title: "Агент фабрики",
        status: "working",
        text: "Ждём фабрику.",
        updated_at: "2026-12-10T07:00:00+03:00",
      },
    ],
    ...over,
  };
}

async function screenshotBlock(page: Page, path: string) {
  const block = page.locator("#ork-claim-agents");
  await block.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await block.screenshot({ path });
}

describe("ORK claim agent work block (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let cookieOrk: string;
  let cookieMgr: string;
  let cookieApprover: string;
  let claimUrl: string;
  let claimId: string;
  let closedUrl: string;
  let archivedUrl: string;
  let orkUserId: string;
  let expertUserId: string;
  let approverUserId: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: FIXTURE_ATTACH,
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
    const ork = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-agent-work-browser@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    orkUserId = ork.id;
    const expert = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "expert-agent-work@test.local",
      password: fx.password,
      fullName: "Эксперт Иванов",
      role: "manager",
    });
    expertUserId = expert.id;
    const mgr = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "mgr-agent-work@test.local",
      password: fx.password,
      fullName: "Менеджер Клиента",
      role: "manager",
    });
    const appr = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "appr-agent-work@test.local",
      password: fx.password,
      fullName: "Согласующий Петров",
      role: "manager",
    });
    approverUserId = appr.id;
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories) VALUES
       ($1::uuid, 'ork_head', 111318, TRUE, '{}'),
       ($2::uuid, 'project_expert', 111319, TRUE, ARRAY['VH']::text[]),
       ($3::uuid, 'client_manager', 501, TRUE, '{}')
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, b24_user_id = EXCLUDED.b24_user_id, active = TRUE`,
      [orkUserId, expertUserId, mgr.id],
    );
    await pool.query(
      `INSERT INTO onec_wholesale_employee_roster (guid_manager, name_manager, raw_json)
       VALUES ($1::uuid, 'Морозов Алексей', '{}'::jsonb) ON CONFLICT DO NOTHING`,
      [EMPLOYEE_GUID],
    );
    await pool.query(
      `INSERT INTO onec_clients (guid_client, name_client, guid_manager, name_manager, source_sha256, manager_roster_state)
       VALUES ($1::uuid, 'ООО «СтройДом»', $2::uuid, 'Морозов Алексей', $3, 'in_wholesale_roster')
       ON CONFLICT (guid_client) DO NOTHING`,
      [CLIENT_GUID, EMPLOYEE_GUID, "0".repeat(64)],
    );
    await pool.query(
      `INSERT INTO onec_v3_legal_entities (guid_client, name_client, inn, type_category, managers, other_fields, last_source_sha256)
       VALUES ($1::uuid, $2, $3, $4::json, $5::json, $6::json, 'synthetic')
       ON CONFLICT (guid_client) DO NOTHING`,
      [
        CLIENT_GUID,
        "ООО «СтройДом»",
        "231234567890",
        JSON.stringify({ nameCategory: "Опт" }),
        JSON.stringify({ guidManager: EMPLOYEE_GUID, nameManager: "Морозов Алексей" }),
        JSON.stringify({}),
      ],
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES
       ('coordinator', 'ork', 'Координатор', TRUE),
       ('expert', 'ork', 'Эксперт', TRUE),
       ('factory_agent', 'ork', 'Агент фабрики', TRUE)
       ON CONFLICT (code) DO NOTHING`,
    );
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const taskId = 1066240;
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskId)),
    });
    assert.ok(put.status === 200 || put.status === 201);
    const row = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [taskId]);
    claimId = row.rows[0]!.id;
    claimUrl = `${fx.baseUrl}/ork/claims/${claimId}`;
    await pool.query(`UPDATE ork_claims SET lk_client_guid = $2::uuid WHERE id = $1::uuid`, [claimId, CLIENT_GUID]);
    await linkUserToEmployee({
      databaseUrl: fx.databaseUrl,
      userId: mgr.id,
      employeeId: EMPLOYEE_GUID,
      confirmedByUserId: orkUserId,
    });
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}/log`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Запросили фото у клиента", agent_code: "coordinator" }),
    });

    await pool.query(
      `INSERT INTO ork_claim_expert_requests (claim_id, expert_user_id, requested_by_user_id, question_text, requested_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'ответить по дефекту ВХ', NOW())`,
      [claimId, expertUserId, orkUserId],
    );

    const ap = await fetch(`${fx.baseUrl}/api/ork/v1/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: taskId,
        stage: "P5",
        approver_roles: ["ork_head", "sales_head"],
        approver_b24_ids: [111320, 111318],
        question: "Согласовать замену?",
        options: ["ok", "no", "edit"],
        due_at: "2026-12-10T18:00:00+03:00",
        priority: "normal",
      }),
    });
    const apText = await ap.text();
    assert.equal(ap.status, 201, apText);
    const apBody = JSON.parse(apText) as { approval_id: string };
    await pool.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [apBody.approval_id, approverUserId],
    );
    await pool.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid, decision = 'ok' WHERE approval_id = $1 AND approver_slot = 2`,
      [apBody.approval_id, orkUserId],
    );

    const closedId = 1066241;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${closedId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(closedId, { closed_at: "2026-12-11T10:00:00+03:00", current_agent_code: "coordinator" })),
    });
    const closedRow = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [closedId]);
    closedUrl = `${fx.baseUrl}/ork/claims/${closedRow.rows[0]!.id}`;

    const archId = 1066242;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${archId}`, { method: "PUT", headers, body: JSON.stringify(claimBody(archId)) });
    const archRow = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [archId]);
    const archClaimId = archRow.rows[0]!.id;
    archivedUrl = `${fx.baseUrl}/ork/claims/${archClaimId}`;
    const loginOrk = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-agent-work-browser@test.local", password: fx.password }),
    });
    cookieOrk = loginOrk.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const loginMgr = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "mgr-agent-work@test.local", password: fx.password }),
    });
    cookieMgr = loginMgr.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const loginAppr = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "appr-agent-work@test.local", password: fx.password }),
    });
    cookieApprover = loginAppr.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    await pool.query(
      `UPDATE ork_claims SET archived_at = NOW(), archive_reason = 'тест' WHERE id = $1::uuid`,
      [archClaimId],
    );
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  async function openPage(cookie: string, width: number, theme: "light" | "dark") {
    const page = await fx.browser.newPage({ viewport: { width, height: 900 }, extraHTTPHeaders: { Cookie: cookie } });
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    return {
      page,
      errors,
      async assertClean() {
        assert.equal(errors.filter((e) => !/favicon|403.*presentation/i.test(e)).length, 0, errors.join("; "));
      },
    };
  }

  async function assertNeedLineLayout(page: import("playwright").Page) {
    const need = page.locator(".ork-agent-work-row__need").first();
    await need.waitFor();
    const metrics = await need.evaluate((el) => {
      const text = el.querySelector(".ork-agent-work-row__need-text");
      const textEl = text || el;
      const style = window.getComputedStyle(textEl);
      const lh = parseFloat(style.lineHeight) || 20;
      const h = textEl.getBoundingClientRect().height;
      const textLen = (textEl.textContent || "").length;
      return {
        lines: h / lh,
        textLen,
        clipped: textEl.scrollWidth > textEl.clientWidth + 1,
        html: textEl.innerHTML,
      };
    });
    assert.ok(metrics.textLen <= 80, `need text length ${metrics.textLen}`);
    assert.ok(metrics.lines <= 3.05, `need uses ${metrics.lines} lines`);
    assert.ok(!metrics.clipped, "need text clipped horizontally");
    assert.doesNotMatch(metrics.html, />\s+,/);
  }

  it("375px dark: block screenshot and waiting needs", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 375, "dark");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    const coord = page.locator('.ork-agent-work-row[data-agent-code="coordinator"]');
    const coordText = await coord.innerText();
    assert.match(coordText, /Ждёт людей/);
    assert.match(coordText, /Нужно от/);
    assert.match(coordText, /эксперт/);
    await assertNeedLineLayout(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.ok(overflow);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-ork-375-dark.png`);
    await assertClean();
    await page.close();
  });

  it("1366px light: block screenshot and status chips", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    const doneChip = page.locator('.ork-agent-work-row[data-agent-code="expert"] .ork-chip--ok');
    assert.equal(await doneChip.count(), 1);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-ork-1366-light.png`);
    await assertClean();
    await page.close();
  });

  it("1366px dark ORK view with needs", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "dark");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-ork-1366-dark.png`);
    await assertClean();
    await page.close();
  });

  it("375px light ORK view with needs", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 375, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-ork-375-light.png`);
    await assertClean();
    await page.close();
  });

  for (const width of [360, 375]) {
    it(`${width}px: agent title not truncated before status`, async () => {
      const { page, assertClean } = await openPage(cookieOrk, width, "light");
      await page.goto(claimUrl, { waitUntil: "networkidle" });
      const name = page.locator('.ork-agent-work-row[data-agent-code="factory_agent"] .ork-agent-work-row__name');
      await name.waitFor();
      assert.equal(await name.innerText(), "Агент фабрики");
      const truncated = await name.evaluate((el) => {
        const s = window.getComputedStyle(el);
        return s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1;
      });
      assert.ok(!truncated);
      await assertClean();
      await page.close();
    });
  }

  it("timeline navigation highlights agent row", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-timeline-card button[data-timeline-nav]", { timeout: 15_000 });
    await page.locator("#ork-timeline-card .ork-timeline-item--nav").filter({ hasText: "Координатор" }).first().locator("button[data-timeline-nav]").click();
    await page.waitForSelector('.ork-agent-work-row[data-agent-code="coordinator"].ork-timeline-flash', { timeout: 8000 });
    await assertClean();
    await page.close();
  });

  it("expand text survives card re-render", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    const btn = page.locator('[data-agent-work-text="coordinator"]');
    await btn.click();
    assert.equal(await btn.getAttribute("aria-expanded"), "true");
    await page.locator('[data-claim-pane="docs"]').click();
    await page.waitForTimeout(250);
    await page.locator('[data-claim-pane="work"]').click();
    await page.waitForTimeout(250);
    const btn2 = page.locator('[data-agent-work-text="coordinator"]');
    assert.equal(await btn2.getAttribute("aria-expanded"), "true");
    await assertClean();
    await page.close();
  });

  it("manager_only shows agent work under appeal", async () => {
    const { page, assertClean } = await openPage(cookieMgr, 1366, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    assert.equal(await page.locator("#ork-claim-drafts").count(), 0);
    const widths = await page.evaluate(() => {
      const appeal = document.querySelector(".ork-claim-layout--manager .ork-claim-card");
      const agents = document.getElementById("ork-claim-agents");
      return {
        appeal: appeal?.getBoundingClientRect().width ?? 0,
        agents: agents?.getBoundingClientRect().width ?? 0,
      };
    });
    assert.ok(widths.appeal > 400, `appeal width ${widths.appeal}`);
    assert.ok(Math.abs(widths.appeal - widths.agents) < 3, `agents ${widths.agents} vs appeal ${widths.appeal}`);
    const agentText = await page.locator("#ork-claim-agents").innerText();
    assert.match(agentText, /Агент фабрики/);
    assert.doesNotMatch(agentText, /Ко…/);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-manager-1366-light.png`);
    await assertClean();
    await page.close();
  });

  it("manager_only 375px block screenshot", async () => {
    const { page, assertClean } = await openPage(cookieMgr, 375, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    await assertNeedLineLayout(page);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-manager-375-light.png`);
    await assertClean();
    await page.close();
  });

  it("approver view shows agent work under now", async () => {
  const { page, assertClean } = await openPage(cookieApprover, 1366, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    await page.waitForSelector('[data-testid="ork-turn"], .ork-need-you', { timeout: 10_000 });
    assert.equal(await page.locator(".ork-claim-tabs").count(), 0);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-approver-1366-light.png`);
    await assertClean();
    await page.close();
  });

  it("draft mine line for coordinator with pending draft", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "light");
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    const need = page.locator('.ork-agent-work-row[data-agent-code="coordinator"]');
    assert.match(await need.innerText(), /Нужно от: вас/);
    await assertClean();
    await page.close();
  });

  it("closed and archived claims keep agent work block", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "light");
    await page.goto(closedUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    assert.match(await page.locator("#ork-claim-agents").innerText(), /Готово/);
    await page.goto(archivedUrl, { waitUntil: "networkidle" });
    await page.locator('[data-claim-detail-toggle="timeline"]').click();
    await page.waitForSelector("#ork-claim-agents", { timeout: 15_000 });
    assert.match(await page.locator("#ork-claim-agents").innerText(), /Остановлен/);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-archived.png`);
    await assertClean();
    await page.close();
  });

  it("stage records link scrolls to timeline and flashes rows", async () => {
    const { page, assertClean } = await openPage(cookieOrk, 1366, "light");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.locator(".ork-vstage__item--current .ork-vstage__btn").click();
    await page.waitForSelector('[data-testid="ork-stage-body"]');
    const recordsBtn = page.locator('.ork-stage-panel__link[data-stage-nav^="records:"]');
    await recordsBtn.waitFor({ timeout: 10_000 });
    await recordsBtn.click();
    assert.ok(await page.locator('[data-testid="ork-stage-body"]').isVisible());
    await page.waitForFunction(
      () => document.querySelectorAll(".ork-timeline-item.ork-timeline-flash").length >= 1,
      { timeout: 8000 },
    );
    const after = await page.evaluate(() => {
      const el = document.getElementById("ork-timeline-card");
      const topbar = document.getElementById("workspace-topbar");
      const offset = (topbar ? topbar.getBoundingClientRect().height : 0) + 8;
      return {
        scrollY: window.scrollY,
        delta: el ? Math.abs(el.getBoundingClientRect().top - offset) : 999,
        flash: document.querySelectorAll(".ork-timeline-item.ork-timeline-flash").length,
        panelOpen: Boolean(document.getElementById("ork-stage-panel")),
      };
    });
    assert.ok(after.panelOpen);
    assert.ok(after.scrollY > scrollBefore + 40 || after.delta < 56, JSON.stringify(after));
    assert.ok(after.flash >= 1);
    await assertClean();
    await page.close();
  });

  it("375px shows agent question row in block", async () => {
    const qTaskId = 1066243;
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_executor', 111320, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id=111320, active=TRUE`,
      [approverUserId],
    );
    await pool.query(`UPDATE users SET b24_user_id = 111320 WHERE id = $1::uuid`, [approverUserId]);
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${qTaskId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        ...claimBody(qTaskId),
        current_agent_code: "coordinator",
        agent_blocks: [
          {
            agent: "coordinator",
            title: "Координатор",
            text: "Ждём ответа на вопрос.",
            updated_at: "2026-12-10T10:00:00+03:00",
            status: "working",
          },
        ],
      }),
    });
    assert.ok(put.status === 200 || put.status === 201);
    const q = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: qTaskId,
        stage: "P5",
        kind: "decision",
        question: "Можно ли отгрузить без предоплаты?",
        options: [{ key: "o1", label: "Да" }, { key: "o2", label: "Нет" }],
        addressee_b24_id: 111320,
      }),
    });
    assert.equal(q.status, 201, await q.text());
    const row = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [qTaskId]);
    const qUrl = `${fx.baseUrl}/ork/claims/${row.rows[0]!.id}`;
    const { page, assertClean } = await openPage(cookieOrk, 375, "light");
    await page.goto(qUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim-agents");
    const text = await page.locator('.ork-agent-work-row[data-agent-code="coordinator"]').innerText();
    assert.match(text, /Вопрос/);
    assert.match(text, /без предоплаты/);
    assert.match(text, /Нужно от/);
    await screenshotBlock(page, `${ARTIFACTS}/claim-agent-work-question-375-light.png`);
    await assertClean();
    await page.close();
  });
});