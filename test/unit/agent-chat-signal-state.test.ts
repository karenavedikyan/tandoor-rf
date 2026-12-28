import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signalStateFromRow } from "../../src/agent-chat/signal-store";

describe("agent chat signal state", () => {
  it("treats cleared delivery fields as no last send", () => {
    const state = signalStateFromRow({
      signal_webhook_url: "https://hooks.example/h",
      signal_webhook_token_enc: "enc",
      signal_last_delivery_at: null,
      signal_last_delivery_error: null,
    });
    assert.equal(state.configured, true);
    assert.equal(state.last_delivery_at, null);
    assert.equal(state.last_delivery_ok, null);
  });
});