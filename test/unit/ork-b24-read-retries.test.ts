import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  orkB24CallWithRetries,
  setOrkB24TransportForTests,
} from "../../src/ork/b24-events/b24-read";

describe("orkB24CallWithRetries", () => {
  afterEach(() => {
    setOrkB24TransportForTests(undefined);
  });

  it("succeeds after retryable failures", async () => {
    let calls = 0;
    setOrkB24TransportForTests(async () => {
      calls += 1;
      if (calls < 3) {
        return { ok: false, code: "NETWORK_ERROR", message: "down", retryable: true };
      }
      return { ok: true, result: { ok: true }, next: null, total: null };
    });
    const result = await orkB24CallWithRetries("tasks.task.get", { taskId: 1 });
    assert.equal(result.ok, true);
    assert.equal(calls, 3);
  });

  it("returns last error after three retryable failures", async () => {
    let calls = 0;
    setOrkB24TransportForTests(async () => {
      calls += 1;
      return { ok: false, code: "TIMEOUT", message: "slow", retryable: true };
    });
    const result = await orkB24CallWithRetries("tasks.task.get", { taskId: 1 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "TIMEOUT");
    assert.equal(calls, 3);
  });

  it("does not retry non-retryable errors", async () => {
    let calls = 0;
    setOrkB24TransportForTests(async () => {
      calls += 1;
      return { ok: false, code: "METHOD_NOT_ALLOWED", message: "nope", retryable: false };
    });
    const result = await orkB24CallWithRetries("tasks.task.get", { taskId: 1 });
    assert.equal(result.ok, false);
    assert.equal(calls, 1);
  });
});