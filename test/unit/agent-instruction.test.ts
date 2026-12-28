import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildAgentInstruction } from "../../src/agent-chat/agent-instruction";
import type { AgentConnectProfile } from "../../src/agent-chat/connect-profile";

const base: AgentConnectProfile = {
  id: "1",
  code: "a_demo",
  name: "Демо-агент",
  role_note: "Проверяет узлы",
  when_to_call: "Когда этап M2",
  builtin: false,
  ork_linked: true,
  ork_team: true,
  perm_read_claims: true,
  perm_write_stage_chat: false,
  perm_give_conclusion: true,
  signal_configured: false,
};

describe("buildAgentInstruction", () => {
  it("не содержит ключей и токенов", () => {
    const text = buildAgentInstruction(base, { origin: "https://lk.example" });
    assert.match(text, /Проверяет узлы/);
    assert.doesNotMatch(text, /Bearer\s+[a-z]/i);
    assert.doesNotMatch(text, /api_key/i);
    assert.match(text, /не сообщением в чат/i);
  });

  it("перечисляет только разрешённые примеры", () => {
    const text = buildAgentInstruction(base, { origin: "https://lk.example" });
    assert.match(text, /GET \/api\/ork\/v1\/claims/);
    assert.doesNotMatch(text, /POST \/api\/ork\/v1\/claims\/.*\/chat/);
    assert.match(text, /agent-block/);
  });
});