/** Pure UI helpers for agent chat (no DOM). Used by agent-chat.js and unit tests. */
(function (root) {
  "use strict";

  function kindOf(key) {
    return (key || "").split(":")[0];
  }

  function codeOf(key) {
    return (key || "").split(":")[1] || "";
  }

  function pluralAgents(n) {
    if (n % 10 === 1 && n % 100 !== 11) return n + " агент";
    if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) return n + " агента";
    return n + " агентов";
  }

  /**
   * @param {{ sel: string, draft: string }} state
   * @param {string} nextSel
   * @returns {{ changed: boolean, draftCleared: boolean }}
   */
  function selectConversation(state, nextSel) {
    var prev = state.sel || "";
    var next = nextSel == null ? "" : String(nextSel);
    var changed = prev !== next;
    if (changed) state.draft = "";
    state.sel = next;
    return { changed: changed, draftCleared: changed };
  }

  /**
   * @param {"list"|"chat"|string} pane
   * @param {boolean} viewportWide min-width 761px
   */
  function mobileShellLayout(pane, viewportWide) {
    var chatPane = pane === "chat";
    return {
      shellClass: "ac-shell is-" + (chatPane ? "chat" : "list"),
      mobileFull: !viewportWide && chatPane,
    };
  }

  /** @param {Function} ico lucide html helper */
  function deliveryFoot(m, inGroup, ico) {
    if (!m || !m.author || m.author.kind !== "admin") return "";
    if (inGroup && m.group_delivery) {
      return (
        '<span class="ac-st is-read">' +
        ico("check") +
        "Доставлено: " +
        String(m.group_delivery.delivered) +
        " из " +
        String(m.group_delivery.total) +
        "</span>"
      );
    }
    if (inGroup && m.delivery_status === "queued") {
      return '<span class="ac-st is-queued">' + ico("clock") + "В очереди</span>";
    }
    if (!inGroup && m.group_name) {
      if (m.delivery_status === "read")
        return '<span class="ac-st is-read">' + ico("check-check") + "Прочитано</span>";
      if (m.delivery_status === "delivered")
        return '<span class="ac-st is-read">' + ico("check") + "Доставлено</span>";
      if (m.delivery_status === "queued")
        return '<span class="ac-st is-queued">' + ico("clock") + "В очереди</span>";
      return "";
    }
    if (!inGroup && m.delivery_status === "read")
      return '<span class="ac-st is-read">' + ico("check-check") + "Прочитано</span>";
    if (!inGroup && m.delivery_status === "delivered")
      return '<span class="ac-st is-read">' + ico("check") + "Доставлено</span>";
    if (!inGroup && m.delivery_status === "queued")
      return '<span class="ac-st is-queued">' + ico("clock") + "В очереди</span>";
    return "";
  }

  var api = {
    kindOf: kindOf,
    codeOf: codeOf,
    pluralAgents: pluralAgents,
    selectConversation: selectConversation,
    mobileShellLayout: mobileShellLayout,
    deliveryFoot: deliveryFoot,
  };

  root.AgentChatLogic = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : globalThis);