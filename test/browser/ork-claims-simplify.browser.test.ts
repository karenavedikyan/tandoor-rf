import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

describe("ORK claims simplify UI", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;

  before(async () => {
    fx = await startBrowserHttpFixture({ viewportWidth: 1366, viewportHeight: 768 });
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  it("claims list renders without horizontal scroll at 1366", async () => {
    await fx.page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    const overflow = await fx.page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false);
  });

  it("claims list renders at 375 without console errors", async () => {
    await fx.page.setViewportSize({ width: 375, height: 812 });
    const errors: string[] = [];
    fx.page.on("pageerror", (e) => errors.push(String(e)));
    await fx.page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    assert.equal(errors.length, 0, errors.join("; "));
  });
});