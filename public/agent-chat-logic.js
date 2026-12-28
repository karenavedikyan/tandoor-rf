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
  var MESSAGE_COPY_FEEDBACK_MS = 2000;

  function selectConversation(state, nextSel) {
    var prev = state.sel || "";
    var next = nextSel == null ? "" : String(nextSel);
    var changed = prev !== next;
    if (changed) {
      state.draft = "";
      if ("copyFeedback" in state) state.copyFeedback = null;
    }
    state.sel = next;
    return { changed: changed, draftCleared: changed };
  }

  function attrEsc(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;");
  }

  /** @param {{ id: string, until: number }|null|undefined} copyFeedback */
  function messageCopyShowsCopied(messageId, copyFeedback, nowMs) {
    if (!copyFeedback || messageId == null) return false;
    if (String(copyFeedback.id) !== String(messageId)) return false;
    return Number(nowMs) < Number(copyFeedback.until);
  }

  function copyFeedbackAfterClick(messageId, nowMs) {
    return { id: String(messageId), until: Number(nowMs) + MESSAGE_COPY_FEEDBACK_MS };
  }

  /** @param {{ id: string, until: number }|null|undefined} copyFeedback */
  /**
   * @param {{ configured?: boolean, last_delivery_ok?: boolean|null, last_delivery_error?: string|null, last_delivery_at?: string|null }|null|undefined} signal
   */
  function signalStatusLabel(signal) {
    if (!signal || !signal.configured) return "Сигнал не подключён.";
    if (signal.last_delivery_ok === true) return "Последняя отправка: доставлено.";
    if (signal.last_delivery_ok === false) {
      var code = String(signal.last_delivery_error || "");
      var why =
        code === "TIMEOUT" ? "агент не ответил вовремя"
        : code === "NETWORK_ERROR" ? "адрес не отвечает"
        : code === "NOT_CONFIGURED" ? "токен не читается, сохраните сигнал заново"
        : /^HTTP_(401|403)$/.test(code) ? "токен не принят"
        : /^HTTP_\d+$/.test(code) ? "адрес ответил кодом " + code.slice(5)
        : "причина неизвестна";
      return "Последняя отправка не прошла: " + why + ".";
    }
    return "Сигнал подключён. Отправок пока не было.";
  }

  function messageCopyButtonHtml(messageId, copyFeedback, nowMs, ico) {
    var copied = messageCopyShowsCopied(messageId, copyFeedback, nowMs);
    var label = copied ? "Скопировано" : "Копировать";
    var aria = copied ? "Скопировано" : "Копировать сообщение";
    var icon = copied ? "check" : "copy";
    return (
      '<button type="button" class="ac-copy' +
      (copied ? " is-done" : "") +
      '" data-ac-msgcopy="' +
      attrEsc(messageId) +
      '" aria-label="' +
      attrEsc(aria) +
      '">' +
      ico(icon) +
      label +
      "</button>"
    );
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
    MESSAGE_COPY_FEEDBACK_MS: MESSAGE_COPY_FEEDBACK_MS,
    messageCopyShowsCopied: messageCopyShowsCopied,
    copyFeedbackAfterClick: copyFeedbackAfterClick,
    messageCopyButtonHtml: messageCopyButtonHtml,
    signalStatusLabel: signalStatusLabel,
  };

  root.AgentChatLogic = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : globalThis);