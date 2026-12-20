import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { linkUserToEmployee } from "../helpers/access-db-fixtures";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

function claimBody(taskId: number) {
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
      product: "Пантеон термо295 860 лев.",
      qty: 1,
      defect_reason: "Сердцевина нижнего замка залита клеем",
      client_requirement: "Замена",
      media: [{ name: "IMG_01.jpg", url: "https://example.com/1.jpg" }],
    },
    category: "VH",
    type: "defect",
    stage: "P5",
    sla: { decision_due: "2026-12-10T18:00:00+03:00" },
    amount_estimate: 35000,
    repeat_of: [],
    agent_blocks: [
      {
        agent: "coordinator",
        title: "Координатор",
        text: "Карточка создана из задачи Битрикс24.",
        updated_at: "2026-12-10T09:15:00+03:00",
      },
    ],
    drafts: [
      { kind: "client_reply", text: "Здравствуйте! Заменим сердцевину." },
      { kind: "manager_task", text: "Отгрузить сердцевину" },
    ],
    test_mode: true,
    current_agent_code: "coordinator",
  };
}

async function seedClaimCard(baseUrl: string, orkUserId: string, pool: Pool) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  const taskId = 1066234;
  const put = await fetch(`${baseUrl}/api/ork/v1/claims/${taskId}`, { method: "PUT", headers, body: JSON.stringify(claimBody(taskId)) });
  assert.ok(put.status === 200 || put.status === 201);
  await fetch(`${baseUrl}/api/ork/v1/claims/${taskId}/log`, {
    method: "POST",
    headers,
    body: JSON.stringify({ text: "Запрошено видео у клиента" }),
  });
  const ap = await fetch(`${baseUrl}/api/ork/v1/approvals`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      claim_b24_task_id: taskId,
      stage: "P5",
      approver_roles: ["ork_head"],
      approver_b24_ids: [111318],
      question: "Заменить сердцевину замка со склада после видео, дефектную деталь вернуть?",
      options: ["ok", "no", "edit"],
      amount: 35000,
      draft_kind: "client_reply",
      draft_text: "Здравствуйте! Заменим сердцевину.",
      due_at: "2026-12-10T18:00:00+03:00",
      priority: "normal",
    }),
  });
  assert.equal(ap.status, 201);
  const body = (await ap.json()) as { approval_id?: string };
  assert.ok(body.approval_id);
  await pool.query(
    `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
    [body.approval_id, orkUserId],
  );
  return taskId;
}

function allowHttpFail(path: string, status: number): boolean {
  return status === 403 && path.includes("/api/clients/presentation");
}

describe("ORK claim card (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;
  let claimUrl: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-claim-card",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-claim-card@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=111318, active=TRUE`,
      [u.id],
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('coordinator', 'ork', 'Координатор', TRUE)
       ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title`,
    );
    const taskId = await seedClaimCard(fx.baseUrl, u.id, pool);
    const row = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [taskId]);
    claimUrl = `${fx.baseUrl}/ork/claims/${row.rows[0]!.id}`;
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-claim-card@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function visit(theme: "light" | "dark", width: number, height: number, saveAs?: string) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const errors: string[] = [];
    const warns: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
      if (msg.type() === "warning") warns.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      const path = u.replace(fx.baseUrl, "");
      if (u.includes("favicon")) return;
      if (allowHttpFail(path, r.status())) return;
      httpFails.push(`${r.status()} ${path}`);
    });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-claim-head", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    const actionButtons = await page.evaluate(() => {
      function luminance(r: number, g: number, b: number) {
        const lin = [r, g, b].map((c) => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
      }
      function parseRgb(color: string) {
        const m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3])] as const;
      }
      function contrastRatio(fg: string, bg: string) {
        const f = parseRgb(fg);
        const b = parseRgb(bg);
        if (!f || !b) return 0;
        const l1 = luminance(f[0], f[1], f[2]);
        const l2 = luminance(b[0], b[1], b[2]);
        const lighter = Math.max(l1, l2);
        const darker = Math.min(l1, l2);
        return (lighter + 0.05) / (darker + 0.05);
      }
      return Array.from(document.querySelectorAll(".ork-claim-actions .workspace-button")).map((el) => {
        const cls = el.className;
        const style = getComputedStyle(el);
        return {
          text: (el.textContent || "").trim(),
          hasPrimary: cls.includes("workspace-button--primary"),
          hasSecondary: cls.includes("workspace-button--secondary"),
          contrast: contrastRatio(style.color, style.backgroundColor),
        };
      });
    });
    for (const btn of actionButtons) {
      assert.ok(!(btn.hasPrimary && btn.hasSecondary), `dual button variants: ${btn.text} (${theme} ${width})`);
      assert.ok(btn.hasPrimary || btn.hasSecondary, `missing button variant: ${btn.text}`);
      assert.ok(btn.contrast >= 4.5, `low contrast ${btn.contrast.toFixed(2)} on «${btn.text}» (${theme} ${width})`);
    }
    const stageBtn = actionButtons.find((b) => b.text === "Сменить этап");
    assert.ok(stageBtn?.hasSecondary && !stageBtn.hasPrimary, "stage button should be secondary when need-you action is open");
    const text = await page.locator("#ork-claim").innerText();
    assert.match(text, /Что нужно от вас сейчас/);
    assert.match(text, /Ход работы/);
    assert.match(text, /Все рекламации/);
    assert.match(text, /Запрошено ваше решение/);
    assert.match(text, /Координатор/);
    assert.ok(!text.includes("ИИ-агент ОРК"), text.slice(0, 400));
    assert.ok(await page.locator(".ork-timeline-item").count() >= 1);
    assert.match(text, /Работа агентов/);
    await page.locator('[data-claim-pane="docs"]').click();
    await page.waitForTimeout(200);
    const docsText = await page.locator("#ork-claim").innerText();
    assert.match(docsText, /Обращение/);
    assert.match(text, /Видит менеджер/);
    await page.locator('[data-claim-timeline-mode="comments"]').click();
    await page.waitForTimeout(200);
    assert.equal(await page.locator("#ork-comment-text[placeholder=\"Написать агенту\"]").count(), 1);
    assert.match(text, /Изменить/);
    const scaleText = await page.locator(".ork-stage-scale").innerText();
    assert.match(scaleText, /\bP1\b/);
    const outsideScale = text.replace(scaleText, "");
    assert.ok(!/\bP[0-9]\b/.test(outsideScale), "stage code leaked outside scale: " + outsideScale.slice(0, 200));
    assert.ok(!text.includes("client_reply"), text.slice(0, 200));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    assert.ok(overflow, "horizontal overflow on claim card");
    assert.equal(errors.filter((e) => !/favicon|403.*presentation/i.test(e)).length, 0, errors.join("; "));
    assert.equal(warns.length, 0, warns.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  it("desktop 1280 light", async () => {
    await visit("light", 1280, 900, "/opt/cursor/artifacts/ork-claim-card-1280-light.png");
  });

  it("desktop 1280 dark", async () => {
    await visit("dark", 1280, 900, "/opt/cursor/artifacts/ork-claim-card-1280-dark.png");
  });

  it("phone 375 light and dark", async () => {
    await visit("light", 375, 812, "/opt/cursor/artifacts/ork-claim-card-phone-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/ork-claim-card-phone-dark.png");
  });
});

describe("ORK claim card manager view (browser)", { concurrency: false }, () => {
  const CLIENT_GUID = "b2000000-0000-4000-8000-000000009901";
  const EMPLOYEE_GUID = "e2000000-0000-4000-8000-000000009901";
  let fx: BrowserHttpFixture;
  let managerCookie: string;
  let claimUrl: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-claim-manager",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-claim-mgr-admin@test.local",
      password: fx.password,
      fullName: "Админ Тандор",
      role: "admin",
    });
    const manager = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-claim-mgr@test.local",
      password: fx.password,
      fullName: "Морозов Алексей",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET active=TRUE`,
      [admin.id],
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
    const taskId = await seedClaimCard(fx.baseUrl, admin.id, pool);
    const row = await pool.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=$1", [taskId]);
    await pool.query(`UPDATE ork_claims SET lk_client_guid = $2::uuid WHERE b24_task_id = $1`, [taskId, CLIENT_GUID]);
    claimUrl = `${fx.baseUrl}/ork/claims/${row.rows[0]!.id}`;
    await linkUserToEmployee({
      databaseUrl: fx.databaseUrl,
      userId: manager.id,
      employeeId: EMPLOYEE_GUID,
      confirmedByUserId: admin.id,
    });
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-claim-mgr@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    managerCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  it("manager sees appeal and published summary only", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 900 },
      extraHTTPHeaders: { Cookie: managerCookie },
    });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    const text = await page.locator("#ork-claim").innerText();
    assert.match(text, /Обращение/);
    assert.match(text, /Видит менеджер/);
    assert.ok(!/Ход работы/.test(text));
    assert.ok(!/Нужно ваше решение/.test(text));
    assert.equal(await page.locator("#ork-comment-text").count(), 0);
    assert.equal(await page.locator(".ork-decision").count(), 0);
    await page.close();
  });
});