import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
require("../../public/ork-chats-logic.js");
const logic = (globalThis as { OrkChatsLogic?: {
  formatFeedTime: (iso: string) => string;
  messagesFingerprint: (msgs: Array<{ id: number; text: string }>) => string;
  readOnlyBanner: (reason: string | null | undefined) => string;
} }).OrkChatsLogic!;

describe("ork chats logic", () => {
  it("readOnlyBanner: known codes and safe fallback", () => {
    assert.equal(logic.readOnlyBanner("closed"), "Рекламация закрыта. Переписка сохранена.");
    assert.equal(
      logic.readOnlyBanner("no_right"),
      "Писать могут ответственный этапа, координатор и администратор.",
    );
    assert.match(logic.readOnlyBanner("manual"), /вручную/);
    assert.match(logic.readOnlyBanner("mystery_code"), /нельзя писать/);
    assert.doesNotMatch(logic.readOnlyBanner("closed"), /closed/);
  });

  it("formatFeedTime: today is hh:mm only", () => {
    const now = new Date();
    const iso = now.toISOString();
    const out = logic.formatFeedTime(iso);
    assert.match(out, /^\d{2}:\d{2}$/);
  });

  it("formatFeedTime: older dates include dd.mm", () => {
    const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const out = logic.formatFeedTime(old);
    assert.match(out, /^\d{2}\.\d{2}[\s,]+\d{2}:\d{2}$/);
  });

  it("messagesFingerprint changes when last message changes", () => {
    const a = logic.messagesFingerprint([{ id: 1, text: "a" }]);
    const b = logic.messagesFingerprint([{ id: 1, text: "a" }, { id: 2, text: "b" }]);
    assert.notEqual(a, b);
  });

  it("mergeFeedItems hides agent work in important mode", () => {
    const logicExt = logic as typeof logic & {
      mergeFeedItems: (
        m: unknown[],
        q: unknown[],
        f: Array<{ id: string; type: string; created_at: string }>,
        s: unknown[],
        mode: string,
      ) => Array<{ kind: string }>;
    };
    var feed = [
      { id: "1", type: "work", text: "log", created_at: "2026-01-01T12:00:00.000Z" },
      { id: "2", type: "system", text: "sys", created_at: "2026-01-01T12:00:01.000Z" },
    ];
    var imp = logicExt.mergeFeedItems([], [], feed, [], "important");
    assert.ok(imp.some(function (it) { return it.kind === "system"; }));
    assert.ok(!imp.some(function (it) { return it.kind === "work"; }));
    var all = logicExt.mergeFeedItems([], [], feed, [], "all");
    assert.ok(all.some(function (it) { return it.kind === "work"; }));
  });

  it("collapseStageDividers keeps last divider only", () => {
    const logicExt = logic as typeof logic & {
      collapseStageDividers: (items: Array<{ kind: string; data: { stage: string } }>) => unknown[];
    };
    var items = [
      { kind: "stage", data: { stage: "P1" } },
      { kind: "stage", data: { stage: "P2" } },
      { kind: "message", data: { stage: "x" } },
      { kind: "stage", data: { stage: "P3" } },
    ];
    var out = logicExt.collapseStageDividers(items);
    assert.equal(out.length, 3);
    assert.equal((out[0] as { data: { stage: string } }).data.stage, "P2");
    assert.equal((out[1] as { kind: string }).kind, "message");
    assert.equal((out[2] as { data: { stage: string } }).data.stage, "P3");
  });

  it("resolveChatCopyText distinguishes message and feed work with same numeric id", () => {
    const logicExt = logic as typeof logic & {
      copyKeyForMessage: (id: string | number) => string;
      copyKeyForFeedWork: (id: string | number) => string;
      resolveChatCopyText: (
        m: Array<{ id: number; text: string }>,
        f: Array<{ id: string; type: string; text: string }>,
        key: string,
      ) => string;
    };
    const msgs = [{ id: 7, text: "текст переписки" }];
    const feed = [{ id: "7", type: "work", text: "текст агента" }];
    assert.equal(
      logicExt.resolveChatCopyText(msgs, feed, logicExt.copyKeyForMessage(7)),
      "текст переписки",
    );
    assert.equal(
      logicExt.resolveChatCopyText(msgs, feed, logicExt.copyKeyForFeedWork("7")),
      "текст агента",
    );
  });

  it("agentRowPreview without messages", () => {
    const logicExt = logic as typeof logic & {
      agentRowPreview: (a: Record<string, unknown>) => string;
    };
    const lead = logicExt.agentRowPreview({
      title: "Координатор",
      leads_stage: true,
      stage_title: "Первичный разбор",
      last_message: null,
    });
    assert.match(lead, /Ведёт этап/);
    const worked = logicExt.agentRowPreview({
      title: "Эксперт",
      leads_stage: false,
      last_message: null,
    });
    assert.match(worked, /Работал по рекламации/);
  });

  it("parseUrlChatRoute and chatApiQuery", () => {
    const logicExt = logic as typeof logic & {
      parseUrlChatRoute: (p: URLSearchParams) => { kind: string; agent?: string; thread_id?: number };
      chatApiQuery: (r: { kind: string; agent?: string; thread_id?: number }) => string;
      draftStoreKey: (id: string, r: { kind: string; agent?: string }) => string;
    };
    const params = new URLSearchParams("claim=x&agent=coordinator");
    assert.deepEqual(logicExt.parseUrlChatRoute(params), { kind: "dm", agent: "coordinator" });
    const tParams = new URLSearchParams("thread=42");
    assert.deepEqual(logicExt.parseUrlChatRoute(tParams), { kind: "foreign", thread_id: 42 });
    assert.equal(logicExt.chatApiQuery({ kind: "dm", agent: "coordinator" }), "?agent=coordinator");
    assert.equal(
      logicExt.draftStoreKey("c1", { kind: "dm", agent: "a" }),
      "c1|agent:a",
    );
  });

  it("draftAfterSuccessfulSend keeps only text appended during send", () => {
    const logicExt = logic as typeof logic & {
      draftAfterSuccessfulSend: (a: string, b: string, c: string) => string;
    };
    assert.equal(
      logicExt.draftAfterSuccessfulSend("Первое сообщение", "Первое сообщение", "Первое сообщение и второе"),
      " и второе",
    );
  });
});