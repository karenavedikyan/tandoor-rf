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

  var SUBTASK_B24_TIMELINE_KINDS = {
    b24_subtask_completed: true,
    b24_subtask_files: true,
    b24_subtask_created: true,
    b24_subtask_failed: true,
    b24_attachments_loaded: true,
    b24_attachments_failed: true,
  };

  function subtaskB24TaskIdFromPayload(payload) {
    if (!payload || typeof payload !== "object") return null;
    var raw = payload.subtask_b24_task_id;
    if (raw === null || raw === undefined || raw === "") return null;
    var n = Number(String(raw).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** Whether a claim event row belongs in the «Ход работы» feed (not comments-only mode). */
  function claimTimelineIncludesEvent(e, commentsOnly, standardKinds) {
    if (!e || !e.kind) return false;
    if (commentsOnly) return e.kind === "comment";
    if (standardKinds && standardKinds[e.kind]) return true;
    if (e.kind === "b24_comment") return subtaskB24TaskIdFromPayload(e.payload) != null;
    return Boolean(SUBTASK_B24_TIMELINE_KINDS[e.kind]);
  }

  var B24_ATTACHMENTS_IN_TASK_LABEL = "вложения в задаче Битрикс24";

  function b24EventHasAttachmentSignals(e) {
    var p = e && e.payload;
    if (!p || typeof p !== "object") return false;
    var ac = Number(p.attachment_count || 0);
    var uc = Number(p.unresolved_attachment_count || 0);
    return (Number.isFinite(ac) && ac > 0) || (Number.isFinite(uc) && uc > 0);
  }

  function stripB24AttachmentNote(text) {
    return String(text || "")
      .replace(/\s*\(вложений:[^)]*\)\s*$/u, "")
      .trim();
  }

  function withB24AttachmentsInTaskLine(body, e) {
    if (!b24EventHasAttachmentSignals(e)) return body;
    if (!body) return B24_ATTACHMENTS_IN_TASK_LABEL;
    if (body.indexOf(B24_ATTACHMENTS_IN_TASK_LABEL) >= 0) return body;
    return body + "\n" + B24_ATTACHMENTS_IN_TASK_LABEL;
  }

  function parseSubtaskB24CommentDisplay(e) {
    var raw = String((e && e.text) || "").trim();
    var actor = String((e && e.actor_label) || "").trim();
    var m = raw.match(/^Подзадача «(.+)»: (.+)$/);
    if (!m) return { title: actor || "Битрикс24", body: raw };
    var subtaskTitle = m[1];
    var rest = m[2];
    var body = rest;
    if (actor) {
      var prefix = actor + ":";
      if (rest.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
        body = rest.slice(prefix.length).trim();
      }
    }
    body = stripB24AttachmentNote(body);
    body = withB24AttachmentsInTaskLine(body, e);
    return { title: "Подзадача «" + subtaskTitle + "»", body: body };
  }

  function timelineEventHeadline(e) {
    if (!e) return null;
    if (e.kind === "b24_comment" && subtaskB24TaskIdFromPayload(e.payload) != null) {
      return parseSubtaskB24CommentDisplay(e).title;
    }
    if (
      e.kind === "b24_subtask_completed" ||
      e.kind === "b24_subtask_files" ||
      e.kind === "b24_attachments_loaded" ||
      e.kind === "b24_attachments_failed"
    ) {
      return "Битрикс24";
    }
    if (e.kind === "b24_subtask_created" || e.kind === "b24_subtask_failed") {
      var label = String(e.actor_label || "").trim();
      return label || "ИИ-агент ОРК";
    }
    return null;
  }

  function timelineEventBody(e) {
    if (!e) return null;
    if (e.kind === "b24_comment" && subtaskB24TaskIdFromPayload(e.payload) == null) {
      var mainText = stripB24AttachmentNote(String(e.text || "").trim());
      return withB24AttachmentsInTaskLine(mainText, e);
    }
    if (e.kind === "b24_comment" && subtaskB24TaskIdFromPayload(e.payload) != null) {
      var actor = String(e.actor_label || "").trim();
      var parsed = parseSubtaskB24CommentDisplay(e);
      if (actor && parsed.body && parsed.body.indexOf(actor + ":") !== 0) {
        return actor + ": " + parsed.body;
      }
      return parsed.body;
    }
    if (SUBTASK_B24_TIMELINE_KINDS[e.kind]) {
      return String(e.text || "").trim();
    }
    return null;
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
    claimTimelineIncludesEvent: claimTimelineIncludesEvent,
    timelineEventHeadline: timelineEventHeadline,
    timelineEventBody: timelineEventBody,
    parseSubtaskB24CommentDisplay: parseSubtaskB24CommentDisplay,
  };
  global.OrkClaimTimelineUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);