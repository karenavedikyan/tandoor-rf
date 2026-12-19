import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildAdminTaskMessageText } from "../../src/admin-tasks/message";

describe("admin tasks message", () => {
  it("matches channel format and redacts phone-like data", () => {
    const text = buildAdminTaskMessageText({
      title: "Библиотекарь ждёт ответа",
      todo: "Откройте «На согласование»",
      path: "/kb/review",
      origin: "https://lk.tandoor.ru",
    });
    assert.match(text, /Тандор ЛК: нужно ваше действие/);
    assert.match(text, /Библиотекарь ждёт ответа/);
    assert.match(text, /Что сделать:/);
    assert.match(text, /https:\/\/lk\.tandoor\.ru\/kb\/review/);
    const redacted = buildAdminTaskMessageText({
      title: "Тест +79001234567",
      todo: "Шаг",
      path: "/kb",
      origin: "https://lk.tandoor.ru",
    });
    assert.doesNotMatch(redacted, /79001234567/);
    assert.match(redacted, /\[скрыто\]/);
  });
});