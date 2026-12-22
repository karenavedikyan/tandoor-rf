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

  function questionsFingerprint(questions) {
    if (!questions || !questions.length) return "0";
    return questions
      .map(function (q) {
        return (
          String(q.id) +
          ":" +
          String(q.status) +
          ":" +
          String(q.answer_text || "") +
          ":" +
          String(q.can_answer) +
          ":" +
          String(q.answered_at || "")
        );
      })
      .join(";");
  }

  function feedFingerprint(messages, questions) {
    return messagesFingerprint(messages) + "|" + questionsFingerprint(questions);
  }

  function qUiFingerprint(qUi) {
    if (!qUi || typeof qUi !== "object") return "";
    return Object.keys(qUi)
      .sort()
      .map(function (id) {
        var u = qUi[id] || {};
        return (
          id +
          ":" +
          String(u.choice || "") +
          ":" +
          String(Boolean(u.busy)) +
          ":" +
          String(u.err || "") +
          ":" +
          String(u.ownText || "").length
        );
      })
      .join("|");
  }

  function draftAfterSuccessfulSend(draftAtSend, sentText, currentDraft) {
    var cur = String(currentDraft || "");
    var at = String(draftAtSend || "");
    var sent = String(sentText || "").trim();
    if (!cur) return "";
    if (at && cur === at) return "";
    if (at && cur.indexOf(at) === 0) return cur.slice(at.length);
    if (sent && cur.indexOf(sent) === 0) return cur.slice(sent.length);
    return cur;
  }

  function feedTimeMs(iso) {
    var d = new Date(iso);
    return Number.isNaN(d.getTime()) ? 0 : d.getTime();
  }

  function mergeFeedItems(messages, questions) {
    var items = [];
    (messages || []).forEach(function (m) {
      items.push({ kind: "message", sortMs: feedTimeMs(m.created_at), tie: 2, data: m });
    });
    (questions || []).forEach(function (q) {
      items.push({ kind: "question", sortMs: feedTimeMs(q.created_at), tie: 1, data: q });
    });
    items.sort(function (a, b) {
      if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
      return a.tie - b.tie;
    });
    return items;
  }

  function chatLogEmpty(messages, questions) {
    return (!messages || !messages.length) && (!questions || !questions.length);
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
    questionsFingerprint: questionsFingerprint,
    feedFingerprint: feedFingerprint,
    qUiFingerprint: qUiFingerprint,
    draftAfterSuccessfulSend: draftAfterSuccessfulSend,
    mergeFeedItems: mergeFeedItems,
    chatLogEmpty: chatLogEmpty,
  };
})(typeof window !== "undefined" ? window : globalThis);