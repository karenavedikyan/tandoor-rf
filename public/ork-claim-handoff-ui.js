(function (global) {
  "use strict";

  function initialState() {
    return {
      step: "idle",
      targetUserId: null,
      targetName: "",
      targetSubtitle: "",
      pendingApprovalId: null,
      draftKind: null,
      kind: "approval",
      error: "",
      doneAt: null,
      doneAssigneeName: "",
      handedOffByName: "",
    };
  }

  function canShowHandoffButton(input) {
    input = input || {};
    if (input.closed || input.archived || input.deleted) return false;
    if (input.isExpert) return false;
    if (input.expertWaiting) return false;
    if (input.state === "your_turn_approval" && input.mineApprovalId) return true;
    if (input.state === "your_turn_draft" && input.draftKind && !input.linkedApproval) return true;
    if (input.state === "wait_approval" && input.canEscalateHandoff) return true;
    return false;
  }

  function filterAssignees(items, opts) {
    opts = opts || {};
    var viewerId = opts.viewerId || "";
    var excludeIds = opts.excludeIds || [];
    var ex = new Set(excludeIds.concat(viewerId ? [viewerId] : []));
    return (items || []).filter(function (it) {
      if (!it || !it.user_id) return false;
      if (ex.has(it.user_id)) return false;
      return true;
    });
  }

  function confirmLines(kind, title) {
    var what = title || (kind === "draft" ? "Черновик" : "Запрос согласования");
    return {
      what: what,
      will: "Сотрудник получит уведомление в колокольчик ЛК и в бот и согласует вместо вас",
      you: "Напомнить или вернуть согласование себе, пока решения нет",
    };
  }

  var api = {
    initialState: initialState,
    canShowHandoffButton: canShowHandoffButton,
    filterAssignees: filterAssignees,
    confirmLines: confirmLines,
  };

  global.OrkClaimHandoffUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);