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

  function renderChatSection(data, esc) {
    esc = esc || function (s) { return String(s ?? ""); };
    var chat = data.chat || {};
    var canWrite = Boolean(chat.can_write);
    var manual = data.manual_lead && data.manual_lead.active;
    var closed = Boolean(data.claim && data.claim.closed_at);
    var lifecycle = data.lifecycle_mode;
    var messages = data.chat_messages || [];
    var responder = data.chat_responder || {};
    var head =
      '<p class="ork-muted">Отвечает: ' +
      esc(responder.title || "агент") +
      ", агент этапа «" +
      esc(responder.stage_title || "") +
      "».</p>";
    var list;
    if (messages.length) {
      var prevStage = "";
      list =
        '<div class="ork-chat-thread" id="ork-chat-thread">' +
        messages
          .map(function (m) {
            var dividers = "";
            if (m.stage_title && prevStage && prevStage !== m.stage_title) {
              dividers =
                '<div class="ork-chat-stage-divider ork-muted">' + esc(m.stage_title) + "</div>";
            }
            if (m.stage_title) prevStage = m.stage_title;
            var side = m.author_kind === "human" ? "ork-chat-msg--human" : "ork-chat-msg--agent";
            var when = m.created_at ? new Date(m.created_at).toLocaleString("ru-RU") : "";
            return (
              dividers +
              '<div class="ork-chat-msg ' +
              side +
              '"><div class="ork-chat-msg__meta">' +
              esc(m.author_name) +
              " · " +
              esc(m.author_role_label) +
              (when ? " · " + esc(when) : "") +
              '</div><div class="ork-chat-msg__text">' +
              esc(m.text) +
              "</div></div>"
            );
          })
          .join("") +
        "</div>";
    } else {
      list = "<p class=\"ork-muted\">Сообщений пока нет.</p>";
    }
    var composer = "";
    if (manual) {
      composer = '<p class="ork-muted">Рекламацию ведут вручную, агент не подключён.</p>';
    } else if (lifecycle !== "active" || closed) {
      composer =
        '<p class="ork-muted">Рекламация закрыта. ' +
        (messages.length ? "Переписка сохранена." : "Переписки с агентом не было.") +
        "</p>";
    } else if (canWrite) {
      composer =
        '<label class="ork-field"><span class="ork-field__label">Сообщение агенту</span>' +
        '<textarea class="field__input ork-chat-input" id="ork-chat-input" rows="3" maxlength="4000"></textarea></label>' +
        '<button type="button" class="workspace-button workspace-button--primary ork-chat-send" id="ork-chat-send">Отправить</button>' +
        '<p class="ork-muted">Агент ответит здесь. Клиенту и фабрике он ничего не отправит без согласования.</p>';
    } else {
      composer =
        '<p class="ork-muted">Писать агенту могут ответственный этапа, координатор и администратор.</p>';
    }
    return head + list + composer;
  }

  global.OrkClaimChatUi = {
    chatSectionTitle: chatSectionTitle,
    renderChatSection: renderChatSection,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = global.OrkClaimChatUi;
  }
})(typeof window !== "undefined" ? window : globalThis);