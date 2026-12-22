(function (root) {
  "use strict";

  var MESSAGE_COPY_FEEDBACK_MS = 2000;

  function mobileShellLayout(pane, viewportWide) {
    var chatPane = pane === "chat";
    return {
      shellClass: "oc-shell is-" + (chatPane ? "chat" : "list"),
      mobileFull: !viewportWide && chatPane,
    };
  }

  function readOnlyBanner(reason) {
    if (reason === "manual") return "Рекламацию ведут вручную, агент не подключён.";
    if (reason === "no_right") return "Писать могут ответственный этапа, координатор и администратор.";
    return "Рекламация закрыта. Переписка сохранена.";
  }

  function attrEsc(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;");
  }

  function messageCopyShowsCopied(messageId, copyFeedback, nowMs) {
    if (!copyFeedback || messageId == null) return false;
    if (String(copyFeedback.id) !== String(messageId)) return false;
    return Number(nowMs) < Number(copyFeedback.until);
  }

  function copyFeedbackAfterClick(messageId, nowMs) {
    return { id: String(messageId), until: Number(nowMs) + MESSAGE_COPY_FEEDBACK_MS };
  }

  function messageCopyButtonHtml(messageId, copyFeedback, nowMs, ico) {
    var copied = messageCopyShowsCopied(messageId, copyFeedback, nowMs);
    var label = copied ? "Скопировано" : "Копировать";
    var aria = copied ? "Скопировано" : "Копировать сообщение";
    var icon = copied ? "check" : "copy";
    return (
      '<button type="button" class="oc-copy' +
      (copied ? " is-done" : "") +
      '" data-oc-msgcopy="' +
      attrEsc(messageId) +
      '" aria-label="' +
      attrEsc(aria) +
      '">' +
      ico(icon) +
      label +
      "</button>"
    );
  }

  function formatFeedTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    var now = new Date();
    var sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function messagesFingerprint(messages) {
    if (!messages || !messages.length) return "0";
    var last = messages[messages.length - 1];
    return String(messages.length) + ":" + String(last.id) + ":" + String(last.text || "");
  }

  function chatMetaFingerprint(chat) {
    if (!chat) return "none";
    var title = (chat.responder && chat.responder.title) || "";
    return String(Boolean(chat.can_write)) + ":" + String(chat.cannot_write_reason || "") + ":" + title;
  }

  function previewLine(author, text) {
    var a = (author || "").trim();
    var t = (text || "").trim();
    if (!t) return "";
    var line = a ? a + ": " + t : t;
    return line.length > 80 ? line.slice(0, 77) + "…" : line;
  }

  root.OrkChatsLogic = {
    mobileShellLayout: mobileShellLayout,
    readOnlyBanner: readOnlyBanner,
    messageCopyShowsCopied: messageCopyShowsCopied,
    copyFeedbackAfterClick: copyFeedbackAfterClick,
    messageCopyButtonHtml: messageCopyButtonHtml,
    previewLine: previewLine,
    formatFeedTime: formatFeedTime,
    messagesFingerprint: messagesFingerprint,
    chatMetaFingerprint: chatMetaFingerprint,
  };
})(typeof window !== "undefined" ? window : globalThis);