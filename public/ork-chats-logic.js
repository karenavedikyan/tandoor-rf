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
    var code = String(reason == null ? "" : reason).trim();
    if (code === "manual") return "Рекламацию ведут вручную, агент не подключён.";
    if (code === "no_right") return "Писать могут ответственный этапа, координатор и администратор.";
    if (code === "closed") return "Рекламация закрыта. Переписка сохранена.";
    if (!code) return "";
    return "Сейчас нельзя писать в чат этого этапа.";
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

  function workFeedFingerprint(feed, stages) {
    var f = feed || [];
    var s = stages || [];
    if (!f.length && !s.length) return "0";
    var lastF = f[f.length - 1];
    var lastS = s[s.length - 1];
    return (
      String(f.length) +
      "/" +
      String(s.length) +
      ":" +
      String((lastF && lastF.id) || "") +
      ":" +
      String((lastF && lastF.text) || "").slice(0, 40) +
      ":" +
      String((lastS && lastS.stage) || "")
    );
  }

  function feedFingerprint(messages, questions, feed, stages) {
    return (
      messagesFingerprint(messages) +
      "|" +
      questionsFingerprint(questions) +
      "|" +
      workFeedFingerprint(feed, stages)
    );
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

  function collapseStageDividers(items) {
    var out = [];
    var list = items || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].kind !== "stage") {
        out.push(list[i]);
        continue;
      }
      var j = i;
      while (j + 1 < list.length && list[j + 1].kind === "stage") j += 1;
      out.push(list[j]);
      i = j;
    }
    return out;
  }

  function mergeFeedItems(messages, questions, feed, stages, mode) {
    var view = mode === "all" ? "all" : "important";
    var items = [];
    (stages || []).forEach(function (st) {
      items.push({
        kind: "stage",
        sortMs: feedTimeMs(st.reached_at),
        tie: 0,
        data: st,
      });
    });
    (questions || []).forEach(function (q) {
      items.push({ kind: "question", sortMs: feedTimeMs(q.created_at), tie: 1, data: q });
    });
    (feed || []).forEach(function (row) {
      if (view === "important" && row.type === "work") return;
      items.push({
        kind: row.type === "work" ? "work" : "system",
        sortMs: feedTimeMs(row.created_at),
        tie: row.type === "work" ? 2 : 3,
        data: row,
      });
    });
    (messages || []).forEach(function (m) {
      items.push({ kind: "message", sortMs: feedTimeMs(m.created_at), tie: 4, data: m });
    });
    items.sort(function (a, b) {
      if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
      return a.tie - b.tie;
    });
    return collapseStageDividers(items);
  }

  function feedModeCounts(messages, questions, feed) {
    var msgs = (messages || []).length;
    var qs = (questions || []).length;
    var workRows = feed || [];
    var workN = 0;
    var importantN = msgs + qs;
    workRows.forEach(function (row) {
      if (row.type === "work") workN += 1;
      else importantN += 1;
    });
    return { all: importantN + workN, important: importantN };
  }

  function chatLogEmpty(messages, questions, feed, mode) {
    var merged = mergeFeedItems(messages, questions, feed, [], mode);
    return !merged.length;
  }

  function chatLogEmptyHint(messages, questions, feed) {
    if (chatLogEmpty(messages, questions, feed, "important")) {
      var onlyWork =
        !(messages || []).length &&
        !(questions || []).length &&
        (feed || []).length > 0 &&
        (feed || []).every(function (row) {
          return row.type === "work";
        });
      if (onlyWork) {
        return {
          title: "Важного пока нет",
          sub: 'Нажмите «Всё», чтобы увидеть работу агентов.',
        };
      }
    }
    return {
      title: "Сообщений пока нет",
      sub: "Напишите участникам общей группы.",
    };
  }

  var COPY_KEY_MSG = "msg:";
  var COPY_KEY_FEED_WORK = "feed-work:";

  function copyKeyForMessage(id) {
    return COPY_KEY_MSG + String(id);
  }

  function copyKeyForFeedWork(id) {
    return COPY_KEY_FEED_WORK + String(id);
  }

  function resolveChatCopyText(messages, feed, copyKey) {
    var key = String(copyKey || "");
    if (key.indexOf(COPY_KEY_MSG) === 0) {
      var mid = key.slice(COPY_KEY_MSG.length);
      var m = (messages || []).find(function (row) {
        return String(row.id) === mid;
      });
      return m ? String(m.text || "") : "";
    }
    if (key.indexOf(COPY_KEY_FEED_WORK) === 0) {
      var fid = key.slice(COPY_KEY_FEED_WORK.length);
      var w = (feed || []).find(function (row) {
        return String(row.id) === fid && row.type === "work";
      });
      return w ? String(w.text || "") : "";
    }
    return "";
  }

  function previewLine(author, text) {
    var a = (author || "").trim();
    var t = (text || "").trim();
    if (!t) return "";
    var line = a ? a + ": " + t : t;
    return line.length > 80 ? line.slice(0, 77) + "…" : line;
  }

  function chatRouteKey(route) {
    if (!route || route.kind === "common") return "common";
    if (route.kind === "dm" && route.agent) return "agent:" + String(route.agent);
    if (route.kind === "foreign" && route.thread_id != null) return "thread:" + String(route.thread_id);
    return "common";
  }

  function draftStoreKey(claimId, route) {
    return String(claimId || "") + "|" + chatRouteKey(route);
  }

  function parseUrlChatRoute(searchParams) {
    var agent = (searchParams.get("agent") || "").trim();
    var threadRaw = (searchParams.get("thread") || "").trim();
    if (threadRaw) {
      var tid = Number(threadRaw);
      if (Number.isFinite(tid) && tid > 0) return { kind: "foreign", thread_id: Math.floor(tid) };
    }
    if (agent) return { kind: "dm", agent: agent };
    return { kind: "common" };
  }

  function chatApiQuery(route) {
    if (route && route.kind === "dm" && route.agent) {
      return "?agent=" + encodeURIComponent(String(route.agent));
    }
    if (route && route.kind === "foreign" && route.thread_id != null) {
      return "?thread_id=" + encodeURIComponent(String(route.thread_id));
    }
    return "";
  }

  function routeMatchesSelection(route, rowKind, rowAgent, rowThreadId) {
    if (!route || route.kind === "common") return rowKind === "common";
    if (route.kind === "dm") return rowKind === "agent" && String(route.agent) === String(rowAgent);
    if (route.kind === "foreign") {
      return rowKind === "foreign" && String(route.thread_id) === String(rowThreadId);
    }
    return false;
  }

  function agentRowPreview(agent) {
    var lm = agent && agent.last_message;
    if (lm && String(lm.text || "").trim()) {
      var who = lm.from_agent ? String(agent.title || "Агент") : "Вы";
      return previewLine(who, lm.text);
    }
    if (agent && agent.leads_stage && agent.stage_title) {
      return "Ведёт этап «" + String(agent.stage_title) + "»";
    }
    return "Работал по рекламации";
  }

  function foreignRowPreview(row) {
    var lm = row && row.last_message;
    if (lm && String(lm.text || "").trim()) {
      var who = lm.from_agent ? String(row.agent_title || "Агент") : String(row.user_name || "Сотрудник");
      return previewLine(who, lm.text);
    }
    return "Сообщений пока нет";
  }

  function dmChatEmptyHint() {
    return {
      title: "Сообщений пока нет",
      sub: "Напишите агенту",
    };
  }

  function dmInputHint() {
    return "Переписку видите вы и администратор. Файлы прикладывайте в задачу Битрикс24.";
  }

  function foreignDmReadOnlyBanner() {
    return "Переписка сотрудника с агентом. Только чтение.";
  }

  function isGroupThread(chat) {
    return Boolean(chat && chat.thread && chat.thread.kind === "group");
  }

  function isDmChatView(route, chat) {
    if (!route || route.kind === "common") return false;
    if (isGroupThread(chat)) return false;
    if (route.kind === "dm") return true;
    if (route.kind === "foreign") {
      if (!chat || !chat.thread) return true;
      return chat.thread.kind === "dm";
    }
    return false;
  }

  function isThreadRoute(route) {
    return Boolean(route && route.kind === "foreign" && route.thread_id != null);
  }

  function groupRowPreview(row) {
    var lm = row && row.last_message;
    if (lm && String(lm.text || "").trim()) {
      var who = lm.from_agent ? String(lm.author_name || "Агент") : lm.mine ? "Вы" : String(lm.author_name || "Сотрудник");
      return previewLine(who, lm.text);
    }
    return "Сообщений пока нет";
  }

  function commonNavPreviewLine(lastMsg) {
    if (!lastMsg || !String(lastMsg.text || "").trim()) return { text: "Сообщений пока нет", at: null };
    var who = lastMsg.from_agent
      ? String(lastMsg.author_name || "Агент")
      : lastMsg.mine
        ? "Вы"
        : String(lastMsg.author_name || "Сотрудник");
    return { text: previewLine(who, lastMsg.text), at: lastMsg.created_at || null };
  }

  function agentBadgeLabel(agent) {
    if (agent && agent.leads_stage) return "ведёт этап";
    if (agent && agent.in_claim) return "в рекламации";
    return "";
  }

  function userBadgeLabel(user) {
    if (user && user.is_responsible) return "ответственный";
    if (user && user.role_label) return String(user.role_label);
    return "";
  }

  function groupMembersLine(members, maxLen) {
    var list = members || [];
    var names = list
      .map(function (m) {
        return String(m.title || m.full_name || m.code || "").trim();
      })
      .filter(Boolean);
    var line = names.join(", ");
    var cap = typeof maxLen === "number" ? maxLen : 80;
    if (line.length <= cap) return line;
    return line.slice(0, cap - 1) + "…";
  }

  function modalSelectionError(mode) {
    if (mode === "convert") return "Отметьте, кого добавить.";
    return "Отметьте хотя бы одного агента или сотрудника.";
  }

  function groupChatMetaFingerprint(chat) {
    if (!chat || !chat.thread) return "none";
    var t = chat.thread;
    var mem = (t.members || [])
      .map(function (m) {
        return String(m.kind) + ":" + String(m.code || m.user_id || "") + ":" + String(Boolean(m.is_creator));
      })
      .join(";");
    return (
      String(t.id) +
      ":" +
      String(t.title || "") +
      ":" +
      String(Boolean(t.read_only)) +
      ":" +
      String(Boolean(t.can_edit)) +
      ":" +
      String(Boolean(t.can_delete)) +
      ":" +
      mem +
      ":" +
      String(Boolean(chat.can_write)) +
      ":" +
      String(chat.cannot_write_reason || "")
    );
  }

  function groupChatEmptyHint() {
    return {
      title: "Сообщений пока нет",
      sub: "Напишите первое сообщение. Его получат все участники группы.",
    };
  }

  function groupInputHint() {
    return "Сообщение получат все участники группы. Файлы прикладывайте в задачу Битрикс24.";
  }

  function groupReadOnlyBanner() {
    return "Группа сотрудников. Только чтение.";
  }

  function threadsFingerprint(threads) {
    if (!threads) return "none";
    var agents = threads.agents || [];
    var foreign = threads.foreign_dms || [];
    var groups = threads.groups || [];
    var a = agents
      .map(function (row) {
        var lm = row.last_message;
        return (
          String(row.code) +
          ":" +
          String(row.leads_stage) +
          ":" +
          String((lm && lm.text) || "").slice(0, 40) +
          ":" +
          String((lm && lm.created_at) || "")
        );
      })
      .join(";");
    var f = foreign
      .map(function (row) {
        var lm = row.last_message;
        return (
          String(row.thread_id) +
          ":" +
          String((lm && lm.text) || "").slice(0, 40) +
          ":" +
          String((lm && lm.created_at) || "")
        );
      })
      .join(";");
    var g = groups
      .map(function (row) {
        var lm = row.last_message;
        return (
          String(row.thread_id) +
          ":" +
          String(row.title || "").slice(0, 20) +
          ":" +
          String(row.is_member) +
          ":" +
          String((lm && lm.text) || "").slice(0, 40) +
          ":" +
          String((lm && lm.created_at) || "")
        );
      })
      .join(";");
    return String(agents.length) + "/" + String(foreign.length) + "/" + String(groups.length) + "|" + a + "|" + f + "|" + g;
  }

  function dmChatMetaFingerprint(chat) {
    if (!chat || !chat.thread) return "none";
    var t = chat.thread;
    return (
      String(t.id) +
      ":" +
      String(t.agent_code || "") +
      ":" +
      String(Boolean(t.read_only)) +
      ":" +
      String(Boolean(chat.can_write)) +
      ":" +
      String(chat.cannot_write_reason || "")
    );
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
    workFeedFingerprint: workFeedFingerprint,
    qUiFingerprint: qUiFingerprint,
    draftAfterSuccessfulSend: draftAfterSuccessfulSend,
    mergeFeedItems: mergeFeedItems,
    feedModeCounts: feedModeCounts,
    chatLogEmpty: chatLogEmpty,
    chatLogEmptyHint: chatLogEmptyHint,
    collapseStageDividers: collapseStageDividers,
    copyKeyForMessage: copyKeyForMessage,
    copyKeyForFeedWork: copyKeyForFeedWork,
    resolveChatCopyText: resolveChatCopyText,
    chatRouteKey: chatRouteKey,
    draftStoreKey: draftStoreKey,
    parseUrlChatRoute: parseUrlChatRoute,
    chatApiQuery: chatApiQuery,
    routeMatchesSelection: routeMatchesSelection,
    agentRowPreview: agentRowPreview,
    foreignRowPreview: foreignRowPreview,
    dmChatEmptyHint: dmChatEmptyHint,
    dmInputHint: dmInputHint,
    foreignDmReadOnlyBanner: foreignDmReadOnlyBanner,
    isGroupThread: isGroupThread,
    isDmChatView: isDmChatView,
    isThreadRoute: isThreadRoute,
    groupRowPreview: groupRowPreview,
    commonNavPreviewLine: commonNavPreviewLine,
    agentBadgeLabel: agentBadgeLabel,
    userBadgeLabel: userBadgeLabel,
    groupMembersLine: groupMembersLine,
    modalSelectionError: modalSelectionError,
    groupChatMetaFingerprint: groupChatMetaFingerprint,
    groupChatEmptyHint: groupChatEmptyHint,
    groupInputHint: groupInputHint,
    groupReadOnlyBanner: groupReadOnlyBanner,
    threadsFingerprint: threadsFingerprint,
    dmChatMetaFingerprint: dmChatMetaFingerprint,
  };
})(typeof window !== "undefined" ? window : globalThis);