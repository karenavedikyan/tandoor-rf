(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var logic = window.AgentChatLogic;
  var rootEl = document.getElementById("ac-root");
  var accessEl = document.getElementById("ac-access");
  if (!api || !shell || !rootEl || !logic) return;

  rootEl.addEventListener("click", function (ev) {
    var a = ev.target && ev.target.closest && ev.target.closest("a.ork-text-link");
    if (a) ev.stopPropagation();
  });

  var esc = shell.escapeHtml;
  function escLink(v) {
    var tl = window.OrkTextLinks;
    if (tl && typeof tl.linkifyDisplayText === "function") return tl.linkifyDisplayText(v, esc);
    return esc(v);
  }
  var ORIGIN = window.location.origin;
  var pollTimer = null;
  var scrollLogToBottomNext = false;

  var st = {
    agents: [],
    groups: [],
    messages: [],
    sel: "",
    pane: "list",
    menu: false,
    modal: null,
    toast: "",
    draft: "",
    err: "",
    name: "",
    roleNote: "",
    whenCall: "",
    perms: {
      ork_team: true,
      perm_read_claims: true,
      perm_write_stage_chat: false,
      perm_give_conclusion: true,
    },
    pick: [],
    signalUrl: "",
    signalToken: "",
    instruction: "",
    loading: false,
    copyFeedback: null,
  };

  var copyFeedbackClearTimer = null;

  function jsonHeaders() {
    return { Origin: ORIGIN, "Content-Type": "application/json" };
  }

  function ico(n) {
    return '<i data-lucide="' + n + '" aria-hidden="true"></i>';
  }

  var kindOf = logic.kindOf;
  var codeOf = logic.codeOf;
  var pluralAgents = logic.pluralAgents;
  var selectConversation = logic.selectConversation;

  function syncMobileLayout() {
    var layout = logic.mobileShellLayout(st.pane, wide());
    var shell = document.getElementById("ac-shell");
    if (shell) shell.className = layout.shellClass;
    document.body.classList.toggle("ac-chat-mobile-full", layout.mobileFull);
    fit();
  }

  function agentByCode(code) {
    return st.agents.find(function (a) {
      return a.code === code;
    });
  }
  function groupByCode(code) {
    return st.groups.find(function (g) {
      return g.code === code;
    });
  }

  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }

  function deliveryFoot(m, inGroup) {
    return logic.deliveryFoot(m, inGroup, ico);
  }

  function previewFor(key, row, fallback) {
    if (!row || !row.last_message_text) return fallback;
    var mine = row.last_message_text;
    return mine.length > 80 ? mine.slice(0, 77) + "…" : mine;
  }

  function rowHtml(key, title, icon, row, dot) {
    var active = st.sel === key;
    var un = (row && row.unread) || 0;
    var prev = previewFor(key, row, "Сообщений пока нет");
    return (
      '<button type="button" class="ac-row' +
      (active ? " is-sel" : "") +
      '" data-ac-sel="' +
      esc(key) +
      '">' +
      '<span class="ac-ava">' +
      ico(icon) +
      (dot === undefined ? "" : '<i class="ac-dot' + (dot ? " on" : "") + '"></i>') +
      "</span>" +
      '<span class="ac-rt"><strong>' +
      esc(title) +
      '</strong><span class="ac-time">' +
      esc(formatTime(row && row.last_message_at)) +
      "</span></span>" +
      '<span class="ac-rb"><span class="ac-prev">' +
      esc(prev) +
      "</span>" +
      (un ? '<b class="ac-un">' + un + "</b>" : "") +
      "</span></button>"
    );
  }

  function navHtml() {
    var al = st.agents.length
      ? st.agents
          .map(function (a) {
            var fresh = a.connection === "ещё не подключался";
            return rowHtml(
              "dm:" + a.code,
              a.name,
              "bot",
              a,
              a.online && !fresh,
            );
          })
          .join("")
      : '<p class="ac-none">Агентов пока нет.</p>';
    var gl = st.groups.length
      ? st.groups
          .map(function (g) {
            var sub =
              g.members && g.members.length
                ? pluralAgents(g.members.length) +
                  ": " +
                  g.members
                    .map(function (m) {
                      return m.name;
                    })
                    .join(", ")
                : "В группе нет агентов";
            return rowHtml("group:" + g.code, g.name, "users", g, undefined);
          })
          .join("")
      : '<p class="ac-none">Группа нужна, чтобы отправить одно сообщение сразу нескольким агентам.</p>';
    return (
      '<aside class="ac-nav"><div class="ac-scroll" id="ac-scroll">' +
      '<div class="ac-sec"><h3>Агенты<span>' +
      st.agents.length +
      '</span></h3><button type="button" class="ac-plus" data-ac-add="1">' +
      ico("plus") +
      'Добавить</button></div><div class="ac-rows">' +
      al +
      '</div><div class="ac-sec"><h3>Группы<span>' +
      st.groups.length +
      '</span></h3><button type="button" class="ac-plus" data-ac-gnew="1">' +
      ico("plus") +
      'Создать</button></div><div class="ac-rows">' +
      gl +
      "</div></div></aside>"
    );
  }

  function msgHtml(m, inGroup) {
    var mine = m.author && m.author.kind === "admin";
    var off = !mine && m.author && m.author.deleted;
    var stat = deliveryFoot(m, inGroup);
  var from =
      !mine && inGroup
        ? '<span class="ac-from">' +
          esc((m.author && m.author.name) || "Агент") +
          (off ? " · удалён" : "") +
          "</span>"
        : "";
    var grp =
      !inGroup && m.group_name
        ? '<span class="ac-grp">' + ico("users") + 'Группа «' + esc(m.group_name) + '»</span>'
        : "";
    return (
      '<div class="ac-msg' +
      (mine ? " is-me" : "") +
      (off ? " is-off" : "") +
      '">' +
      (!mine && inGroup ? '<span class="ac-ava ac-ava-s">' + ico("bot") + "</span>" : "") +
      '<div class="ac-stack">' +
      '<div class="ac-b">' +
      from +
      '<div class="ac-text">' +
      grp +
      escLink(m.text) +
      "</div></div>" +
      '<div class="ac-foot"><span class="ac-time">' +
      esc(formatTime(m.created_at)) +
      "</span>" +
      stat +
      logic.messageCopyButtonHtml(m.id, st.copyFeedback, Date.now(), ico) +
      "</div></div></div>"
    );
  }

  function menuHtml(isG, entity) {
    if (!st.menu || !entity) return "";
    if (isG) {
      return (
        '<div class="ac-menu" role="menu">' +
        '<button type="button" role="menuitem" data-ac-gedit="' +
        esc(entity.id) +
        '">' +
        ico("users") +
        "Изменить состав</button>" +
        '<button type="button" role="menuitem" class="is-bad" data-ac-gdel="' +
        esc(entity.id) +
        '">' +
        ico("trash-2") +
        "Удалить группу</button></div>"
      );
    }
    var items = "";
    if (!entity.builtin) {
      items +=
        '<button type="button" role="menuitem" data-ac-edit="' +
        esc(entity.id) +
        '">' +
        ico("settings-2") +
        "Изменить</button>";
      items +=
        '<button type="button" role="menuitem" data-ac-instr="' +
        esc(entity.id) +
        '">' +
        ico("file-text") +
        "Инструкция</button>";
      items +=
        '<button type="button" role="menuitem" data-ac-rekey="' +
        esc(entity.id) +
        '">' +
        ico("key-round") +
        "Новый ключ</button>";
      items +=
        '<button type="button" role="menuitem" class="is-bad" data-ac-rm="' +
        esc(entity.id) +
        '">' +
        ico("trash-2") +
        "Удалить агента</button>";
    }
    return items ? '<div class="ac-menu" role="menu">' + items + "</div>" : "";
  }

  function chatContext() {
    var isG = kindOf(st.sel) === "group";
    var code = codeOf(st.sel);
    var a = isG ? null : agentByCode(code);
    var g = isG ? groupByCode(code) : null;
    if (!a && !g) return null;
    return {
      isG: isG,
      a: a,
      g: g,
      title: isG ? g.name : a.name,
      sub: isG
        ? esc(
            g.members && g.members.length
              ? pluralAgents(g.members.length) +
                  ": " +
                  g.members
                    .map(function (m) {
                      return m.name;
                    })
                    .join(", ")
              : "В группе нет агентов",
          )
        : '<i class="ac-live' +
          (a.online && a.connection !== "ещё не подключался" ? " on" : "") +
          '"></i>' +
          esc(a.connection) +
          (a.role_note ? " · " + esc(a.role_note.toLowerCase()) : ""),
      locked: isG && (!g.members || !g.members.length),
      showMenu: Boolean(isG || (a && !a.builtin)),
      ph: isG ? "Сообщение группе" : "Сообщение агенту",
    };
  }

  function chatLogBodyHtml(isG) {
    return st.messages.length
      ? '<div class="ac-sys"><span>Сегодня</span></div>' + st.messages.map(function (m) { return msgHtml(m, isG); }).join("")
      : '<div class="ac-blank">' +
          ico(isG ? "users" : "bot") +
          "<strong>Сообщений пока нет</strong><span>" +
          (isG ? "Сообщение получит каждый агент группы." : "Сообщение получит только этот агент.") +
          "</span></div>";
  }

  function chatTopHtml(ctx) {
    return (
      '<header class="ac-top">' +
      '<button type="button" class="ac-ib ac-back" data-ac-back="1" aria-label="Назад">' +
      ico("arrow-left") +
      "</button>" +
      '<span class="ac-ava">' +
      ico(ctx.isG ? "users" : "bot") +
      "</span>" +
      '<div class="ac-tt"><strong>' +
      esc(ctx.title) +
      '</strong><span class="ac-sub">' +
      ctx.sub +
      "</span></div>" +
      (ctx.showMenu
        ? '<div class="ac-mw"><button type="button" class="ac-ib" data-ac-menu="1" aria-label="Меню" aria-expanded="' +
          (st.menu ? "true" : "false") +
          '">' +
          ico("ellipsis") +
          "</button>" +
          menuHtml(ctx.isG, ctx.isG ? ctx.g : ctx.a) +
          "</div>"
        : "") +
      "</header>"
    );
  }

  function chatFormHtml(ctx) {
    return (
      '<form class="ac-form" data-ac-send="1">' +
      '<textarea id="ac-in" rows="1" maxlength="4000" placeholder="' +
      esc(ctx.ph) +
      '"' +
      (ctx.locked ? " disabled" : "") +
      ">" +
      esc(st.draft) +
      '</textarea><button type="submit" class="ac-send" aria-label="Отправить"' +
      (ctx.locked || !st.draft.trim() ? " disabled" : "") +
      ">" +
      ico("arrow-up") +
      "</button></form>"
    );
  }

  function chatHtml() {
    var ctx = chatContext();
    if (!ctx) {
      return (
        '<section class="ac-chat"><div class="ac-blank">' +
        ico("messages-square") +
        "<strong>Выберите агента или группу</strong><span>Переписка откроется здесь.</span></div></section>"
      );
    }
    return (
      '<section class="ac-chat">' +
      chatTopHtml(ctx) +
      '<div class="ac-log" id="ac-log" role="log">' +
      chatLogBodyHtml(ctx.isG) +
      "</div>" +
      chatFormHtml(ctx) +
      "</section>"
    );
  }

  function modalHtml() {
    if (!st.modal) return "";
    var err = st.err ? '<p class="ac-err" role="alert">' + esc(st.err) + "</p>" : "";
    var x =
      '<button type="button" class="ac-ib ac-x" data-ac-close="1" aria-label="Закрыть">' + ico("x") + "</button>";
    var title = "";
    var body = "";
    var m = st.modal;
    if (m.t === "connect") {
      title = m.id ? "Подключить агента" : "Подключить агента";
      if (m.id) title = "Изменить";
      var p = st.perms || {};
      function permRow(key, label, on) {
        return (
          '<label class="ac-ck' +
          (on ? " on" : "") +
          '"><span class="ac-ckn">' +
          esc(label) +
          '</span><input type="checkbox" data-ac-perm="' +
          esc(key) +
          '"' +
          (on ? " checked" : "") +
          '><span class="ac-box">' +
          (on ? ico("check") : "") +
          "</span></label>"
        );
      }
      body =
        '<form class="ac-f ac-connect-f" data-ac-connectform="1"><div class="ac-win-scroll"><label class="ac-fg"><span>Имя</span><input id="ac-name" type="text" maxlength="40" value="' +
        esc(st.name) +
        '"></label><label class="ac-fg"><span>Чем занимается</span><textarea id="ac-role" rows="3" maxlength="2000">' +
        esc(st.roleNote) +
        '</textarea></label><label class="ac-fg"><span>Когда его звать</span><textarea id="ac-when" rows="3" maxlength="2000">' +
        esc(st.whenCall) +
        '</textarea></label><label class="ac-fg"><span>Адрес сигнала</span><input id="ac-sig-url" type="url" inputmode="url" autocomplete="off" maxlength="2048" placeholder="https://…" value="' +
        esc(st.signalUrl) +
        '"></label><label class="ac-fg"><span>Секретный токен</span><input id="ac-sig-token" type="password" autocomplete="new-password" maxlength="512" value="' +
        esc(st.signalToken) +
        '"></label><p class="ac-note">Адрес и токен можно заполнить позже. После сохранения не показываются.</p><fieldset class="ac-fg ac-fieldset"><legend>Что разрешено в рекламациях</legend><div class="ac-cks">' +
        permRow("ork_team", "В команде ОРК", p.ork_team !== false) +
        permRow("perm_read_claims", "Читать карточки", p.perm_read_claims !== false) +
        permRow("perm_write_stage_chat", "Писать в чат этапа", !!p.perm_write_stage_chat) +
        permRow("perm_give_conclusion", "Давать заключение", p.perm_give_conclusion !== false) +
        '</div><p class="ac-note">Деньги, согласования и сообщения клиентам новым агентам не открываются.</p></fieldset></div>' +
        err +
        '<div class="ac-acts"><button type="button" data-ac-close="1">Отмена</button><button type="submit" class="primary">' +
        (m.id ? "Сохранить" : "Подключить") +
        "</button></div></form>";
    } else if (m.t === "group") {
      title = m.id ? "Состав группы" : "Новая группа";
      var picks = st.agents.length
        ? st.agents
            .map(function (a) {
              var on = st.pick.indexOf(a.code) >= 0;
              return (
                '<label class="ac-ck' +
                (on ? " on" : "") +
                '"><span class="ac-ava ac-ava-sm">' +
                ico("bot") +
                '</span><span class="ac-ckn">' +
                esc(a.name) +
                '</span><input type="checkbox" data-ac-gpick="' +
                esc(a.code) +
                '"' +
                (on ? " checked" : "") +
                '><span class="ac-box">' +
                (on ? ico("check") : "") +
                "</span></label>"
              );
            })
            .join("")
        : '<p class="ac-note">Сначала добавьте агентов.</p>';
      body =
        '<form class="ac-f" data-ac-gform="1"><label class="ac-fg"><span>Название</span><input id="ac-gname" type="text" maxlength="40" value="' +
        esc(st.name) +
        '"></label><div class="ac-fg"><span>Кто в группе</span><div class="ac-cks" role="group" aria-label="Состав группы">' +
        picks +
        "</div></div>" +
        err +
        '<div class="ac-acts"><button type="button" data-ac-close="1">Отмена</button><button type="submit" class="primary">' +
        (m.id ? "Сохранить" : "Создать") +
        "</button></div></form>";
    } else if (m.t === "key") {
      title = "Ключ для «" + esc(m.name) + "»";
      body =
        '<div class="ac-f"><p class="ac-note">' +
        esc(m.why) +
        '</p><code class="ac-code" data-testid="ac-key">' +
        esc(m.value) +
        '</code><p class="ac-note">Ключ показывается один раз. Не вставляйте ключ в переписку.</p>' +
        (st.instruction
          ? '<h4 class="ac-subh">Инструкция для агента</h4><textarea class="ac-instr-ta" id="ac-instr" readonly rows="12">' +
            esc(st.instruction) +
            '</textarea><div class="ac-acts"><button type="button" class="ac-btn-ico" data-ac-copy-instr="1">' +
            ico(m.instrCopied ? "check" : "copy") +
            (m.instrCopied ? "Скопировано" : "Скопировать инструкцию") +
            "</button></div>"
          : "") +
        '<div class="ac-acts"><button type="button" class="ac-btn-ico" data-ac-copy="1">' +
        ico(m.copied ? "check" : "copy") +
        (m.copied ? "Скопировано" : "Скопировать ключ") +
        '</button><button type="button" class="primary" data-ac-keydone="1">Готово</button></div></div>';
    } else if (m.t === "instr") {
      title = "Инструкция для «" + esc(m.name) + "»";
      body =
        '<div class="ac-f"><textarea class="ac-instr-ta" id="ac-instr" readonly rows="14">' +
        esc(st.instruction) +
        '</textarea><div class="ac-acts"><button type="button" class="ac-btn-ico" data-ac-copy-instr="1">' +
        ico(m.instrCopied ? "check" : "copy") +
        (m.instrCopied ? "Скопировано" : "Скопировать инструкцию") +
        '</button><button type="button" data-ac-close="1">Закрыть</button></div></div>';
    } else if (m.t === "signal") {
      title = "Сигнал для «" + esc(m.name) + "»";
      var sigNote = logic.signalStatusLabel(m.signal);
      var sigCls = m.signal && m.signal.configured ? " is-on" : "";
      body =
        '<form class="ac-f" data-ac-sigform="1"><p class="ac-note ac-sig-st' +
        sigCls +
        '">' +
        esc(sigNote) +
        '</p><label class="ac-fg"><span>Адрес сигнала</span><input id="ac-sig-url" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="2048" placeholder="' +
        (m.signal && m.signal.configured ? "Сохранён. Новый заменит его" : "https://…") +
        '" value="' +
        esc(st.signalUrl) +
        '"></label><label class="ac-fg"><span>Секретный токен</span><input id="ac-sig-token" type="password" autocomplete="new-password" maxlength="512" value="' +
        esc(st.signalToken) +
        '"></label><p class="ac-note">ЛК сообщит агенту о каждом вашем новом сообщении. Адрес и токен после сохранения не показываются.</p>' +
        err +
        '<div class="ac-acts ac-acts-stack"><button type="submit" class="primary">Сохранить</button>' +
        (m.signal && m.signal.configured
          ? '<button type="button" class="ac-danger" data-ac-sigoff="' + esc(m.id) + '">Отключить</button>'
          : "") +
        '<button type="button" data-ac-close="1">Закрыть</button></div></form>';
    } else if (m.t === "rm-agent") {
      title = "Удалить «" + esc(m.name) + "»?";
      body =
        '<div class="ac-f"><p class="ac-note">Ключ перестанет работать сразу. Сообщения агента останутся в переписке групп.</p><div class="ac-acts"><button type="button" data-ac-close="1">Отмена</button><button type="button" class="ac-danger" data-ac-rmyes="' +
        esc(m.id) +
        '">Удалить</button></div></div>';
    } else if (m.t === "rm-group") {
      title = "Удалить группу «" + esc(m.name) + "»?";
      body =
        '<div class="ac-f"><p class="ac-note">Агенты и личные переписки останутся. Исчезнет только переписка группы.</p><div class="ac-acts"><button type="button" data-ac-close="1">Отмена</button><button type="button" class="ac-danger" data-ac-gdelyes="' +
        esc(m.id) +
        '">Удалить</button></div></div>';
    }
    return (
      '<div class="ac-modal" data-ac-shade="1"><div class="ac-win" role="dialog" aria-modal="true"><div class="ac-wh"><h3>' +
      title +
      "</h3>" +
      (m.t === "key" ? "" : x) +
      "</div>" +
      body +
      "</div></div>"
    );
  }

  function screenHtml() {
    var toast =
      st.toast && !st.modal
        ? '<div class="ac-toast" id="ac-toast" role="status">' + ico("check") + "<span>" + esc(st.toast) + "</span></div>"
        : "";
    return (
      '<div class="ac-shell is-' +
      st.pane +
      '" id="ac-shell">' +
      navHtml() +
      chatHtml() +
      toast +
      "</div>" +
      modalHtml()
    );
  }

  function fit() {
    var sh = document.getElementById("ac-shell");
    if (!sh) return;
    var top = sh.getBoundingClientRect().top + window.scrollY;
    sh.style.setProperty("--ac-top", Math.round(top) + "px");
  }
  function grow() {
    var ta = document.getElementById("ac-in");
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(140, ta.scrollHeight) + "px";
  }

  function paintBackground() {
    var shell = document.getElementById("ac-shell");
    if (!shell) {
      paint();
      return;
    }
    shell.className = "ac-shell is-" + st.pane;
    document.body.classList.add("ac-screen");
    document.body.classList.toggle("ac-chat-mobile-full", !wide() && st.pane === "chat");

    var navWrap = document.createElement("div");
    navWrap.innerHTML = navHtml();
    var nextNav = navWrap.firstElementChild;
    var curNav = shell.querySelector("aside.ac-nav");
    if (nextNav && curNav) curNav.replaceWith(nextNav);

    var ctx = chatContext();
    var chat = shell.querySelector("section.ac-chat");
    if (!ctx || !chat) {
      scrollLogToBottomNext = false;
      if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: shell });
      fit();
      return;
    }

    var topWrap = document.createElement("div");
    topWrap.innerHTML = chatTopHtml(ctx);
    var nextTop = topWrap.firstElementChild;
    var curTop = chat.querySelector("header.ac-top");
    if (nextTop && curTop) curTop.replaceWith(nextTop);

    var lg = document.getElementById("ac-log");
    var prevTop = lg ? lg.scrollTop : 0;
    var atBottom = lg ? lg.scrollHeight - lg.scrollTop - lg.clientHeight < 48 : true;
    if (lg) lg.innerHTML = chatLogBodyHtml(ctx.isG);
    if (lg) {
      if (scrollLogToBottomNext || atBottom) lg.scrollTop = lg.scrollHeight;
      else lg.scrollTop = prevTop;
    }

    var ta = document.getElementById("ac-in");
    if (ta) {
      ta.disabled = ctx.locked;
      ta.placeholder = ctx.ph;
    }
    var sendBtn = chat.querySelector(".ac-send");
    if (sendBtn) sendBtn.disabled = ctx.locked || !st.draft.trim();

    scrollLogToBottomNext = false;
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: shell });
    fit();
  }

  function paint(focusSel) {
    rootEl.innerHTML = screenHtml();
    document.body.classList.add("ac-screen");
    document.body.classList.toggle("ac-chat-mobile-full", !wide() && st.pane === "chat");
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
    fit();
    grow();
    var lg = document.getElementById("ac-log");
    if (lg) lg.scrollTop = lg.scrollHeight;
    if (focusSel) {
      var el = rootEl.querySelector(focusSel);
      if (el) el.focus();
    }
    scrollLogToBottomNext = false;
  }

  function wide() {
    return window.matchMedia("(min-width:761px)").matches;
  }

  function closeModal() {
    st.modal = null;
    st.err = "";
    st.name = "";
    st.pick = [];
    st.roleNote = "";
    st.whenCall = "";
    st.perms = {
      ork_team: true,
      perm_read_claims: true,
      perm_write_stage_chat: false,
      perm_give_conclusion: true,
    };
    st.signalUrl = "";
    st.signalToken = "";
    st.instruction = "";
  }

  function toast(text) {
    st.toast = text;
    paint();
    setTimeout(function () {
      st.toast = "";
      var el = document.getElementById("ac-toast");
      if (el) el.remove();
    }, 4000);
  }

  function showToastNoRepaint(text) {
    st.toast = text;
    var shell = document.getElementById("ac-shell");
    if (!shell || st.modal) return;
    var prev = document.getElementById("ac-toast");
    if (prev) prev.remove();
    var el = document.createElement("div");
    el.className = "ac-toast is-warn";
    el.id = "ac-toast";
    el.setAttribute("role", "status");
    el.innerHTML = ico("triangle-alert") + "<span>" + esc(text) + "</span>";
    shell.appendChild(el);
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: el });
    setTimeout(function () {
      st.toast = "";
      var node = document.getElementById("ac-toast");
      if (node) node.remove();
    }, 4000);
  }

  function copyViaExecCommand(text) {
    try {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "readonly");
      area.setAttribute("tabindex", "-1");
      area.setAttribute("aria-hidden", "true");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      area.style.top = "0";
      area.style.opacity = "0";
      area.style.pointerEvents = "none";
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, text.length);
      var ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    } catch (err2) {
      return false;
    }
  }

  /** Starts in click handler; calls done(ok) when copy result is known. */
  function copyMessageText(text, done) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      var p;
      try {
        p = navigator.clipboard.writeText(text);
      } catch (err) {
        done(copyViaExecCommand(text));
        return;
      }
      if (p && typeof p.then === "function") {
        p.then(
          function () {
            done(true);
          },
          function () {
            done(copyViaExecCommand(text));
          },
        );
        return;
      }
      done(true);
      return;
    }
    done(copyViaExecCommand(text));
  }

  function scheduleCopyFeedbackClear(until) {
    if (copyFeedbackClearTimer) clearTimeout(copyFeedbackClearTimer);
    var delay = Math.max(0, until - Date.now());
    copyFeedbackClearTimer = setTimeout(function () {
      copyFeedbackClearTimer = null;
      if (st.copyFeedback && st.copyFeedback.until === until) {
        st.copyFeedback = null;
        paintBackground();
      }
    }, delay);
  }

  function hideMenu() {
    st.menu = false;
    var m = rootEl.querySelector(".ac-menu");
    if (m) m.remove();
  }

  function messagesPath() {
    if (kindOf(st.sel) === "group") return "/api/admin/agent-chat/messages?room=" + encodeURIComponent(codeOf(st.sel));
    return "/api/admin/agent-chat/messages?agent=" + encodeURIComponent(codeOf(st.sel));
  }

  function refreshState() {
    return api.apiRequest("/api/admin/agent-chat/state").then(function (r) {
      if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось загрузить состояние."));
      st.agents = r.data.agents || [];
      st.groups = r.data.groups || [];
      if (!st.sel) {
        if (st.agents[0]) selectConversation(st, "dm:" + st.agents[0].code);
        else if (st.groups[0]) selectConversation(st, "group:" + st.groups[0].code);
      }
    });
  }

  function markRead() {
    if (!st.messages.length || !st.sel) return Promise.resolve();
    var last = st.messages[st.messages.length - 1];
    var body = { up_to_id: Number(last.id) };
    if (kindOf(st.sel) === "group") body.room = codeOf(st.sel);
    else body.agent = codeOf(st.sel);
    return api.apiRequest("/api/admin/agent-chat/read", { method: "POST", headers: jsonHeaders(), body: body }).catch(function () {});
  }

  function loadMessages() {
    if (!st.sel) return Promise.resolve();
    return api.apiRequest(messagesPath()).then(function (r) {
      if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось загрузить сообщения."));
      st.messages = r.data.items || [];
    });
  }

  function refresh(opts) {
    opts = opts || {};
    return refreshState()
      .then(loadMessages)
      .then(markRead)
      .then(refreshState)
      .then(function () {
        if (opts.background) {
          paintBackground();
          return;
        }
        if (opts.scrollBottom) scrollLogToBottomNext = true;
        var focus = opts.focus;
        if (focus === undefined) focus = wide() || st.pane === "chat" ? "#ac-in" : "";
        paint(focus || null);
      });
  }

  function apiMutate(path, options) {
    return api.apiRequest(path, options).then(function (r) {
      if (!r.response.ok) {
        var msg = api.extractErrorMessage(r.data, "Ошибка запроса.");
        throw new Error(msg);
      }
      return r.data;
    });
  }

  function send() {
    var text = st.draft.trim();
    if (!text || !st.sel) return Promise.resolve();
    var body = { text: text };
    if (kindOf(st.sel) === "group") body.room = codeOf(st.sel);
    else body.agent = codeOf(st.sel);
    st.draft = "";
    return apiMutate("/api/admin/agent-chat/messages", { method: "POST", headers: jsonHeaders(), body: body }).then(function () {
      return refresh({ scrollBottom: true, focus: wide() || st.pane === "chat" ? "#ac-in" : "" });
    });
  }

  document.addEventListener("input", function (e) {
    if (!rootEl.contains(e.target)) return;
    if (e.target.id === "ac-in") {
      st.draft = e.target.value;
      grow();
      var b = rootEl.querySelector(".ac-send");
      if (b) b.disabled = !st.draft.trim();
    } else if (e.target.id === "ac-name" || e.target.id === "ac-gname") st.name = e.target.value;
    else if (e.target.id === "ac-role") st.roleNote = e.target.value;
    else if (e.target.id === "ac-when") st.whenCall = e.target.value;
    else if (e.target.id === "ac-sig-url") st.signalUrl = e.target.value;
    else if (e.target.id === "ac-sig-token") st.signalToken = e.target.value;
  });

  document.addEventListener("change", function (e) {
    var d = e.target.dataset || {};
    if (d.acPerm) {
      if (!st.perms) st.perms = {};
      st.perms[d.acPerm] = e.target.checked;
      var plbl = e.target.closest && e.target.closest(".ac-ck");
      if (plbl) {
        plbl.classList.toggle("on", e.target.checked);
        var pbox = plbl.querySelector(".ac-box");
        if (pbox) {
          pbox.innerHTML = e.target.checked ? ico("check") : "";
          if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: pbox });
        }
      }
    } else if (d.acGpick) {
      if (e.target.checked) st.pick.push(d.acGpick);
      else st.pick = st.pick.filter(function (x) { return x !== d.acGpick; });
      var lbl = e.target.closest && e.target.closest(".ac-ck");
      if (lbl) {
        lbl.classList.toggle("on", e.target.checked);
        var box = lbl.querySelector(".ac-box");
        if (box) {
          box.innerHTML = e.target.checked ? ico("check") : "";
          if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: box });
        }
      }
    }
  });

  document.addEventListener("keydown", function (e) {
    if (!rootEl.parentElement || rootEl.classList.contains("clients-hidden")) return;
    if (e.key === "Enter" && !e.shiftKey && e.target.id === "ac-in") {
      e.preventDefault();
      send().catch(function (err) {
        st.err = err.message;
        paint("#ac-in");
      });
    }
    if (e.key === "Escape") {
      if (st.modal) {
        closeModal();
        paint(wide() || st.pane === "chat" ? "#ac-in" : "");
      } else if (st.menu) {
        hideMenu();
        paint('[data-ac-menu="1"]');
      }
    }
  });

  document.addEventListener("submit", function (e) {
    if (!rootEl.contains(e.target)) return;
    if (e.target.matches("[data-ac-send]")) {
      e.preventDefault();
      send().catch(function (err) {
        st.err = err.message;
        paint("#ac-in");
      });
    } else if (e.target.matches("[data-ac-connectform]")) {
      e.preventDefault();
      var cname = (st.name || "").trim().replace(/\s+/g, " ");
      var role = (st.roleNote || "").trim();
      var when = (st.whenCall || "").trim();
      if (!cname) {
        st.err = "Введите имя.";
        paint("#ac-name");
        return;
      }
      if (!role) {
        st.err = "Укажите, чем занимается агент.";
        paint("#ac-role");
        return;
      }
      if (!when) {
        st.err = "Укажите, когда его звать.";
        paint("#ac-when");
        return;
      }
      var body = {
        name: cname,
        role_note: role,
        when_to_call: when,
        ork_team: st.perms.ork_team !== false,
        perm_read_claims: st.perms.perm_read_claims !== false,
        perm_write_stage_chat: !!st.perms.perm_write_stage_chat,
        perm_give_conclusion: st.perms.perm_give_conclusion !== false,
      };
      var surl = (st.signalUrl || "").trim();
      var stok = (st.signalToken || "").trim();
      if (surl) body.signal_url = surl;
      if (stok) body.signal_token = stok;
      var editingId = st.modal && st.modal.id;
      var req = editingId
        ? apiMutate("/api/admin/agent-chat/agents/" + encodeURIComponent(editingId), {
            method: "PATCH",
            headers: jsonHeaders(),
            body: body,
          })
        : apiMutate("/api/admin/agent-chat/agents", { method: "POST", headers: jsonHeaders(), body: body });
      req
        .then(function (data) {
          st.signalToken = "";
          if (editingId) {
            closeModal();
            toast("Агент сохранён.");
            return refresh();
          }
          closeModal();
          st.instruction = data.instruction || "";
          selectConversation(st, "dm:" + data.code);
          st.pane = wide() ? st.pane : "chat";
          st.modal = {
            t: "key",
            name: data.name,
            value: data.api_key,
            why: "Агент подключён. Передайте ключ и инструкцию исполнителю.",
          };
          return refresh();
        })
        .then(function () { paint("[data-ac-copy]"); })
        .catch(function (err) {
          st.err = err.message;
          paint("#ac-name");
        });
    } else if (e.target.matches("[data-ac-sigform]")) {
      e.preventDefault();
      var surl = (st.signalUrl || "").trim();
      var stok = (st.signalToken || "").trim();
      if (!surl || !stok) {
        st.err = "Укажите адрес сигнала и секретный токен.";
        paint("#ac-sig-url");
        return;
      }
      var sigAgentId = st.modal && st.modal.id;
      apiMutate("/api/admin/agent-chat/agents/" + encodeURIComponent(sigAgentId) + "/signal", {
        method: "POST",
        headers: jsonHeaders(),
        body: { url: surl, token: stok },
      })
        .then(function (data) {
          st.signalToken = "";
          st.err = "";
          if (st.modal) st.modal.signal = data.signal;
          toast("Сигнал сохранён.");
          return refresh({ background: true }).then(function () {
            if (st.modal && st.modal.t === "signal") {
              var ag = st.agents.find(function (a) { return a.id === st.modal.id; });
              if (ag && ag.signal) st.modal.signal = ag.signal;
            }
            paint("#ac-sig-url");
          });
        })
        .catch(function (err) {
          st.err = err.message;
          paint("#ac-sig-url");
        });
    } else if (e.target.matches("[data-ac-gform]")) {
      e.preventDefault();
      var gname = (st.name || "").trim().replace(/\s+/g, " ");
      if (!gname) {
        st.err = "Введите название группы.";
        paint("#ac-gname");
        return;
      }
      if (!st.pick.length) {
        st.err = "Выберите хотя бы одного агента.";
        paint();
        return;
      }
      var editing = st.modal && st.modal.id;
      var req = editing
        ? apiMutate("/api/admin/agent-chat/groups/" + encodeURIComponent(editing), {
            method: "PATCH",
            headers: jsonHeaders(),
            body: { name: gname, members: st.pick },
          })
        : apiMutate("/api/admin/agent-chat/groups", {
            method: "POST",
            headers: jsonHeaders(),
            body: { name: gname, members: st.pick },
          });
      req
        .then(function (data) {
          closeModal();
          selectConversation(st, "group:" + data.code);
          st.pane = wide() ? st.pane : "chat";
          toast(editing ? "Состав группы сохранён." : "Группа создана.");
          return refresh();
        })
        .catch(function (err) {
          st.err = err.message;
          paint("#ac-gname");
        });
    }
  });

  document.addEventListener("click", function (e) {
    if (!rootEl.contains(e.target) && !e.target.closest(".ac-modal")) return;
    if (e.target.dataset && e.target.dataset.acShade && st.modal && st.modal.t !== "key") {
      closeModal();
      paint("#ac-in");
      return;
    }
    var b = e.target.closest && e.target.closest("button");
    if (st.menu && b && !b.dataset.acMenu && !b.closest(".ac-menu")) hideMenu();
    if (!b) return;
    var d = b.dataset;
    if (d.acSel) {
      selectConversation(st, d.acSel);
      st.pane = "chat";
      st.menu = false;
      refresh().catch(function () {});
    } else if (d.acBack) {
      st.pane = "list";
      st.menu = false;
      paint();
    } else if (d.acMenu) {
      st.menu = !st.menu;
      paint(st.menu ? ".ac-menu button" : '[data-ac-menu="1"]');
    } else if (d.acClose) {
      closeModal();
      paint("#ac-in");
    } else if (d.acAdd) {
      st.menu = false;
      closeModal();
      st.name = "";
      st.roleNote = "";
      st.whenCall = "";
      st.perms = {
        ork_team: true,
        perm_read_claims: true,
        perm_write_stage_chat: false,
        perm_give_conclusion: true,
      };
      st.signalUrl = "";
      st.signalToken = "";
      st.modal = { t: "connect" };
      paint("#ac-name");
    } else if (d.acEdit) {
      var agEd = st.agents.find(function (a) { return a.id === d.acEdit; });
      if (!agEd || agEd.builtin) return;
      st.menu = false;
      closeModal();
      st.name = agEd.name;
      st.roleNote = agEd.role_note || "";
      st.whenCall = agEd.when_to_call || "";
      st.perms = {
        ork_team: agEd.ork_team !== false,
        perm_read_claims: agEd.perm_read_claims !== false,
        perm_write_stage_chat: !!agEd.perm_write_stage_chat,
        perm_give_conclusion: agEd.perm_give_conclusion !== false,
      };
      st.signalUrl = "";
      st.signalToken = "";
      st.modal = { t: "connect", id: agEd.id };
      paint("#ac-name");
    } else if (d.acInstr) {
      var agIn = st.agents.find(function (a) { return a.id === d.acInstr; });
      if (!agIn || agIn.builtin) return;
      st.menu = false;
      apiMutate("/api/admin/agent-chat/agents/" + encodeURIComponent(agIn.id) + "/instruction", { method: "GET", headers: jsonHeaders() })
        .then(function (data) {
          st.instruction = data.instruction || "";
          st.modal = { t: "instr", id: agIn.id, name: agIn.name };
          paint("[data-ac-copy-instr]");
        })
        .catch(function (err) {
          st.err = err.message;
          paint();
        });
    } else if (d.acGnew) {
      st.menu = false;
      closeModal();
      st.modal = { t: "group" };
      st.pick = st.agents.map(function (a) { return a.code; });
      paint("#ac-gname");
    } else if (d.acGedit) {
      var g1 = st.groups.find(function (g) { return g.id === d.acGedit; });
      if (!g1) return;
      st.menu = false;
      closeModal();
      st.modal = { t: "group", id: g1.id };
      st.name = g1.name;
      st.pick = (g1.members || []).map(function (m) { return m.code; });
      paint("#ac-gname");
    } else if (d.acRm) {
      var ag = st.agents.find(function (a) { return a.id === d.acRm; });
      if (!ag) return;
      st.menu = false;
      closeModal();
      st.modal = { t: "rm-agent", id: ag.id, name: ag.name };
      paint();
    } else if (d.acGdel) {
      var g2 = st.groups.find(function (g) { return g.id === d.acGdel; });
      if (!g2) return;
      st.menu = false;
      closeModal();
      st.modal = { t: "rm-group", id: g2.id, name: g2.name };
      paint();
    } else if (d.acRmyes) {
      var ag2 = st.agents.find(function (a) { return a.id === d.acRmyes; });
      apiMutate("/api/admin/agent-chat/agents/" + encodeURIComponent(d.acRmyes), { method: "DELETE", headers: jsonHeaders() })
        .then(function () {
          closeModal();
          if (st.sel === "dm:" + (ag2 && ag2.code)) selectConversation(st, "");
          toast("Агент удалён.");
          return refresh();
        })
        .catch(function (err) {
          st.err = err.message;
          paint();
        });
    } else if (d.acGdelyes) {
      var g3 = st.groups.find(function (g) { return g.id === d.acGdelyes; });
      apiMutate("/api/admin/agent-chat/groups/" + encodeURIComponent(d.acGdelyes), { method: "DELETE", headers: jsonHeaders() })
        .then(function () {
          closeModal();
          if (st.sel === "group:" + (g3 && g3.code)) selectConversation(st, "");
          toast("Группа удалена.");
          return refresh();
        })
        .catch(function (err) {
          st.err = err.message;
          paint();
        });
    } else if (d.acSignal) {
      var agSig = st.agents.find(function (a) { return a.id === d.acSignal; });
      if (!agSig) return;
      st.menu = false;
      closeModal();
      st.modal = { t: "signal", id: agSig.id, name: agSig.name, signal: agSig.signal || null };
      st.signalUrl = "";
      st.signalToken = "";
      st.err = "";
      paint("#ac-sig-url");
    } else if (d.acSigoff) {
      apiMutate("/api/admin/agent-chat/agents/" + encodeURIComponent(d.acSigoff) + "/signal/disable", {
        method: "POST",
        headers: jsonHeaders(),
        body: {},
      })
        .then(function (data) {
          st.signalUrl = "";
          st.signalToken = "";
          st.err = "";
          if (st.modal && st.modal.id === d.acSigoff) st.modal.signal = data.signal;
          toast("Сигнал отключён.");
          return refresh({ background: true }).then(function () {
            paint("#ac-sig-url");
          });
        })
        .catch(function (err) {
          st.err = err.message;
          paint("#ac-sig-url");
        });
    } else if (d.acRekey) {
      var ag3 = st.agents.find(function (a) { return a.id === d.acRekey; });
      if (!ag3) return;
      st.menu = false;
      apiMutate("/api/admin/agent-chat/agents/" + encodeURIComponent(d.acRekey) + "/key", {
        method: "POST",
        headers: jsonHeaders(),
        body: {},
      })
        .then(function (data) {
          closeModal();
          st.modal = {
            t: "key",
            name: data.name,
            value: data.api_key,
            why: "Выпущен новый ключ. Прежний больше не работает.",
          };
          paint("[data-ac-copy]");
        })
        .catch(function (err) {
          st.err = err.message;
          paint();
        });
    } else if (d.acMsgcopy) {
      var mid = d.acMsgcopy;
      var msg = st.messages.find(function (m) {
        return String(m.id) === String(mid);
      });
      if (!msg) return;
      var raw = msg.text == null ? "" : String(msg.text);
      copyMessageText(raw, function (ok) {
        if (!ok) {
          showToastNoRepaint("Не удалось скопировать. Выделите текст вручную.");
          return;
        }
        st.copyFeedback = logic.copyFeedbackAfterClick(mid, Date.now());
        scheduleCopyFeedbackClear(st.copyFeedback.until);
        paintBackground();
      });
    } else if (d.acCopyInstr) {
      try {
        if (navigator.clipboard && st.instruction) navigator.clipboard.writeText(st.instruction);
      } catch (err) { /* ignore */ }
      if (st.modal) st.modal.instrCopied = true;
      paint("[data-ac-copy-instr]");
    } else if (d.acCopy && st.modal) {
      try {
        if (navigator.clipboard && st.modal.value) navigator.clipboard.writeText(st.modal.value);
      } catch (err) { /* ignore */ }
      st.modal.copied = true;
      paint('[data-ac-keydone="1"]');
    } else if (d.acKeydone) {
      closeModal();
      paint("#ac-in");
    }
  });

  function onViewportChange() {
    syncMobileLayout();
  }
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("orientationchange", onViewportChange);

  shell.ensureAuthenticated(function (user, reason) {
    if (reason === "forbidden" || !user) return;
    if (user.role !== "admin") {
      accessEl.innerHTML =
        '<div class="ork-empty">' + ico("lock") + "<strong>Недоступно для вашей роли</strong><span>Чат агентов читает и ведёт только администратор.</span></div>";
      if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
      accessEl.classList.remove("clients-hidden");
      return;
    }
    shell.mountAuthenticatedChrome("admin-agent-chat", {
      showClients: true,
      showAdminAccess: true,
      showAccessWorkspace: true,
    });
    rootEl.classList.remove("clients-hidden");
    refresh()
      .then(function () {
        if (!pollTimer) pollTimer = setInterval(function () {
          if (document.hidden) return;
          refresh({ background: true }).catch(function () {});
        }, 12000);
      })
      .catch(function (err) {
        accessEl.textContent = err.message || "Ошибка загрузки";
        accessEl.classList.remove("clients-hidden");
      });
  });

  if (/\bacTestHooks=1\b/.test(window.location.search)) {
    window.__agentChatTestHooks = {
      refreshBackground: function () {
        return refresh({ background: true });
      },
    };
  }
})();