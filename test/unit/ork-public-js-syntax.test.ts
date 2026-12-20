import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const root = path.join(import.meta.dirname, "../..");

function assertParsesAsScript(relativePath: string) {
  const file = path.join(root, relativePath);
  const code = fs.readFileSync(file, "utf8");
  assert.doesNotThrow(() => {
    new vm.Script(code, { filename: relativePath });
  });
}

describe("ork public js syntax", () => {
  it("public/ork.js parses", () => {
    assertParsesAsScript("public/ork.js");
  });

  it("public/ork-claim-stage-ui.js parses and exports", () => {
    assertParsesAsScript("public/ork-claim-stage-ui.js");
    const ui = require("../../public/ork-claim-stage-ui.js") as { formatDurationHuman: (ms: number) => string };
    assert.equal(typeof ui.formatDurationHuman, "function");
  });

  it("public/ork-claim-agent-work-ui.js parses and exports", () => {
    assertParsesAsScript("public/ork-claim-agent-work-ui.js");
    const ui = require("../../public/ork-claim-agent-work-ui.js") as { buildSummaryText: (s: { total: number }) => string };
    assert.equal(typeof ui.buildSummaryText, "function");
  });

  it("public/ork-claim-now-ui.js parses and exports", () => {
    assertParsesAsScript("public/ork-claim-now-ui.js");
    const ui = require("../../public/ork-claim-now-ui.js") as { buildStageLine: (scale: unknown[], code: string | null) => string | null };
    assert.equal(typeof ui.buildStageLine, "function");
  });
});