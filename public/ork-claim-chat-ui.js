(function (global) {
  "use strict";

  function chatSectionTitle(chat) {
    chat = chat || {};
    var n = chat.count || 0;
    if (!n) {
      return chat.can_write
        ? "Чат с агентом · напишите агенту, который ведёт этап"
        : "Чат с агентом · сообщений нет";
    }
    if (chat.last_author_kind === "agent") return "Чат с агентом · сообщений: " + n + " · агент ответил";
    return "Чат с агентом · сообщений: " + n + " · ждём ответ агента";
  }

  function formatMsgWhen(created_at) {
    if (!created_at) return "";
    var cd = new Date(created_at);
    if (Number.isNaN(cd.getTime())) return "";
    return cd.toLocaleString("ru-RU", {
      timeZone: "Europe/Moscow",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function chatEmptyHint(input) {
    input = input || {};
    var chat = input.chat || {};
    var messages = input.chat_messages || [];
    var manual = input.manual_lead && input.manual_lead.active;
    var closed = Boolean(input.claim && input.claim.closed_at);
    var lifecycle = input.lifecycle_mode;
    var canWrite = Boolean(chat.can_write);
    if (manual) {
      return messages.length ? "Сообщений в чате: " + messages.length + "." : "Сообщений пока нет.";
    }
    if (lifecycle !== "active" || closed) {
      if (!messages.length) return "Сообщений пока нет.";
      return "Переписка сохранена.";
    }
    if (canWrite) {
      return "Сообщений пока нет. Напишите агенту, если нужно что-то уточнить, поправить или подтолкнуть.";
    }
    return "Сообщений пока нет.";
  }

  function linkMsgText(text, esc) {
    var tl = global.OrkTextLinks;
    if (tl && typeof tl.linkifyDisplayText === "function") {
      return tl.linkifyDisplayText(text, esc);
    }
    return esc(text);
  }

  function renderChatMessageHtml(m, esc, prevStage) {
    var dividers = "";
    if (m.stage_title && prevStage && prevStage !== m.stage_title) {
      dividers = '<div class="ork-chat-stage-divider ork-muted">' + esc(m.stage_title) + "</div>";
    }
    var stage = m.stage_title || prevStage;
    var side = m.author_kind === "human" ? "ork-chat-msg--human" : "ork-chat-msg--agent";
    var when = formatMsgWhen(m.created_at);
    var role = esc(m.author_role_label || "");
    return (
      dividers +
      '<div class="ork-chat-msg ' +
      side +
      '" data-chat-msg-id="' +
      esc(String(m.id)) +
      '"><div class="ork-chat-msg__meta"><strong class="ork-chat-msg__name">' +
      esc(m.author_name) +
      '</strong><span class="ork-chat-msg__role">' +
      role +
      "</span>" +
      (when ? '<span class="ork-chat-msg__time">' + esc(when) + "</span>" : "") +
      '</div><div class="ork-chat-msg__text">' +
      linkMsgText(m.text, esc) +
      "</div></div>"
    );
  }

  function renderChatThreadInner(messages, esc, emptyHint) {
    esc = esc || function (s) {
      return String(s ?? "");
    };
    messages = messages || [];
    if (!messages.length) {
      return '<p class="ork-chat-empty ork-muted">' + esc(emptyHint || "Сообщений пока нет.") + "</p>";
    }
    var prevStage = "";
    var html = "";
    messages.forEach(function (m) {
      var chunk = renderChatMessageHtml(m, esc, prevStage);
      if (m.stage_title) prevStage = m.stage_title;
      html += chunk;
    });
    return html;
  }

  function renderChatSection(data, esc) {
    esc = esc || function (s) {
      return String(s ?? "");
    };
    var chat = data.chat || {};
    var canWrite = Boolean(chat.can_write);
    var manual = data.manual_lead && data.manual_lead.active;
    var closed = Boolean(data.claim && data.claim.closed_at);
    var lifecycle = data.lifecycle_mode;
    var messages = data.chat_messages || [];
    var responder = data.chat_responder || {};
    var emptyHint = chatEmptyHint(data);
    var head = "";
    if (!manual) {
      head =
        '<p class="ork-muted">Отвечает: ' +
        esc(responder.title || "агент") +
        ", агент этапа «" +
        esc(responder.stage_title || "") +
        "».</p>";
    }
    var list =
      '<div class="ork-chat-thread" id="ork-chat-thread" aria-live="polite">' +
      renderChatThreadInner(messages, esc, emptyHint) +
      "</div>";
    var composer = "";
    if (manual) {
      composer = '<p class="ork-muted">Рекламацию ведут вручную, агент не подключён.</p>';
    } else if (lifecycle !== "active" || closed) {
      composer = messages.length
        ? '<p class="ork-muted">Рекламация закрыта. Переписка сохранена.</p>'
        : '<p class="ork-muted">Рекламация закрыта. Переписки с агентом не было.</p>';
    } else if (canWrite) {
      composer =
        '<label class="ork-field"><span class="ork-field__label">Сообщение агенту</span>' +
        '<textarea class="field__input ork-chat-input" id="ork-chat-input" rows="3" maxlength="4000"></textarea></label>' +
        '<button type="button" class="workspace-button workspace-button--primary ork-chat-send" id="ork-chat-send">Отправить</button>' +
        '<p class="ork-muted">Агент ответит здесь. Клиенту и фабрике он ничего не отправит без согласования.</p>' +
        '<p class="ork-inline-error" id="ork-chat-error" role="alert"></p>';
    } else {
      composer =
        '<p class="ork-muted">Писать агенту могут ответственный этапа, координатор и администратор.</p>';
    }
    return head + list + composer;
  }

  global.OrkClaimChatUi = {
    chatSectionTitle: chatSectionTitle,
    renderChatSection: renderChatSection,
    renderChatThreadInner: renderChatThreadInner,
    chatEmptyHint: chatEmptyHint,
    formatMsgWhen: formatMsgWhen,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = global.OrkClaimChatUi;
  }
})(typeof window !== "undefined" ? window : globalThis);