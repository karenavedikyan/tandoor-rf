import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";
const TASKS = [1078001, 1078002, 1078003, 1078004] as const;

async function seedClaims(baseUrl: string) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  for (const taskId of TASKS) {
    const body = {
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-4),
      client: { name: `Клиент ${taskId}` },
      manager: { name: "Менеджер", b24_id: 501 },
      fields: { product: "Дверь" },
      category: "VH",
      stage: "P4",
      test_mode: true,
    };
    const put = await fetch(`${baseUrl}/api/ork/v1/claims/${taskId}`, { method: "PUT", headers, body: JSON.stringify(body) });
    assert.ok(put.status === 200 || put.status === 201);
  }
}

async function loginCookie(baseUrl: string, email: string, password: string) {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  return login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("ORK claim archive and delete (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let orkCookie = "";
  let claimIds: string[] = [];
  let claimNos: string[] = [];

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-archive",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-arch-admin@test.local",
      password: fx.password,
      fullName: "Админ ОРК",
      role: "admin",
    });
    const ork = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-arch-coord@test.local",
      password: fx.password,
      fullName: "Координатор ОРК",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_admin', 2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_admin', b24_user_id=2, active=TRUE`,
      [admin.id],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_head', 991110, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=991110, active=TRUE`,
      [ork.id],
    );
    await pool.end();
    await seedClaims(fx.baseUrl);
    const pool2 = new Pool({ connectionString: fx.databaseUrl, max: 1 });
    const q = await pool2.query<{ id: string; claim_no: string }>(
      `SELECT id::text, claim_no FROM ork_claims WHERE b24_task_id = ANY($1::bigint[]) ORDER BY b24_task_id`,
      [TASKS],
    );
    claimIds = q.rows.map((r) => r.id);
    claimNos = q.rows.map((r) => r.claim_no);
    await pool2.end();
    adminCookie = await loginCookie(fx.baseUrl, "ork-arch-admin@test.local", fx.password);
    orkCookie = await loginCookie(fx.baseUrl, "ork-arch-coord@test.local", fx.password);
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function pageWithCookie(cookie: string, theme: "light" | "dark", width: number, height: number) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    return page;
  }

  async function waitListReady(page: Awaited<ReturnType<typeof pageWithCookie>>) {
    await page.waitForFunction(async () => {
      const r = await fetch("/api/ork/claims", { credentials: "include" });
      if (!r.ok) return false;
      const d = await r.json();
      return Boolean(d.capabilities?.archive_actions) && Array.isArray(d.items) && d.items.length > 0;
    }, undefined, { timeout: 25_000 });
  }

  async function openActiveList(page: Awaited<ReturnType<typeof pageWithCookie>>, mobile = false) {
    await page.goto(`${fx.baseUrl}/ork/claims?tab=open&view=list`, { waitUntil: "networkidle" });
    await waitListReady(page);
    const sel = mobile ? ".ork-mcard input[data-cl-row-id]" : ".ork-cl-table input[data-cl-row-id]";
    await page.waitForSelector(sel, { state: "visible", timeout: 25_000 });
    await page.locator('[data-cl-tab="arch"]').waitFor({ state: "visible", timeout: 10_000 });
    const listViewOn = page.locator('[data-cl-view="list"].ork-cl-toggle__on');
    if ((await listViewOn.count()) === 0) await page.click('[data-cl-view="list"]');
  }

  function rowCheckbox(page: Awaited<ReturnType<typeof pageWithCookie>>, id: string, mobile = false) {
    return page.locator(mobile ? `.ork-mcard input[data-cl-row-id="${id}"]` : `.ork-cl-table input[data-cl-row-id="${id}"]`).first();
  }

  async function selectClaimRow(page: Awaited<ReturnType<typeof pageWithCookie>>, id: string, mobile = false) {
    await rowCheckbox(page, id, mobile).click();
    await page.waitForSelector("[data-cl-bulk-archive]", { state: "attached", timeout: 10_000 });
  }

  async function unselectClaimRow(page: Awaited<ReturnType<typeof pageWithCookie>>, id: string, mobile = false) {
    await rowCheckbox(page, id, mobile).uncheck({ force: true });
  }

  async function countVisibleRows(page: Awaited<ReturnType<typeof pageWithCookie>>, claimNo: string) {
    return page.locator(".ork-cl-table tbody tr, .ork-mcard").filter({ hasText: claimNo }).count();
  }

  async function assertArchStatsInline(page: Awaited<ReturnType<typeof pageWithCookie>>) {
    const geom = await page.evaluate(() => {
      const stats = document.querySelector(".ork-cl-stats-arch-line");
      const link = document.querySelector("[data-cl-arch-del], [data-cl-arch-all]");
      if (!stats || !link) return { ok: false, err: "missing stats or arch link" };
      const s = stats.getBoundingClientRect();
      const l = link.getBoundingClientRect();
      const style = window.getComputedStyle(link);
      if (style.display === "block") return { ok: false, err: `link display ${style.display}` };
      const topDelta = Math.abs(s.top - l.top);
      if (topDelta > 3) return { ok: false, err: `top delta ${topDelta}`, s, l };
      if (l.bottom > s.bottom + 4) return { ok: false, err: "link below stats line", s, l };
      return { ok: true };
    });
    assert.equal(geom.ok, true, "arch stats inline: " + (geom as { err?: string }).err);
  }

  async function assertBar3ControlsVisible(
    page: Awaited<ReturnType<typeof pageWithCookie>>,
    selectors: string[],
  ) {
    const geom = await page.evaluate((sels) => {
      const bar = document.querySelector(".ork-cl-bar3");
      if (!bar) return { ok: false, err: "no .ork-cl-bar3" };
      const barR = bar.getBoundingClientRect();
      const rects: Array<{ sel: string; left: number; right: number; top: number; bottom: number }> = [];
      for (const sel of sels) {
        const el = bar.querySelector(sel);
        if (!el) return { ok: false, err: `missing ${sel}` };
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return { ok: false, err: `collapsed ${sel}` };
        if (r.right > barR.right + 1.5) return { ok: false, err: `overflow right ${sel}`, r, barR };
        if (r.left < barR.left - 1.5) return { ok: false, err: `overflow left ${sel}` };
        rects.push({ sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      }
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i]!;
          const b = rects[j]!;
          const overlap =
            a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
          if (overlap) return { ok: false, err: `overlap ${a.sel} ${b.sel}`, a, b };
        }
      }
      return { ok: true };
    }, selectors);
    assert.equal(geom.ok, true, "bar3 layout: " + (geom as { err?: string }).err);
  }

  async function assertPanelButtonsTextFits(page: Awaited<ReturnType<typeof pageWithCookie>>, rootSel = ".ork-cl-bar3") {
    const res = await page.evaluate((rootSelector) => {
      const root = document.querySelector(rootSelector);
      if (!root) return { ok: false, err: `no ${rootSelector}` };
      const buttons = root.querySelectorAll(".ork-cl-toolbtn, .ork-cl-bulk-bar__btn");
      for (let i = 0; i < buttons.length; i++) {
        const html = buttons[i];
        if (!html || html.clientWidth < 2) continue;
        if (html.scrollWidth > html.clientWidth + 1) {
          var tag = "btn";
          if (html.getAttribute("data-cl-cols")) tag = "cols";
          else if (html.getAttribute("data-cl-fs")) tag = "fs";
          else if (html.getAttribute("data-cl-bulk-archive")) tag = "archive";
          else if (html.getAttribute("data-cl-bulk-delete")) tag = "delete";
          return {
            ok: false,
            err: "overflow " + tag + " scroll=" + html.scrollWidth + " client=" + html.clientWidth,
          };
        }
      }
      return { ok: true };
    }, rootSel);
    assert.equal(res.ok, true, "panel button text fit: " + (res as { err?: string }).err);
  }

  async function assertBar3SingleRow(page: Awaited<ReturnType<typeof pageWithCookie>>) {
    const res = await page.evaluate(() => {
      const bar = document.querySelector(".ork-cl-bar3");
      if (!bar) return { ok: false, err: "no bar3" };
      const left = bar.querySelector(".ork-cl-bar3__left");
      const right = bar.querySelector(".ork-cl-bar3__right");
      const bulk = bar.querySelector(".ork-cl-bulk-bar");
      if (!left || !right) return { ok: false, err: "missing bar3 columns" };
      const lt = left.getBoundingClientRect().top;
      const rt = right.getBoundingClientRect().top;
      if (Math.abs(lt - rt) > 3) return { ok: false, err: "left/right top delta " + Math.abs(lt - rt) };
      if (bulk) {
        const tops: number[] = [];
        bulk.querySelectorAll(":scope > *").forEach(function (el) {
          const r = el.getBoundingClientRect();
          if (r.width > 1 && r.height > 1) tops.push(r.top);
        });
        if (tops.length) {
          const spread = Math.max.apply(null, tops) - Math.min.apply(null, tops);
          if (spread > 3) return { ok: false, err: "bulk inner spread " + spread + "px" };
        }
        if (bulk.getBoundingClientRect().height > 40) return { ok: false, err: "bulk bar wrapped tall" };
      }
      if (right.getBoundingClientRect().height > 40) return { ok: false, err: "right tools wrapped tall" };
      return { ok: true };
    });
    assert.equal(res.ok, true, "bar3 single row: " + (res as { err?: string }).err);
  }

  async function assertFsResetInline(page: Awaited<ReturnType<typeof pageWithCookie>>) {
    const res = await page.evaluate(() => {
      const stats = document.querySelector(".ork-cl-fs-row1__stats .ork-cl-stats");
      const reset = document.querySelector(".ork-cl-fs-row1__stats .ork-cl-reset-n");
      if (!stats || !reset) return { ok: false, err: "missing fs stats or reset" };
      const s = stats.getBoundingClientRect();
      const r = reset.getBoundingClientRect();
      if (window.getComputedStyle(reset).display === "block") return { ok: false, err: "reset display block" };
      const topDelta = Math.abs(s.top - r.top);
      if (topDelta > 3) return { ok: false, err: `top delta ${topDelta}`, s, r };
      return { ok: true };
    });
    assert.equal(res.ok, true, "fs reset inline: " + (res as { err?: string }).err);
  }

  it("bulk archive, restore, delete and card modal keys on desktop", async () => {
    const page = await pageWithCookie(adminCookie, "light", 1280, 900);
    await openActiveList(page);
    await page.waitForResponse((r) => r.url().includes("/api/ork/claims") && r.status() === 200, { timeout: 20_000 }).catch(() => {});
    await assertPanelButtonsTextFits(page);
    const idA = claimIds[0]!;
    const idB = claimIds[1]!;
    const noA = claimNos[0]!;
    const noB = claimNos[1]!;

    await selectClaimRow(page, idA);
    await selectClaimRow(page, idB);
    await page.screenshot({ path: `${ART}/ork-archive-list-selected-1280-light.png`, fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${ART}/ork-archive-list-selected-1280-dark.png`, fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

    await page.click("[data-cl-bulk-archive]");
    await page.waitForSelector("[data-lc-overlay]", { timeout: 8000 });
    await page.screenshot({ path: `${ART}/ork-archive-modal-1280-light.png`, fullPage: true });
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 5000 });

    await page.click("[data-cl-bulk-archive]");
    await page.waitForSelector("[data-lc-reason]", { timeout: 8000 });
    await page.focus("[data-lc-reason]");
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 15_000 });
    assert.equal(await countVisibleRows(page, noA), 0);
    assert.equal(await countVisibleRows(page, noB), 0);

    await page.goto(`${fx.baseUrl}/ork/claims?tab=arch&view=list`, { waitUntil: "networkidle" });
    assert.ok((await countVisibleRows(page, noA)) >= 1);
    assert.ok((await countVisibleRows(page, noB)) >= 1);

    await selectClaimRow(page, idA);
    await selectClaimRow(page, idB);
    await page.click("[data-cl-bulk-archive]");
    await openActiveList(page);
    assert.ok((await countVisibleRows(page, noA)) >= 1);
    assert.ok((await countVisibleRows(page, noB)) >= 1);

    await selectClaimRow(page, idB);
    const oneLabel = await page.locator(".ork-cl-bulk-bar__label").textContent();
    assert.match(oneLabel || "", new RegExp(`Выбрана №${noB}`));
    await assertBar3ControlsVisible(page, [
      ".ork-cl-bulk-bar__label",
      "[data-cl-bulk-archive]",
      "[data-cl-bulk-delete]",
      "[data-cl-sel-none]",
      "[data-cl-cols]",
      "[data-cl-fs]",
    ]);
    await assertPanelButtonsTextFits(page);
    await assertBar3SingleRow(page);
    await page.locator("[data-cl-search]").fill(noA);
    await page.waitForTimeout(400);
    await page.click("[data-cl-fs]");
    await page.waitForFunction(() => document.body.classList.contains("ork-claims-fs"), undefined, { timeout: 8000 });
    await assertFsResetInline(page);
    await assertPanelButtonsTextFits(page, ".ork-cl-fs-row1__tools");
    await page.click("[data-cl-fs-exit]");
    await page.waitForFunction(() => !document.body.classList.contains("ork-claims-fs"), undefined, { timeout: 8000 });
    await page.locator("[data-cl-search]").fill("");
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${ART}/ork-archive-list-one-selected-1280-light.png`, fullPage: true });

    const page1100Open = await pageWithCookie(adminCookie, "light", 1100, 900);
    await openActiveList(page1100Open);
    await selectClaimRow(page1100Open, idB);
    await assertBar3ControlsVisible(page1100Open, [
      ".ork-cl-bulk-bar__label",
      "[data-cl-sel-all]",
      "[data-cl-sel-none]",
      "[data-cl-cols]",
      "[data-cl-fs]",
    ]);
    await page1100Open.close();

    await page.close();

    const orkPage = await pageWithCookie(orkCookie, "light", 1280, 900);
    await openActiveList(orkPage);
    await selectClaimRow(orkPage, idA);
    await orkPage.click("[data-cl-bulk-delete]");
    await orkPage.waitForSelector("[data-lc-overlay]", { timeout: 8000 });
    await orkPage.screenshot({ path: `${ART}/ork-delete-modal-1280-light.png`, fullPage: true });
    await orkPage.click("[data-lc-ok]");
    await orkPage.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 15_000 });
    assert.equal(await countVisibleRows(orkPage, noA), 0);
    assert.ok((await countVisibleRows(orkPage, noB)) >= 1);
    await orkPage.close();

    const adminPage = await pageWithCookie(adminCookie, "light", 1280, 900);
    await adminPage.goto(`${fx.baseUrl}/ork/claims?tab=arch&view=list`, { waitUntil: "networkidle" });
    await adminPage.waitForSelector('.ork-chip:has-text("Удалена")', { timeout: 15_000 });
    await adminPage.screenshot({ path: `${ART}/ork-archive-tab-admin-1280-light.png`, fullPage: true });
    await selectClaimRow(adminPage, idA);
    await adminPage.click("[data-cl-bulk-delete]");
    await adminPage.waitForSelector("[data-lc-confirm]", { timeout: 8000 });
    await adminPage.locator("[data-lc-confirm]").fill(noA);
    await adminPage.click("[data-lc-ok]");
    await adminPage.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 20_000 });
    assert.equal(await countVisibleRows(adminPage, noA), 0);
    await adminPage.close();
  });

  it("archived and deleted claim cards with modals", async () => {
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 1 });
    const idC = claimIds[2]!;
    const idD = claimIds[3]!;
    const noD = claimNos[3]!;
    await fetch(`${fx.baseUrl}/api/ork/claims/${idC}/take-manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: orkCookie, Origin: fx.baseUrl },
      body: "{}",
    });
    await fetch(`${fx.baseUrl}/api/ork/claims/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: orkCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ ids: [idC], reason: "демо" }),
    });
    await fetch(`${fx.baseUrl}/api/ork/claims/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: orkCookie, Origin: fx.baseUrl },
      body: JSON.stringify({ ids: [idD], reason: "демо" }),
    });
    await pool.end();

    const page = await pageWithCookie(adminCookie, "light", 1280, 900);
    await page.goto(`${fx.baseUrl}/ork/claims/${encodeURIComponent(idC)}`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim", { timeout: 15_000 });
    assert.ok((await page.locator("#ork-manager-summary-draft").count()) === 0);
    assert.ok((await page.locator("[data-claim-take-manual]").count()) === 0);
    await page.screenshot({ path: `${ART}/ork-claim-archived-card-1280-light.png`, fullPage: true });

    await page.locator("#ork-more-menu-btn").click();
    await page.locator("[data-claim-delete]").click();
    await page.waitForSelector("[data-lc-overlay]", { timeout: 8000 });
    await page.screenshot({ path: `${ART}/ork-delete-modal-from-card-1280-light.png`, fullPage: true });
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 5000 });
    const archAfterEsc = await fetch(`${fx.baseUrl}/api/ork/claims/${idC}`, {
      headers: { Cookie: adminCookie, Origin: fx.baseUrl },
    });
    assert.equal((await archAfterEsc.json()).lifecycle_mode, "archived");

    await page.locator("#ork-more-menu-btn").click();
    await page.locator("[data-claim-delete]").click();
    await page.waitForSelector("[data-lc-reason]", { timeout: 8000 });
    await page.click("[data-lc-cancel]");
    await page.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 5000 });

    await page.locator("#ork-more-menu-btn").click();
    await page.locator("[data-claim-delete]").click();
    await page.waitForSelector("[data-lc-reason]", { timeout: 8000 });
    await page.locator(".ork-lc-close").click();
    await page.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 5000 });

    await page.locator("#ork-more-menu-btn").click();
    await page.locator("[data-claim-delete]").click();
    await page.waitForSelector("[data-lc-reason]", { timeout: 8000 });
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    const afterEnter = await fetch(`${fx.baseUrl}/api/ork/claims/${idC}`, {
      headers: { Cookie: adminCookie, Origin: fx.baseUrl },
    });
    assert.equal((await afterEnter.json()).lifecycle_mode, "deleted");

    await page.goto(`${fx.baseUrl}/ork/claims/${encodeURIComponent(idD)}`, { waitUntil: "networkidle" });
    await page.screenshot({ path: `${ART}/ork-claim-deleted-card-1280-light.png`, fullPage: true });
    await page.locator("#ork-more-menu-btn").click();
    await page.locator("[data-claim-purge]").click();
    await page.waitForSelector("[data-lc-confirm]", { timeout: 8000 });
    await page.locator("[data-lc-confirm]").fill(noD);
    await page.screenshot({ path: `${ART}/ork-purge-modal-from-card-1280-light.png`, fullPage: true });
    await page.locator(".ork-lc-close").click();

    await page.goto(`${fx.baseUrl}/ork/claims?tab=arch&view=list`, { waitUntil: "networkidle" });
    await assertArchStatsInline(page);
    await page.click("[data-cl-arch-del]");
    await assertArchStatsInline(page);
    await selectClaimRow(page, idC);
    await assertBar3ControlsVisible(page, [
      ".ork-cl-bulk-bar__label",
      "[data-cl-bulk-archive]",
      "[data-cl-bulk-delete]",
      "[data-cl-sel-none]",
      "[data-cl-cols]",
      "[data-cl-fs]",
    ]);
    const arch1100 = await pageWithCookie(adminCookie, "light", 1100, 900);
    await arch1100.goto(`${fx.baseUrl}/ork/claims?tab=arch&view=list&archdel=1`, { waitUntil: "networkidle" });
    await waitListReady(arch1100);
    await selectClaimRow(arch1100, idC);
    await assertBar3ControlsVisible(arch1100, [
      ".ork-cl-bulk-bar__label",
      "[data-cl-sel-all]",
      "[data-cl-sel-none]",
      "[data-cl-cols]",
      "[data-cl-fs]",
    ]);
    await arch1100.close();
    await page.screenshot({ path: `${ART}/ork-archive-tab-deleted-only-1280-light.png`, fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.screenshot({ path: `${ART}/ork-archive-tab-deleted-only-1280-dark.png`, fullPage: true });
    await page.close();
  });

  it("phone 375 selection panels and bulk archive", async () => {
    const taskE = 1078005;
    const taskF = 1078006;
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    for (const taskId of [taskE, taskF]) {
      await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          b24_task_id: taskId,
          claim_no: String(taskId).slice(-4),
          client: { name: `Клиент ${taskId}` },
          manager: { name: "Менеджер", b24_id: 501 },
          fields: { product: "Дверь" },
          category: "VH",
          stage: "P4",
          test_mode: true,
        }),
      });
    }
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 1 });
    const rows = await pool.query<{ id: string; claim_no: string }>(
      "SELECT id::text, claim_no FROM ork_claims WHERE b24_task_id = ANY($1::bigint[])",
      [[taskE, taskF]],
    );
    await pool.end();
    const idE = rows.rows[0]!.id;
    const idF = rows.rows[1]!.id;
    const noF = rows.rows[1]!.claim_no;

    const page = await pageWithCookie(orkCookie, "light", 375, 812);
    await openActiveList(page, true);
    await selectClaimRow(page, idE, true);
    await selectClaimRow(page, idF, true);
    await page.waitForSelector("[data-cl-bulk-archive]", { state: "attached", timeout: 15_000 });
    await page.screenshot({ path: `${ART}/ork-archive-list-phone-375-light.png`, fullPage: true });

    await unselectClaimRow(page, idE, true);
    const label375 = await page.locator(".ork-cl-bulk-bar__label").textContent();
    assert.match(label375 || "", new RegExp(`Выбрана №${noF}`));

    await page.click("[data-cl-bulk-archive]");
    await page.waitForSelector("[data-lc-reason]", { timeout: 8000 });
    await page.keyboard.press("Enter");
    await page.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 15_000 });
    await page.close();
  });

  it("restore deleted claim to open list and group purge by count", async () => {
    const taskR = 1078010;
    const taskP1 = 1078011;
    const taskP2 = 1078012;
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const hdrOrk = { "Content-Type": "application/json", Cookie: orkCookie, Origin: fx.baseUrl };
    const hdrAdmin = { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl };
    for (const taskId of [taskR, taskP1, taskP2]) {
      await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          b24_task_id: taskId,
          claim_no: String(taskId).slice(-4),
          client: { name: `Клиент ${taskId}` },
          manager: { name: "Менеджер", b24_id: 501 },
          fields: { product: "Дверь" },
          category: "VH",
          stage: "P4",
          test_mode: true,
        }),
      });
    }
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 1 });
    const rows = await pool.query<{ id: string; claim_no: string; b24: string }>(
      "SELECT id::text, claim_no, b24_task_id::text AS b24 FROM ork_claims WHERE b24_task_id = ANY($1::bigint[])",
      [[taskR, taskP1, taskP2]],
    );
    await pool.end();
    const byB24 = Object.fromEntries(rows.rows.map((r) => [r.b24, r]));
    const idR = byB24[String(taskR)]!.id;
    const noR = byB24[String(taskR)]!.claim_no;

    await fetch(`${fx.baseUrl}/api/ork/claims/delete`, { method: "POST", headers: hdrOrk, body: JSON.stringify({ ids: [idR], reason: "t" }) });
    await fetch(`${fx.baseUrl}/api/ork/claims/restore`, { method: "POST", headers: hdrAdmin, body: JSON.stringify({ ids: [idR] }) });

    const orkPage = await pageWithCookie(orkCookie, "light", 1280, 900);
    await openActiveList(orkPage);
    assert.ok((await countVisibleRows(orkPage, noR)) >= 1);
    await orkPage.close();

    await fetch(`${fx.baseUrl}/api/ork/claims/delete`, { method: "POST", headers: hdrOrk, body: JSON.stringify({ ids: [byB24[String(taskP1)]!.id], reason: "t" }) });
    await fetch(`${fx.baseUrl}/api/ork/claims/delete`, { method: "POST", headers: hdrOrk, body: JSON.stringify({ ids: [byB24[String(taskP2)]!.id], reason: "t" }) });

    const adminPage = await pageWithCookie(adminCookie, "light", 1280, 900);
    await adminPage.goto(`${fx.baseUrl}/ork/claims?tab=arch&view=list`, { waitUntil: "networkidle" });
    await waitListReady(adminPage);
    await selectClaimRow(adminPage, byB24[String(taskP1)]!.id);
    await selectClaimRow(adminPage, byB24[String(taskP2)]!.id);
    await adminPage.click("[data-cl-bulk-delete]");
    await adminPage.waitForSelector("[data-lc-confirm]", { timeout: 8000 });
    await adminPage.locator("[data-lc-confirm]").fill("2");
    await adminPage.click("[data-lc-ok]");
    await adminPage.waitForSelector("[data-lc-overlay]", { state: "hidden", timeout: 20_000 });
    assert.equal(await countVisibleRows(adminPage, byB24[String(taskP1)]!.claim_no), 0);
    assert.equal(await countVisibleRows(adminPage, byB24[String(taskP2)]!.claim_no), 0);
    await adminPage.close();
  });
});