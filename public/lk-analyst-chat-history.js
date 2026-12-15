(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.LkAnalystChatHistory = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function serializePriorChatHistory(messages, maxStored) {
    var limit = typeof maxStored === "number" ? maxStored : 20;
    var out = [];
    for (var i = 0; i < messages.length; i += 1) {
      var m = messages[i];
      if (m.typing) continue;
      if (m.role !== "user" && m.role !== "assistant") continue;
      var content = typeof m.content === "string" ? m.content : "";
      if (m.role === "user") {
        var trimmed = content.trim();
        if (!trimmed) continue;
        out.push({ role: "user", content: trimmed });
        continue;
      }
      if (!content.trim()) continue;
      out.push({ role: "assistant", content: content });
    }
    return out.slice(-limit);
  }

  return { serializePriorChatHistory: serializePriorChatHistory };
});