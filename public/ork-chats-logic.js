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

  var api = {
    MESSAGE_COPY_FEEDBACK_MS: MESSAGE_COPY_FEEDBACK_MS,
    selectThread: selectThread,
    mobileShellLayout: mobileShellLayout,
    messageCopyShowsCopied: messageCopyShowsCopied,
    humanStatusLabel: humanStatusLabel,
  };

  global.OrkChatsLogic = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);