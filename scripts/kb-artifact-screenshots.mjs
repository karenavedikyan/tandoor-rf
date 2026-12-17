import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { createTestUser } from "../test/helpers/test-db.js";
import { seedKbDemo } from "../test/browser/helpers/kb-demo-seed.ts";
import { startBrowserHttpFixture, stopBrowserHttpFixture } from "../test/browser/helpers/http-integration-browser.ts";

const OUT = "/opt/cursor/artifacts";

async function loginCookie(baseUrl, email, password) {
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, `login ${email}`);
  return login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

async function shot(page, file, theme) {
  await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
  await page.waitForTimeout(200);
  await page.screenshot({ path: file, fullPage: false });
}

const fx = await startBrowserHttpFixture({
  attachmentsDir: "test/browser/.attachments-kb",
  extraEnv: { KB_AGENT_API_KEY: "test-kb-agent-key-demo-0123456789ab", ORK_ENABLED: "false" },
});

const pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
const admin = await createTestUser({
  databaseUrl: fx.databaseUrl,
  email: "kb-demo-admin@test.local",
  password: fx.password,
  fullName: "Админ Демо",
  role: "admin",
});
const staff = await createTestUser({
  databaseUrl: fx.databaseUrl,
  email: "kb-demo-staff@test.local",
  password: fx.password,
  fullName: "Сотрудник Демо",
  role: "manager",
});
const { entryId } = await seedKbDemo(pool, admin.id, staff.id);
await pool.end();

const adminCookie = await loginCookie(fx.baseUrl, "kb-demo-admin@test.local", fx.password);
const staffCookie = await loginCookie(fx.baseUrl, "kb-demo-staff@test.local", fx.password);

await mkdir(OUT, { recursive: true });

async function openAuthed(path, cookie, width, height) {
  const page = await fx.browser.newPage({
    viewport: { width, height },
    extraHTTPHeaders: { Cookie: cookie },
  });
  await page.goto(`${fx.baseUrl}${path}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#legacy-sidebar", { timeout: 20_000 });
  return page;
}

// /kb — отдел ОРК
for (const [theme, suffix] of [
  ["light", "light"],
  ["dark", "dark"],
]) {
  const page = await openAuthed("/kb", adminCookie, 1280, 900);
  await page.waitForSelector("#kb-app:not(.clients-hidden) #kb-depts button[data-dept='ork']", { timeout: 15_000 });
  await page.click("#kb-depts button[data-dept='ork']");
  await page.waitForSelector("#kb-list li", { timeout: 15_000 });
  await page.waitForSelector("#kb-types li button[data-type='defects']", { timeout: 10_000 });
  await shot(page, `${OUT}/kb-list-desktop-${suffix}.png`, theme);
  await page.close();
}
{
  const page = await openAuthed("/kb", adminCookie, 375, 812);
  await page.waitForSelector("#kb-app:not(.clients-hidden) #kb-list li", { timeout: 15_000 });
  await page.click("#kb-depts button[data-dept='ork']");
  await page.waitForTimeout(500);
  await shot(page, `${OUT}/kb-list-mobile-light.png`, "light");
  await page.close();
}

// /kb/:id
for (const suffix of ["light", "dark"]) {
  const page = await openAuthed(`/kb/${entryId}`, adminCookie, 1280, 900);
  await page.waitForSelector("#kb-entry-app:not(.clients-hidden) .kb-sources-block .kb-source", { timeout: 15_000 });
  await page.waitForSelector("#kb-entry-app ol li", { timeout: 10_000 });
  await shot(page, `${OUT}/kb-entry-desktop-view-${suffix}.png`, suffix);
  await page.close();
}
for (const suffix of ["light", "dark"]) {
  const page = await openAuthed(`/kb/${entryId}`, adminCookie, 1280, 900);
  await page.waitForSelector("#kb-edit-open", { timeout: 15_000 });
  await page.click("#kb-edit-open");
  await page.waitForSelector("#kb-edit-panel:not(.clients-hidden)", { timeout: 10_000 });
  await shot(page, `${OUT}/kb-entry-desktop-edit-${suffix}.png`, suffix);
  await page.close();
}

// /kb/mine — сотрудник
for (const suffix of ["light", "dark"]) {
  const page = await openAuthed("/kb/mine", staffCookie, 1280, 900);
  await page.waitForSelector("#kb-app:not(.clients-hidden) .kb-stat strong", { timeout: 15_000 });
  await page.waitForSelector("#kb-uploads li", { timeout: 15_000 });
  await shot(page, `${OUT}/kb-mine-desktop-${suffix}.png`, suffix);
  await page.close();
}
{
  const page = await openAuthed("/kb/mine", staffCookie, 375, 812);
  await page.waitForSelector("#kb-drop", { timeout: 15_000 });
  await shot(page, `${OUT}/kb-mine-mobile-light.png`, "light");
  await page.close();
}

// /kb/review — админ
for (const suffix of ["light", "dark"]) {
  const page = await openAuthed("/kb/review", adminCookie, 1280, 900);
  await page.waitForSelector(".kb-question-card [data-review-dec='accepted']", { timeout: 15_000 });
  await page.waitForSelector(".kb-variant", { timeout: 10_000 });
  await shot(page, `${OUT}/kb-review-desktop-${suffix}.png`, suffix);
  await page.close();
}
{
  const page = await openAuthed("/kb/review", adminCookie, 375, 812);
  await page.waitForSelector(".kb-question-card", { timeout: 15_000 });
  await shot(page, `${OUT}/kb-review-mobile-light.png`, "light");
  await page.close();
}

await stopBrowserHttpFixture(fx);
console.log("Saved KB screenshots to", OUT, "entryId", entryId);