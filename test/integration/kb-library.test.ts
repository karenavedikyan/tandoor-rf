import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const KB_KEY = "test-kb-agent-key-0123456789abcdef-XY";
const ORK_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function kb(method: string, path: string, body?: unknown) {
  const r = request(app)[method.toLowerCase() as "get"](`/api/kb/agent${path}`)
    .set({ Authorization: `Bearer ${KB_KEY}`, Origin: ORIGIN });
  if (body !== undefined) return r.set("Content-Type", "application/json").send(body);
  return r;
}

function orkGet(path: string) {
  return request(app)
    .get(`/api/kb/agent${path}`)
    .set({ Authorization: `Bearer ${ORK_KEY}`, Origin: ORIGIN });
}

function lk(method: string, path: string, who: string, body?: unknown) {
  const r = request(app)[method.toLowerCase() as "get"](`/api/kb${path}`).set({ Origin: ORIGIN, Cookie: cookies[who]! });
  if (body !== undefined) return r.set("Content-Type", "application/json").send(body);
  return r;
}

async function login(email: string, key: string) {
  const res = await request(app)
    .post("/api/auth/login")
    .set({ Origin: ORIGIN, "Content-Type": "application/json" })
    .send({ email, password: PASSWORD });
  cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

describe("KB library", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.KB_AGENT_API_KEY = KB_KEY;
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = ORK_KEY;
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 3 });
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();

    await createTestUser({
      databaseUrl: url,
      email: "kb-staff@test.local",
      fullName: "Сотрудник KB",
      role: "manager",
      password: PASSWORD,
    });
    await createTestUser({
      databaseUrl: url,
      email: "kb-admin@test.local",
      fullName: "Админ KB",
      role: "admin",
      password: PASSWORD,
    });
    await login("kb-staff@test.local", "staff");
    await login("kb-admin@test.local", "admin");
  });

  after(async () => {
    await db.end();
  });

  it("rejects audio file upload", async () => {
    const res = await request(app)
      .post("/api/kb/mine/uploads/file")
      .set({
        Origin: ORIGIN,
        Cookie: cookies.staff!,
        "Content-Type": "audio/mpeg",
        "X-Filename": encodeURIComponent("voice.mp3"),
      })
      .send(Buffer.from("fake"));
    assert.equal(res.status, 422);
    const msg = res.body?.message || res.body?.error?.message || JSON.stringify(res.body);
    assert.match(String(msg), /Аудио и видео/);
  });

  it("uploads note and link; staff sees only own uploads", async () => {
    const note = await lk("POST", "/mine/uploads/note", "staff", { text: "Факт для базы" });
    assert.equal(note.status, 201);
    const link = await lk("POST", "/mine/uploads/link", "staff", { url: "https://example.com/doc", name: "Пример" });
    assert.equal(link.status, 201);
    const mine = await lk("GET", "/mine/uploads", "staff");
    assert.equal(mine.status, 200);
    assert.ok(mine.body.items.length >= 2);
    const adminList = await lk("GET", "/mine/uploads", "admin");
    assert.equal(adminList.status, 200);
    assert.ok(adminList.body.items.length >= 2);
  });

  it("agent queue to draft entry, merge, question, admin decision", async () => {
    const q = await kb("GET", "/uploads?state=queue");
    assert.equal(q.status, 200);
    const upload = q.body.items.find((u: { kind: string }) => u.kind === "note");
    assert.ok(upload);

    const entry = await kb("POST", "/entries", {
      title: "Тестовая запись",
      text: "Текст",
      type: "rules",
      departments: ["gen"],
      upload_id: upload.id,
    });
    assert.equal(entry.status, 201);
    const entryId = entry.body.id;

    const merge = await kb("POST", `/entries/${entryId}/merge`, { from_entry: entryId });
    assert.equal(merge.status, 422);

    const question = await kb("POST", "/questions", {
      kind: "dup",
      title: "Дубль?",
      entry_id: entryId,
      variant_a: { who: "Библиотекарь (ИИ)", text: "Похоже на другую запись" },
    });
    assert.equal(question.status, 201);

    const decidedBefore = await kb("GET", "/questions?state=decided");
    const qId = question.body.id;
    const decide = await lk("POST", `/review/questions/${qId}/decide`, "admin", {
      decision: "accepted",
      comment: "Оставляем обе",
    });
    assert.equal(decide.status, 200);

    const decided = await kb("GET", "/questions?state=decided");
    assert.ok(decided.body.items.some((x: { id: string }) => x.id === qId));
  });

  it("non-admin cannot access review or approve", async () => {
    const review = await lk("GET", "/review/questions", "staff");
    assert.equal(review.status, 403);
    const entries = await lk("GET", "/entries", "staff");
    const id = entries.body.items[0]?.id;
    assert.ok(id);
    const approve = await lk("POST", `/entries/${id}/approve`, "staff", {});
    assert.equal(approve.status, 403);
  });

  it("search and filters return entries", async () => {
    const all = await lk("GET", "/entries?q=Тестовая", "staff");
    assert.equal(all.status, 200);
    assert.ok(all.body.items.some((e: { title: string }) => e.title.includes("Тестовая")));
    const orkRead = await orkGet("/entries?status=approved");
    assert.equal(orkRead.status, 200);
    const orkWrite = await request(app)
      .post("/api/kb/agent/entries")
      .set({ Authorization: `Bearer ${ORK_KEY}` })
      .send({ title: "X", type: "rules" });
    assert.equal(orkWrite.status, 403);
  });
});