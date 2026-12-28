import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAgentSignalWebhookUrl } from "../../src/agent-chat/signal-url";
import { AgentChatValidationError } from "../../src/agent-chat/validate";

const TEST_ENV = { NODE_ENV: "test" } as NodeJS.ProcessEnv;
const PROD_ENV = { NODE_ENV: "production" } as NodeJS.ProcessEnv;

describe("agent chat signal URL", () => {
  it("allows https public host", () => {
    const url = parseAgentSignalWebhookUrl("https://hooks.example.com/agent", PROD_ENV);
    assert.match(url, /^https:\/\/hooks\.example\.com/);
  });

  it("allows http only in test", () => {
    const url = parseAgentSignalWebhookUrl("http://127.0.0.1:9/hook", TEST_ENV);
    assert.match(url, /^http:\/\/127\.0\.0\.1:9/);
    assert.throws(() => parseAgentSignalWebhookUrl("http://127.0.0.1:9/hook", PROD_ENV));
  });

  it("blocks localhost and IPs in production", () => {
    for (const bad of [
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.1/hook",
      "https://user:pass@hooks.example.com/h",
    ]) {
      assert.throws(
        () => parseAgentSignalWebhookUrl(bad, PROD_ENV),
        (e: unknown) => e instanceof AgentChatValidationError,
      );
    }
  });
});