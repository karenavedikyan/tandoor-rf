(function (global) {
  "use strict";

  function btnInner(icon, label, escFn) {
    var ico = icon
      ? '<span class="ork-act-btn-ico ork-act-btn-ico--' + icon + '" aria-hidden="true"></span>'
      : "";
    return '<span class="ork-act-btn__inner">' + ico + "<span>" + escFn(label) + "</span></span>";
  }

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
      remindDone: false,
      busy: false,
      assigneeQ: "",
    };
  }

  function canShowHandoffButton(input) {
    input = input || {};
    if (input.closed || input.archived || input.deleted) return false;
    if (input.isExpert) return false;
    if (input.expertWaiting) return false;
    if (input.state === "your_turn_approval" && input.mineApprovalId) return true;
    if (input.state === "your_turn_draft" && input.draftKind && !input.linkedApproval) return true;
    if (input.state === "wait_approval" && input.canEscalateHandoff && input.pendingApprovalId) return true;
    return false;
  }

  function filterAssignees(items, opts) {
    opts = opts || {};
    var viewerId = opts.viewerId || "";
    var excludeIds = opts.excludeIds || [];
    var q = String(opts.q || "").trim().toLowerCase();
    var ex = new Set(excludeIds.concat(viewerId ? [viewerId] : []));
    return (items || []).filter(function (it) {
      if (!it || !it.user_id) return false;
      if (ex.has(it.user_id)) return false;
      if (!q) return true;
      var hay = (it.full_name + " " + (it.subtitle || "")).toLowerCase();
      return hay.indexOf(q) >= 0;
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

  function firstOpenApprover(approval) {
    if (!approval || !approval.approvers) return null;
    for (var i = 0; i < approval.approvers.length; i++) {
      var a = approval.approvers[i];
      if (a && !a.decision && !a.closed_without_decision) {
        return {
          name: a.name,
          userId: a.userId || a.user_id,
          handed_off_by: a.handed_off_by || null,
        };
      }
    }
    return null;
  }

  function resolveHandoffContext(input) {
    input = input || {};
    var data = input.data || {};
    var pres = input.pres || {};
    var mine = input.mine || [];
    var c = (data.claim || {});
    var lifecycle = data.lifecycle_mode || "active";
    var closed = Boolean(c.closed_at) || lifecycle !== "active";
    var pendingApr = null;
    var openAppr = null;
    (data.approvals || []).forEach(function (a) {
      if (a.status === "pending" && !pendingApr) {
        pendingApr = a;
        openAppr = firstOpenApprover(a);
      }
    });
    var canEscalate = Boolean(data.can_edit_approval_route);
    if (!canEscalate && openAppr && openAppr.handed_off_by && input.viewerUserId === openAppr.handed_off_by) {
      canEscalate = true;
    }
    var draft = data.pending_draft_action;
    var ctx = {
      showButton: false,
      kind: "approval",
      pendingApprovalId: null,
      draftKind: null,
      excludeIds: [],
      confirmTitle: "",
      waitAssigneeName: "",
      handedOffBy: null,
      canReturnSelf: false,
      canRemind: false,
    };
    ctx.mode = pres.state === "wait_approval" ? "wait" : "yours";

    if (pres.state === "your_turn_approval" && mine.length) {
      var m = mine[0];
      ctx.showButton = canShowHandoffButton({
        closed: closed,
        state: pres.state,
        mineApprovalId: m.id,
        isExpert: data.isExpertViewer,
      });
      ctx.kind = "approval";
      ctx.pendingApprovalId = m.id;
      ctx.confirmTitle = m.question || "Запрос согласования";
      (m.approvers || []).forEach(function (ap) {
        if (!ap.decision && ap.userId) ctx.excludeIds.push(ap.userId);
      });
    } else if (pres.state === "your_turn_draft" && draft && !draft.linked_approval_id) {
      ctx.showButton = canShowHandoffButton({
        closed: closed,
        state: pres.state,
        draftKind: draft.kind,
        linkedApproval: draft.linked_approval_id,
        isExpert: data.isExpertViewer,
      });
      ctx.kind = "draft";
      ctx.draftKind = draft.kind;
      ctx.confirmTitle = (input.draftLabelForKind && input.draftLabelForKind(draft.kind)) || draft.kind;
    } else if (pres.state === "wait_approval" && pendingApr && openAppr) {
      ctx.showButton = canShowHandoffButton({
        closed: closed,
        state: pres.state,
        canEscalateHandoff: canEscalate,
        pendingApprovalId: pendingApr.id,
        isExpert: data.isExpertViewer,
      });
      ctx.kind = "approval";
      ctx.pendingApprovalId = pendingApr.id;
      ctx.confirmTitle = pendingApr.question || "Запрос согласования";
      ctx.waitAssigneeName = openAppr.name || "";
      ctx.handedOffBy = openAppr.handed_off_by || null;
      ctx.canReturnSelf = Boolean(openAppr.handed_off_by && input.viewerUserId === openAppr.handed_off_by);
      ctx.canRemind = canEscalate && input.viewerUserId !== openAppr.userId;
      if (openAppr.userId) ctx.excludeIds.push(openAppr.userId);
    }
    return ctx;
  }

  function renderWizard(state, ctx, assignees, esc, fmtTimeShort) {
    state = state || initialState();
    ctx = ctx || {};
    esc = esc || function (v) { return String(v == null ? "" : v); };
    fmtTimeShort = fmtTimeShort || function () { return ""; };

    if (state.step === "pick") {
      var filtered = filterAssignees(assignees, {
        viewerId: state.viewerUserId,
        excludeIds: ctx.excludeIds,
        q: state.assigneeQ,
      });
      var list = filtered
        .map(function (u) {
          return (
            '<button type="button" class="ork-handoff__pick" data-handoff-pick="' +
            esc(u.user_id) +
            '" data-handoff-name="' +
            esc(u.full_name) +
            '" data-handoff-sub="' +
            esc(u.subtitle || "") +
            '"><span class="ork-handoff__pick-name">' +
            esc(u.full_name) +
            "</span>" +
            (u.subtitle ? '<span class="ork-handoff__pick-sub">' + esc(u.subtitle) + "</span>" : "") +
            "</button>"
          );
        })
        .join("");
      return (
        '<div class="ork-handoff ork-handoff--pick" id="ork-handoff-wizard">' +
        '<p class="ork-handoff__title">Кому передать</p>' +
        '<input type="search" class="field__input ork-handoff__search" id="ork-handoff-search" placeholder="Сотрудник" value="' +
        esc(state.assigneeQ || "") +
        '" autocomplete="off" />' +
        '<div class="ork-handoff__list">' +
        list +
        "</div>" +
        '<button type="button" class="workspace-button workspace-button--secondary ork-handoff__cancel" data-handoff-cancel>Отмена</button>' +
        (state.error ? '<p class="ork-handoff__err">' + esc(state.error) + "</p>" : "") +
        "</div>"
      );
    }

    if (state.step === "confirm" && state.targetName) {
      var lines = confirmLines(state.kind || ctx.kind, state.confirmTitle || ctx.confirmTitle);
      return (
        '<div class="ork-handoff ork-handoff--confirm" id="ork-handoff-wizard">' +
        '<p class="ork-handoff__title">Передать: <strong>' +
        esc(state.targetName) +
        "</strong>" +
        (state.targetSubtitle ? '<span class="ork-muted">, ' + esc(state.targetSubtitle) + "</span>" : "") +
        "</p>" +
        '<dl class="ork-handoff__confirm-dl">' +
        "<dt>Что передаётся</dt><dd>" +
        esc(lines.what) +
        "</dd>" +
        "<dt>Что будет</dt><dd>" +
        esc(lines.will) +
        "</dd>" +
        "<dt>Вы сможете</dt><dd>" +
        esc(lines.you) +
        "</dd></dl>" +
        '<div class="ork-handoff__actions">' +
        '<button type="button" class="workspace-button workspace-button--primary" data-handoff-commit' +
        (state.busy ? " disabled" : "") +
        ">Передать</button>" +
        '<button type="button" class="workspace-button workspace-button--secondary" data-handoff-back' +
        (state.busy ? " disabled" : "") +
        ">Назад</button>" +
        "</div>" +
        (state.error ? '<p class="ork-handoff__err">' + esc(state.error) + "</p>" : "") +
        "</div>"
      );
    }

    if (state.step === "done") {
      var who = state.doneAssigneeName || ctx.waitAssigneeName || "";
      var when = state.doneAt ? fmtTimeShort(state.doneAt) : "";
      return (
        '<div class="ork-handoff ork-handoff--done" id="ork-handoff-wizard">' +
        '<p class="ork-handoff__done"><span class="ork-handoff__done-ico ork-act-btn-ico ork-act-btn-ico--check" aria-hidden="true"></span> Ждём: <strong>' +
        esc(who) +
        "</strong>" +
        (when ? '<span class="ork-muted"> · ' + esc(when) + "</span>" : "") +
        "</p>" +
        '<div class="ork-handoff__actions">' +
        (ctx.canRemind !== false
          ? '<button type="button" class="workspace-button workspace-button--secondary" data-handoff-remind' +
            (state.remindDone || state.busy ? " disabled" : "") +
            ">" +
            (state.remindDone ? "Напоминание отправлено" : btnInner("bell", "Напомнить", esc)) +
            "</button>"
          : "") +
        (ctx.canReturnSelf
          ? '<button type="button" class="workspace-button workspace-button--secondary" data-handoff-return' +
            (state.busy ? " disabled" : "") +
            ">Вернуть себе</button>"
          : "") +
        '<button type="button" class="workspace-button workspace-button--secondary" data-handoff-another' +
        (state.busy ? " disabled" : "") +
        ">" +
        btnInner("user-plus", "Передать другому", esc) +
        "</button>" +
        "</div>" +
        (state.error ? '<p class="ork-handoff__err">' + esc(state.error) + "</p>" : "") +
        "</div>"
      );
    }

    if (ctx.mode === "wait" && ctx.waitAssigneeName && state.step === "idle") {
      var waitState = Object.assign({}, state, { step: "done", doneAssigneeName: ctx.waitAssigneeName });
      return api.renderWizard(waitState, ctx, assignees, esc, fmtTimeShort);
    }

    if (ctx.showButton && state.step === "idle") {
      return (
        '<div class="ork-handoff ork-handoff--idle">' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-handoff-start>' +
        btnInner("user-plus", "Передать другому", esc) +
        "</button>" +
        "</div>"
      );
    }
    return "";
  }

  var api = {
    initialState: initialState,
    canShowHandoffButton: canShowHandoffButton,
    filterAssignees: filterAssignees,
    confirmLines: confirmLines,
    resolveHandoffContext: resolveHandoffContext,
    renderWizard: renderWizard,
    firstOpenApprover: firstOpenApprover,
  };

  global.OrkClaimHandoffUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);