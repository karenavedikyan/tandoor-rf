(function (global) {
  "use strict";

  function pluralRecords(n) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 14) return n + " записей";
    if (mod10 === 1) return n + " запись";
    if (mod10 >= 2 && mod10 <= 4) return n + " записи";
    return n + " записей";
  }

  function agentWorkSummary(agentWork) {
    var s = (agentWork && agentWork.summary) || {};
    var total = s.total || 0;
    if (!total) return "Работа агентов";
    var parts = [];
    if (total) parts.push(total + (total === 1 ? " агент" : total < 5 ? " агента" : " агентов"));
    var wait = s.waiting || 0;
    if (wait) parts.push(wait + " ждёт людей");
    return "Работа агентов · " + parts.join(" · ");
  }

  function approvalsSummary(approvals) {
    var list = approvals || [];
    if (!list.length) return "Согласования";
    var pending = 0;
    var ok = 0;
    list.forEach(function (a) {
      if (a.status === "pending") pending += 1;
      else if (a.status === "decided" && a.decision === "ok") ok += 1;
      else if (a.status === "decided") ok += 1;
    });
    var bits = [];
    if (pending) bits.push("ждём ответа: " + pending);
    if (ok) bits.push("согласовано: " + ok);
    return bits.length ? "Согласования · " + bits.join(" · ") : "Согласования";
  }

  function timelineSummary(events) {
    var n = (events || []).length;
    return n ? "Ход работы · " + pluralRecords(n) : "Ход работы";
  }

  function documentsSummary(count, b24FilesInTask) {
    var n = count || 0;
    if (n) return "Документы · файлов: " + n;
    if (b24FilesInTask) return "Документы · файлы в задаче Битрикс24";
    return "Документы";
  }

  function metaSummary(c) {
    c = c || {};
    var mgr = c.manager_name || "—";
  var region = c.fields && c.fields.region ? String(c.fields.region) : "";
    return region ? "Сведения · менеджер " + mgr + " · " + region : "Сведения · менеджер " + mgr;
  }

  function intakeSummary(intake) {
    intake = intake || {};
    if (intake.section_subtitle) return "Данные рекламации · " + intake.section_subtitle;
    return "Данные рекламации";
  }

  function chatSummary(chat) {
    chat = chat || {};
    var g = typeof globalThis !== "undefined" ? globalThis : {};
    if (g.OrkClaimChatUi && g.OrkClaimChatUi.chatSectionTitle) {
      return g.OrkClaimChatUi.chatSectionTitle(chat);
    }
    var n = chat.count || 0;
    return n ? "Чат с агентом · сообщений: " + n : "Чат с агентом";
  }

  function defaultSections(input) {
    input = input || {};
    var sections = [];
    sections.push({ id: "intake", title: intakeSummary(input.intake), defaultOpen: false });
    sections.push({ id: "chat", title: chatSummary(input.chat), defaultOpen: false });
    if (input.hasAgentWork !== false) {
      sections.push({ id: "agents", title: agentWorkSummary(input.agent_work), defaultOpen: false });
    }
    if (input.hasApprovals) {
      sections.push({ id: "approvals", title: approvalsSummary(input.approvals), defaultOpen: false });
    }
    sections.push({ id: "timeline", title: timelineSummary(input.events), defaultOpen: false });
    sections.push({ id: "analysis", title: "Анализ", defaultOpen: false });
    sections.push({
      id: "documents",
      title: documentsSummary(input.mediaCount, input.b24FilesInTask),
      defaultOpen: false,
    });
    sections.push({ id: "meta", title: metaSummary(input.claim), defaultOpen: false });
    if (input.hasExpert) sections.push({ id: "expert", title: "Запрос эксперту", defaultOpen: false });
    if (input.hasDrafts) sections.push({ id: "drafts", title: "Черновики агентов", defaultOpen: false });
    return sections;
  }

  var api = {
    intakeSummary: intakeSummary,
    chatSummary: chatSummary,
    agentWorkSummary: agentWorkSummary,
    approvalsSummary: approvalsSummary,
    timelineSummary: timelineSummary,
    documentsSummary: documentsSummary,
    metaSummary: metaSummary,
    defaultSections: defaultSections,
  };

  global.OrkClaimSectionsUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);