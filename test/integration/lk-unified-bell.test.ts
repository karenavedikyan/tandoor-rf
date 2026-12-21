import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function authed(path: string, who: string) {
  return request(app).get(path).set({ Origin: ORIGIN, Cookie: cookies[who]! });
}

describe("lk unified bell API", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    await prepareDatabase(url);
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    db = new Pool({ connectionString: url });
    await createTestUser({
      databaseUrl: url,
      email: "bell-mgr@test.local",
      fullName: "Bell Manager",
      role: "manager",
      password: PASSWORD,
    });
    const login = await request(app)
      .post("/api/auth/login")
      .set("Origin", ORIGIN)
      .send({ email: "bell-mgr@test.local", password: PASSWORD });
    cookies.manager = login.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
  });

  after(async () => {
    await db.end();
    await resetPoolForTests();
  });

  it("GET /api/notifications returns feed shape for employee", async () => {
    const r = await authed("/api/notifications", "manager");
    assert.equal(r.status, 200);
    assert.ok(r.body.counts);
    assert.ok(Array.isArray(r.body.act));
    assert.ok(Array.isArray(r.body.fresh));
    assert.ok(Array.isArray(r.body.earlier));
  });

  it("GET summary is lightweight", async () => {
    const r = await authed("/api/notifications?summary=1", "manager");
    assert.equal(r.status, 200);
    assert.ok(r.body.counts);
    assert.equal(r.body.act, undefined);
  });

  it("summary act/fresh counts match full feed groups", async () => {
    const summary = await authed("/api/notifications?summary=1", "manager");
    const feed = await authed("/api/notifications", "manager");
    assert.equal(summary.status, 200);
    assert.equal(feed.status, 200);
    assert.equal(summary.body.counts.act, feed.body.act.length);
    assert.equal(summary.body.counts.fresh, feed.body.fresh.length);
  });
});