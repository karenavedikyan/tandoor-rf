import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderLkAnalystChatMarkdown } from "../markdown-render";

describe("LK analyst chat markdown render", () => {
  it("renders bold, lists and line breaks without raw HTML injection", () => {
    const html = renderLkAnalystChatMarkdown(
      "**Важно**\n- первый\n- второй\n\n<script>x</script>",
    );
    assert.match(html, /<strong>Важно<\/strong>/);
    assert.match(html, /<ul><li>первый<\/li><li>второй<\/li><\/ul>/);
    assert.equal(html.includes("<script>"), false);
    assert.match(html, /&lt;script&gt;/);
  });
});