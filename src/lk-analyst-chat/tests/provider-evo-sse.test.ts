import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendEvoSseChunks,
  evoToolNameFromCalled,
  parseEvoSseBlocks,
} from "../provider-evo-sse";

describe("Evo SSE parser", () => {
  it("parses events separated by blank lines and skips keep-alive comments", () => {
    const raw =
      ": keep-alive\n\n" +
      "event: generation.started\n" +
      'data: {"generation_id":"g1","dialog_id":"d1","message_id":"m1"}\n\n' +
      "event: answer.delta\n" +
      'data: {"text":"При"}\n\n' +
      "event: answer.delta\n" +
      'data: {"text":"вет"}\n\n' +
      "event: tool.called\n" +
      'data: {"tool":"clients_search","input":{},"output":"{}"}\n\n' +
      "event: generation.finished\n" +
      'data: {"dialog_id":"d1","message_id":"m1"}\n\n';

    let buf = "";
    buf = appendEvoSseChunks(buf, raw);
    const { events, remainder } = parseEvoSseBlocks(buf);
    assert.equal(remainder, "");
    assert.equal(events.length, 5);
    assert.equal(events[0]?.name, "generation.started");
    assert.equal(events[1]?.name, "answer.delta");
    assert.deepEqual(events[1]?.data, { text: "При" });
    assert.equal(evoToolNameFromCalled(events[3]?.data), "clients_search");
  });

  it("keeps incomplete block in remainder", () => {
    const part = "event: answer.delta\ndata: {\"text\":\"x\"}";
    const { events, remainder } = parseEvoSseBlocks(part);
    assert.equal(events.length, 0);
    assert.equal(remainder, part);
  });
});