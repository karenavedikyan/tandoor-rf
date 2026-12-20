import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";

const root = path.join(import.meta.dirname, "../..");

function assertParses(relativePath: string) {
  const file = path.join(root, relativePath);
  const code = fs.readFileSync(file, "utf8");
  assert.doesNotThrow(() => {
    new vm.Script(code, { filename: relativePath });
  });
}

describe("agent chat public js syntax", () => {
  it("public/agent-chat-logic.js parses", () => {
    assertParses("public/agent-chat-logic.js");
  });

  it("public/agent-chat.js parses", () => {
    assertParses("public/agent-chat.js");
  });
});