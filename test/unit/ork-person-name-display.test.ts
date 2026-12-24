import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gluePersonNamesInDisplayText } from "../../src/ork/person-name-display";

const NBSP = "\u00a0";

describe("gluePersonNamesInDisplayText", () => {
  it("glues surname-first short names", () => {
    assert.equal(gluePersonNamesInDisplayText("Лушникова Г. Р."), `Лушникова${NBSP}Г.${NBSP}Р.`);
    assert.equal(gluePersonNamesInDisplayText("Ждём: Лушникова Г. Р."), `Ждём: Лушникова${NBSP}Г.${NBSP}Р.`);
    assert.equal(gluePersonNamesInDisplayText("Облучкова К. М."), `Облучкова${NBSP}К.${NBSP}М.`);
    assert.equal(gluePersonNamesInDisplayText("Иванова-Петрова И. О."), `Иванова-Петрова${NBSP}И.${NBSP}О.`);
    assert.equal(gluePersonNamesInDisplayText("Семёнова Ё. А."), `Семёнова${NBSP}Ё.${NBSP}А.`);
    assert.equal(gluePersonNamesInDisplayText("Сидоров И.О."), `Сидоров${NBSP}И.О.`);
  });

  it("glues initials-first short names", () => {
    assert.equal(gluePersonNamesInDisplayText("Г. Р. Лушникова"), `Г.${NBSP}Р.${NBSP}Лушникова`);
    assert.equal(gluePersonNamesInDisplayText("И.О. Иванова-Петрова"), `И.О.${NBSP}Иванова-Петрова`);
  });

  it("leaves ordinary text unchanged", () => {
    const plain = [
      "п. 1",
      "т. е. далее",
      "ул. Г. Димитрова",
      "10.12 17:45",
      "Срок: 10.12 18:00",
      "Клиента",
      "Агент работает над этапом.",
    ];
    for (const x of plain) {
      assert.equal(gluePersonNamesInDisplayText(x), x, x);
    }
  });

  it("is idempotent", () => {
    const once = gluePersonNamesInDisplayText("Лушникова Г. Р.");
    assert.equal(gluePersonNamesInDisplayText(once), once);
  });
});