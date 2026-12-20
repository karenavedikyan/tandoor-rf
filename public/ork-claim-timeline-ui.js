(function (global) {
  "use strict";

  var ROUTE_MERGE_MS = 10 * 60 * 1000;

  function pluralRouteChanges(n) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 14) return n + " изменений";
    if (mod10 === 1) return n + " изменение";
    if (mod10 >= 2 && mod10 <= 4) return n + " изменения";
    return n + " изменений";
  }

  function findApproval(approvals, approvalId) {
    if (!approvalId || !approvals || !approvals.length) return null;
    for (var i = 0; i < approvals.length; i++) {
      if (approvals[i] && approvals[i].id === approvalId) return approvals[i];
    }
    return null;
  }

  function approvalCreatedHeadline(event, approvals) {
    var ap = findApproval(approvals, event && event.approval_id);
    if (ap && ap.mine) return "Запрошено ваше решение";
    if (ap && ap.approvers && ap.approvers.length) {
      var names = ap.approvers.map(function (a) { return (a && a.name) || ""; }).filter(Boolean);
      if (names.length) return "Запрошено решение: " + names.join(", ");
    }
    return "Запрошено решение";
  }

  function approvalCreatedBody(event) {
    var q = String((event && event.text) || "").trim();
    if (q) return q;
    return "Запрос пришёл в ЛК и в мессенджер.";
  }

  function timelineItemKey(item) {
    if (!item) return "";
    if (item.eventId) return "e:" + item.eventId;
    if (item.eventKind === "agent_block" && item.agentCode) {
      return "b:" + item.agentCode + ":" + (item.at || "");
    }
    return "k:" + (item.eventKind || "x") + ":" + (item.at || "") + ":" + (item.title || "").slice(0, 40);
  }

  function isRouteChangeKind(item) {
    return item && item.eventKind === "approval_route_changed";
  }

  /** Newest-first items → display rows (groups consecutive route edits within 10 min). */
  function packTimelineRows(items) {
    var rows = [];
    var list = items || [];
    var i = 0;
    while (i < list.length) {
      if (!isRouteChangeKind(list[i])) {
        rows.push({ type: "single", item: list[i], key: timelineItemKey(list[i]) });
        i += 1;
        continue;
      }
      var group = [list[i]];
      var j = i + 1;
      while (j < list.length && isRouteChangeKind(list[j])) {
        var tNew = new Date(list[j - 1].at || 0).getTime();
        var tOld = new Date(list[j].at || 0).getTime();
        if (!(tNew - tOld <= ROUTE_MERGE_MS)) break;
        group.push(list[j]);
        j += 1;
      }
      if (group.length === 1) {
        rows.push({ type: "single", item: group[0], key: timelineItemKey(group[0]) });
      } else {
        rows.push({
          type: "route-group",
          lead: group[0],
          rest: group.slice(1),
          key: "rg:" + timelineItemKey(group[0]),
          count: group.length - 1,
        });
      }
      i = j;
    }
    return rows;
  }

  function stageCodeFromEvent(event) {
    if (!event) return "";
    var p = event.payload || {};
    var fromPayload = String(p.stage || p.stage_code || "").trim();
    if (fromPayload) return fromPayload;
    var text = String(event.text || "").trim();
    if (/^[PMF]\d([–-][PMF]\d)?$/i.test(text) || /^P\d$/i.test(text)) return text.toUpperCase();
    return text;
  }

  function resolveTimelineNav(item, canViewApprovalRoute) {
    if (!item) return null;
    var kind = item.eventKind;
    if (kind === "agent_block" || (!kind && item.agentCode)) {
      return {
        pane: "work",
        approvalsTab: null,
        timelineMode: null,
        scrollTo: "#ork-claim-agents",
        agentCode: item.agentCode || null,
        highlight: item.agentCode
          ? '.ork-agent-work-row[data-agent-code="' + item.agentCode + '"]'
          : null,
        flashRoot: "#ork-claim-agents",
        labelPrefix: "Перейти",
      };
    }
    if (!kind) return null;
    if (kind === "approval_created" || kind === "approval_decision" || kind === "approval_requested_human") {
      return {
        pane: "work",
        approvalsTab: "requests",
        timelineMode: null,
        scrollTo: "#ork-claim-approvals",
        highlight: item.approvalId ? '[data-approval-id="' + item.approvalId + '"]' : null,
        flashRoot: "#ork-claim-approvals",
        labelPrefix: "Открыть согласование",
      };
    }
    if (kind === "approval_route_changed") {
      var p = item.payload || {};
      var actionCode = p.action_code ? String(p.action_code) : "";
      var stageCode = p.stage_code ? String(p.stage_code) : "";
      return {
        pane: "work",
        approvalsTab: canViewApprovalRoute ? "path" : "requests",
        timelineMode: null,
        needRoutePanel: canViewApprovalRoute,
        scrollTo: "#ork-claim-approvals",
        highlight: actionCode
          ? '[data-route-step="' + actionCode + '"]'
          : stageCode
            ? '[data-route-stage="' + stageCode + '"]'
            : null,
        flashRoot: "#ork-claim-approvals",
        labelPrefix: "Открыть согласование",
      };
    }
    if (kind === "agent_log") {
      return {
        pane: "work",
        approvalsTab: null,
        timelineMode: null,
        scrollTo: "#ork-claim-agents",
        agentCode: item.agentCode || null,
        highlight: item.agentCode
          ? '.ork-agent-work-row[data-agent-code="' + item.agentCode + '"]'
          : null,
        flashRoot: "#ork-claim-agents",
        labelPrefix: "Перейти",
      };
    }
    if (kind === "draft_decided") {
      return {
        pane: "work",
        approvalsTab: null,
        timelineMode: null,
        scrollTo: "#ork-claim-drafts",
        highlight: null,
        flashRoot: "#ork-claim-drafts",
        labelPrefix: "Перейти",
      };
    }
    if (kind === "claim_stage_human") {
      var code = stageCodeFromEvent(item.rawEvent || { payload: item.payload, text: item.text });
      return {
        pane: "work",
        approvalsTab: null,
        timelineMode: null,
        scrollTo: ".ork-stage-scale-wrap",
        highlight: code ? '.ork-stage-scale__btn[data-stage-code="' + code + '"]' : null,
        flashRoot: ".ork-stage-scale-wrap",
        labelPrefix: "Перейти",
      };
    }
    if (kind === "comment" || kind === "expert_requested" || kind === "expert_answered") {
      return {
        pane: null,
        approvalsTab: null,
        timelineMode: "comments",
        scrollTo: "#ork-timeline-card",
        highlight: null,
        flashRoot: "#ork-timeline-card",
        labelPrefix: "Перейти",
      };
    }
    return null;
  }

  function navAriaLabel(nav, title) {
    var head = (nav && nav.labelPrefix) || "Перейти";
    return head + ": " + String(title || "").trim();
  }

  var api = {
    ROUTE_MERGE_MS: ROUTE_MERGE_MS,
    pluralRouteChanges: pluralRouteChanges,
    approvalCreatedHeadline: approvalCreatedHeadline,
    approvalCreatedBody: approvalCreatedBody,
    packTimelineRows: packTimelineRows,
    timelineItemKey: timelineItemKey,
    resolveTimelineNav: resolveTimelineNav,
    navAriaLabel: navAriaLabel,
    stageCodeFromEvent: stageCodeFromEvent,
    findApproval: findApproval,
  };
  global.OrkClaimTimelineUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);