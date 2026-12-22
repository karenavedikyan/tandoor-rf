(function (global) {
  "use strict";

  var MESSAGE_COPY_FEEDBACK_MS = 2000;

  function selectThread(state, claimId, threadId) {
    if (state.claimId === claimId && state.threadId === threadId) return state;
    return {
      claimId: claimId,
      threadId: threadId,
      draft: "",
      feedView: state.feedView || "important",
    };
  }

  function mobileShellLayout(pane, viewportWide) {
    var wide = Boolean(viewportWide);
    if (wide) return { shellClass: "oc-shell", mobileFull: false };
    if (pane === "chat") return { shellClass: "oc-shell is-chat", mobileFull: true };
    return { shellClass: "oc-shell is-list", mobileFull: false };
  }

  function messageCopyShowsCopied(ts) {
    return typeof ts === "number" && Date.now() - ts < MESSAGE_COPY_FEEDBACK_MS;
  }

  function humanStatusLabel(status) {
    if (status === "read") return "Прочитано";
    if (status === "delivered") return "Доставлено";
    if (status === "queued") return "В очереди";
    return "";
  }

  function defaultThreadId(screen) {
    if (!screen) return 0;
    var bestId = screen.common_thread_id || 0;
    var bestAt = "";
    function consider(row) {
      var id = row.thread_id || row.id;
      var at = row.last_message_at || "";
      if (at && at >= bestAt) {
        bestAt = at;
        bestId = id;
      }
    }
    (screen.agents || []).forEach(consider);
    (screen.groups || []).forEach(consider);
    return Number(bestId) || 0;
  }

  function threadKind(screen, threadId) {
    if (!screen || !threadId) return null;
    var g = (screen.groups || []).find(function (x) {
      return Number(x.id) === Number(threadId);
    });
    if (g) return g.kind === "common" ? "common" : "group";
    var a = (screen.agents || []).find(function (x) {
      return Number(x.thread_id) === Number(threadId);
    });
    if (a) return "dm";
    return null;
  }

  function composeHint(kind, canWrite) {
    if (!canWrite) return "";
    if (kind === "common") {
      return "Общая группа: видят коллеги и агенты рекламации. Enter — отправить, Shift+Enter — новая строка.";
    }
    if (kind === "dm") {
      return "Личная переписка с агентом: ответ видит только агент и вы. Enter — отправить, Shift+Enter — новая строка.";
    }
    if (kind === "group") {
      return "Своя группа: сообщения видят отмеченные коллеги и агенты. Enter — отправить, Shift+Enter — новая строка.";
    }
    return "Enter — отправить, Shift+Enter — новая строка.";
  }

  function authorIcon(kind, roleLabel) {
    if (kind === "agent") return "bot";
    if (roleLabel && /ответствен/i.test(roleLabel)) return "user-check";
    return "user";
  }

  function preserveDraftBeforePaint(st) {
    if (st.lockDraft) return st.draft || "";
    var el = document.getElementById("oc-draft");
    if (el) st.draft = el.value;
    return st.draft;
  }

  var api = {
    MESSAGE_COPY_FEEDBACK_MS: MESSAGE_COPY_FEEDBACK_MS,
    selectThread: selectThread,
    mobileShellLayout: mobileShellLayout,
    messageCopyShowsCopied: messageCopyShowsCopied,
    humanStatusLabel: humanStatusLabel,
    defaultThreadId: defaultThreadId,
    threadKind: threadKind,
    composeHint: composeHint,
    authorIcon: authorIcon,
    preserveDraftBeforePaint: preserveDraftBeforePaint,
  };

  global.OrkChatsLogic = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);