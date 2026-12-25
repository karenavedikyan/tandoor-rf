import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import {
  KB_WEBHOOK_DELIVERY_ID_CACHE_MAX,
  notifyKbAgent,
  setKbWebhookFetchForTests,
} from "../../src/kb/webhook";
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

const WEBHOOK_URL = "http://127.0.0.1:3999/kb-agent-webhook";
const WEBHOOK_TOKEN = "test-wh-token-12345678";

type WebhookCapture = { url: string; init: RequestInit };

function requestHeader(init: RequestInit, name: string): string | undefined {
  const h = init.headers;
  if (!h) return undefined;
  if (h instanceof Headers) return h.get(name) ?? undefined;
  if (Array.isArray(h)) {
    const lower = name.toLowerCase();
    const hit = h.find(([k]) => k.toLowerCase() === lower);
    return hit?.[1];
  }
  const rec = h as Record<string, string>;
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === name.toLowerCase()) return v;
  }
  return undefined;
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

  it("redirects non-admin from KB browse HTML", async () => {
    const res = await request(app)
      .get("/kb")
      .set({ Origin: ORIGIN, Cookie: cookies.staff! });
    assert.equal(res.status, 302);
    assert.match(String(res.headers.location), /^\/(clients|profile)$/);
    const adminPage = await request(app)
      .get("/kb")
      .set({ Origin: ORIGIN, Cookie: cookies.admin! });
    assert.equal(adminPage.status, 200);
    assert.match(String(adminPage.text), /kb-app/i);
    const mine = await request(app)
      .get("/kb/mine")
      .set({ Origin: ORIGIN, Cookie: cookies.staff! });
    assert.equal(mine.status, 200);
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

  it("mine upload file: owner, admin, strangers; note text in list", async () => {
    await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "kb-staff2@test.local",
      fullName: "Сотрудник KB 2",
      role: "manager",
      password: PASSWORD,
    });
    await login("kb-staff2@test.local", "staff2");

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const uploaded = await request(app)
      .post("/api/kb/mine/uploads/file")
      .set({
        Origin: ORIGIN,
        Cookie: cookies.staff!,
        "Content-Type": "image/png",
        "X-Filename": encodeURIComponent("pixel.png"),
      })
      .send(png);
    assert.equal(uploaded.status, 201);
    const fileId = String(uploaded.body.id);

    const ownFile = await request(app)
      .get(`/api/kb/mine/uploads/${fileId}/file`)
      .set({ Origin: ORIGIN, Cookie: cookies.staff! });
    assert.equal(ownFile.status, 200);
    assert.equal(ownFile.headers["content-type"], "image/png");
    assert.match(String(ownFile.headers["content-disposition"]), /inline/i);
    assert.equal(ownFile.headers["x-content-type-options"], "nosniff");
    assert.match(String(ownFile.headers["cache-control"] ?? ""), /no-store/i);

    const docUploaded = await request(app)
      .post("/api/kb/mine/uploads/file")
      .set({
        Origin: ORIGIN,
        Cookie: cookies.staff!,
        "Content-Type": "application/octet-stream",
        "X-Filename": encodeURIComponent("report.docx"),
      })
      .send(Buffer.from("PK\x03\x04"));
    assert.equal(docUploaded.status, 201);
    const docId = String(docUploaded.body.id);
    const docFile = await request(app)
      .get(`/api/kb/mine/uploads/${docId}/file`)
      .set({ Origin: ORIGIN, Cookie: cookies.staff! });
    assert.equal(docFile.status, 200);
    assert.equal(
      docFile.headers["content-type"],
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    assert.match(String(docFile.headers["content-disposition"]), /attachment/i);

    const stranger = await request(app)
      .get(`/api/kb/mine/uploads/${fileId}/file`)
      .set({ Origin: ORIGIN, Cookie: cookies.staff2! });
    assert.equal(stranger.status, 404);

    const adminFile = await request(app)
      .get(`/api/kb/mine/uploads/${fileId}/file`)
      .set({ Origin: ORIGIN, Cookie: cookies.admin! });
    assert.equal(adminFile.status, 200);

    const guest = await request(app).get(`/api/kb/mine/uploads/${fileId}/file`).set({ Origin: ORIGIN });
    assert.equal(guest.status, 401);

    const badId = await request(app)
      .get("/api/kb/mine/uploads/not-a-uuid/file")
      .set({ Origin: ORIGIN, Cookie: cookies.staff! });
    assert.equal(badId.status, 404);

    const noteOnFile = await lk("POST", "/mine/uploads/note", "staff", { text: "только заметка" });
    assert.equal(noteOnFile.status, 201);
    const noteAsFile = await request(app)
      .get(`/api/kb/mine/uploads/${noteOnFile.body.id}/file`)
      .set({ Origin: ORIGIN, Cookie: cookies.staff! });
    assert.equal(noteAsFile.status, 404);

    const secretNote = await lk("POST", "/mine/uploads/note", "staff", {
      text: "Секретная\nстрока",
    });
    assert.equal(secretNote.status, 201);
    const mine = await lk("GET", "/mine/uploads", "staff");
    const noteRow = (mine.body.items as { id: string; note_text?: string }[]).find((r) => r.id === secretNote.body.id);
    assert.ok(noteRow);
    assert.equal(noteRow!.note_text, "Секретная\nстрока");
    for (const row of mine.body.items as { result_text?: unknown }[]) {
      assert.equal("result_text" in row, false);
    }
    const otherList = await lk("GET", "/mine/uploads", "staff2");
    assert.ok(
      !(otherList.body.items as { note_text?: string }[]).some((r) => r.note_text?.includes("Секретная")),
    );
  });

  it("uploads note and link; staff sees only own uploads", async () => {
    const note = await lk("POST", "/mine/uploads/note", "staff", { text: "Факт для базы" });
    assert.equal(note.status, 201);
    const link = await lk("POST", "/mine/uploads/link", "staff", { url: "https://example.com/doc", name: "Пример" });
    assert.equal(link.status, 201);
    const mine = await lk("GET", "/mine/uploads", "staff");
    assert.equal(mine.status, 200);
    assert.ok(mine.body.items.length >= 2);
    for (const row of mine.body.items as { result_text?: unknown }[]) {
      assert.equal("result_text" in row, false);
    }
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

  it("non-admin cannot read KB or access review or approve", async () => {
    const review = await lk("GET", "/review/questions", "staff");
    assert.equal(review.status, 403);
    const entries = await lk("GET", "/entries", "staff");
    assert.equal(entries.status, 403);
    assert.match(String(entries.body?.message || entries.body?.error?.message || ""), /администратор/i);
    const departments = await lk("GET", "/departments", "staff");
    assert.equal(departments.status, 403);
    const adminEntries = await lk("GET", "/entries", "admin");
    const id = adminEntries.body.items[0]?.id;
    assert.ok(id);
    const one = await lk("GET", `/entries/${id}`, "staff");
    assert.equal(one.status, 403);
    const approve = await lk("POST", `/entries/${id}/approve`, "staff", {});
    assert.equal(approve.status, 403);
  });

  it("admin search and agent read still work", async () => {
    const all = await lk("GET", "/entries?q=Тестовая", "admin");
    assert.equal(all.status, 200);
    assert.ok(all.body.items.some((e: { title: string }) => e.title.includes("Тестовая")));
    const deps = await lk("GET", "/departments", "admin");
    assert.equal(deps.status, 200);
    const orkRead = await orkGet("/entries?status=approved");
    assert.equal(orkRead.status, 200);
    const orkWrite = await request(app)
      .post("/api/kb/agent/entries")
      .set({ Authorization: `Bearer ${ORK_KEY}` })
      .send({ title: "X", type: "rules" });
    assert.equal(orkWrite.status, 403);
  });

  describe("Librarian outbound webhook", () => {
    let webhookCalls: WebhookCapture[];

    beforeEach(() => {
      webhookCalls = [];
      setKbWebhookFetchForTests(async (url, init) => {
        webhookCalls.push({ url: String(url), init });
        return new Response("ok", { status: 200 });
      });
      process.env.KB_AGENT_WEBHOOK_URL = WEBHOOK_URL;
      process.env.KB_AGENT_WEBHOOK_TOKEN = WEBHOOK_TOKEN;
    });

    afterEach(() => {
      setKbWebhookFetchForTests(undefined);
      delete process.env.KB_AGENT_WEBHOOK_URL;
      delete process.env.KB_AGENT_WEBHOOK_TOKEN;
    });

    it("does not send when webhook URL or token is unset", async () => {
      delete process.env.KB_AGENT_WEBHOOK_URL;
      delete process.env.KB_AGENT_WEBHOOK_TOKEN;
      const res = await lk("POST", "/mine/uploads/note", "staff", { text: "без вебхука" });
      assert.equal(res.status, 201);
      assert.equal(webhookCalls.length, 0);
    });

    it("sends upload_created with token header, delivery id, no Authorization", async () => {
      const res = await lk("POST", "/mine/uploads/note", "staff", { text: "вебхук upload" });
      assert.equal(res.status, 201);
      assert.equal(webhookCalls.length, 1);
      const call = webhookCalls[0]!;
      assert.equal(call.url, WEBHOOK_URL);
      assert.equal(requestHeader(call.init, "X-Pplx-Automation-Webhook-Token"), WEBHOOK_TOKEN);
      assert.equal(requestHeader(call.init, "Authorization"), undefined);
      const deliveryId = requestHeader(call.init, "x-pplx-webhook-delivery-id");
      assert.ok(deliveryId);
      assert.match(deliveryId!, /^[0-9a-f-]{36}$/i);
      const body = JSON.parse(String(call.init.body));
      assert.equal(body.event, "upload_created");
      assert.equal(body.upload_id, String(res.body.id));
      assert.equal(typeof body.upload_id, "string");
    });

    it("sends question_decided with extra fields", async () => {
      const entries = await lk("GET", "/entries", "admin");
      const entryId = entries.body.items[0]?.id;
      assert.ok(entryId);
      const question = await kb("POST", "/questions", {
        kind: "dup",
        title: "Вебхук вопрос",
        entry_id: entryId,
        variant_a: { who: "Библиотекарь (ИИ)", text: "вариант" },
      });
      assert.equal(question.status, 201);
      const qId = question.body.id as string;
      webhookCalls.length = 0;

      const decide = await lk("POST", `/review/questions/${qId}/decide`, "admin", {
        decision: "rejected",
        comment: "нет",
      });
      assert.equal(decide.status, 200);
      assert.equal(webhookCalls.length, 1);
      const call = webhookCalls[0]!;
      assert.equal(requestHeader(call.init, "Authorization"), undefined);
      assert.equal(requestHeader(call.init, "X-Pplx-Automation-Webhook-Token"), WEBHOOK_TOKEN);
      const body = JSON.parse(String(call.init.body));
      assert.equal(body.event, "question_decided");
      assert.equal(body.question_id, qId);
      assert.equal(body.state, "rejected");
      assert.equal(body.comment, "нет");
      assert.ok(body.decided_at);
    });

    it("reuses delivery id for the same upload event", () => {
      notifyKbAgent("upload_created", { upload_id: "up-1" });
      notifyKbAgent("upload_created", { upload_id: "up-1" });
      assert.equal(webhookCalls.length, 2);
      const d1 = requestHeader(webhookCalls[0]!.init, "x-pplx-webhook-delivery-id");
      const d2 = requestHeader(webhookCalls[1]!.init, "x-pplx-webhook-delivery-id");
      assert.equal(d1, d2);
    });

    it("uses distinct delivery ids for different decision versions", () => {
      const first = {
        question_id: "q-versioned",
        state: "rejected",
        decided_at: "2026-12-17T10:00:00.000Z",
      };
      const second = {
        question_id: "q-versioned",
        state: "accepted",
        decided_at: "2026-12-17T11:00:00.000Z",
      };
      notifyKbAgent("question_decided", first);
      notifyKbAgent("question_decided", second);
      notifyKbAgent("question_decided", first);
      assert.equal(webhookCalls.length, 3);
      const ids = webhookCalls.map((c) => requestHeader(c.init, "x-pplx-webhook-delivery-id"));
      assert.notEqual(ids[0], ids[1]);
      assert.equal(ids[0], ids[2]);
    });

    it("evicts oldest delivery id cache entries after limit", () => {
      notifyKbAgent("upload_created", { upload_id: "cache-edge-0" });
      const firstId = requestHeader(webhookCalls[0]!.init, "x-pplx-webhook-delivery-id");
      for (let i = 1; i <= KB_WEBHOOK_DELIVERY_ID_CACHE_MAX; i += 1) {
        notifyKbAgent("upload_created", { upload_id: `cache-edge-${i}` });
      }
      webhookCalls.length = 0;
      notifyKbAgent("upload_created", { upload_id: "cache-edge-0" });
      assert.equal(webhookCalls.length, 1);
      const secondId = requestHeader(webhookCalls[0]!.init, "x-pplx-webhook-delivery-id");
      assert.notEqual(firstId, secondId);
    });

    it("uses distinct delivery ids for different uploads", async () => {
      const a = await lk("POST", "/mine/uploads/link", "staff", {
        url: "https://example.com/a",
        name: "A",
      });
      const b = await lk("POST", "/mine/uploads/link", "staff", {
        url: "https://example.com/b",
        name: "B",
      });
      assert.equal(a.status, 201);
      assert.equal(b.status, 201);
      const ids = webhookCalls.map((c) => requestHeader(c.init, "x-pplx-webhook-delivery-id"));
      assert.equal(ids.length, 2);
      assert.notEqual(ids[0], ids[1]);
    });
  });
});