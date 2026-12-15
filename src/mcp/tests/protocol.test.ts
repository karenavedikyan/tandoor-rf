import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientAcceptsEventStream, clientAcceptsJson, prefersSseResponse } from "../accept";
import {
  isJsonRpcClientResponse,
  isJsonRpcNotification,
  negotiateProtocolVersion,
  parseJsonRpcBody,
  parseJsonRpcRequest,
} from "../protocol";

describe("mcp negotiateProtocolVersion", () => {
  it("echoes supported client versions", () => {
    assert.equal(negotiateProtocolVersion("2025-11-25"), "2025-11-25");
    assert.equal(negotiateProtocolVersion("2025-06-18"), "2025-06-18");
    assert.equal(negotiateProtocolVersion("2025-03-26"), "2025-03-26");
    assert.equal(negotiateProtocolVersion("2024-11-05"), "2024-11-05");
  });

  it("falls back to latest for unknown versions", () => {
    assert.equal(negotiateProtocolVersion("2099-01-01"), "2025-11-25");
    assert.equal(negotiateProtocolVersion(undefined), "2025-11-25");
  });
});

describe("mcp Accept header", () => {
  it("defaults to JSON when Accept is missing", () => {
    assert.equal(clientAcceptsJson(undefined), true);
    assert.equal(prefersSseResponse(undefined), false);
  });

  it("prefers SSE only when text/event-stream without application/json", () => {
    assert.equal(prefersSseResponse("text/event-stream"), true);
    assert.equal(prefersSseResponse("application/json, text/event-stream"), false);
    assert.equal(clientAcceptsEventStream("application/json, text/event-stream"), true);
  });
});

describe("mcp JSON-RPC parse", () => {
  it("detects client responses", () => {
    assert.equal(isJsonRpcClientResponse({ jsonrpc: "2.0", id: 1, result: {} }), true);
    assert.equal(isJsonRpcClientResponse({ jsonrpc: "2.0", id: 1, method: "ping" }), false);
  });

  it("detects notifications", () => {
    const n = parseJsonRpcRequest({ jsonrpc: "2.0", method: "notifications/initialized" })!;
    assert.equal(isJsonRpcNotification(n), true);
  });

  it("parses batch requests", () => {
    const batch = parseJsonRpcBody([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    assert.equal(batch.kind, "batch");
    if (batch.kind !== "batch") return;
    assert.equal(batch.allNotifications, false);
    assert.equal(batch.requests.length, 2);
  });

  it("parses batch of client responses", () => {
    const batch = parseJsonRpcBody([{ jsonrpc: "2.0", id: 1, result: {} }]);
    assert.equal(batch.kind, "batch");
    if (batch.kind !== "batch") return;
    assert.equal(batch.allClientResponses, true);
  });
});