(function () {
  "use strict";
  var root = document.getElementById("messenger-accounts");
  var dialog = document.getElementById("messenger-account-dialog");
  if (!root || !dialog) return;
  var user, states = {}, pending, timer, notice = "";
  var names = { max: "MAX", telegram: "Telegram" };
  var esc = function (value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  function api() { return window.TandoorRf; }
  // The existing shared API object also handles CSRF and same-origin requests.
  function request(path, body) {
    return api().apiRequest("/api/profile/tanbot/" + path, { method: "POST", body: body }).then(function (r) {
      if (r.response.status !== 200) throw new Error(api().extractErrorMessage(r.data, "Не удалось сохранить настройку."));
      return r.data;
    });
  }
  function refresh() { window.dispatchEvent(new Event("tandoor:messenger-notifications-refresh")); }
  function phone(value) {
    var d = String(value || "").replace(/\D/g, "");
    return d.length === 11 && /^[78]/.test(d) ? "+7" + d.slice(1) : d.length === 10 ? "+7" + d : "";
  }
  function accounts(channel) { return states[channel] && states[channel].accounts || []; }
  function maskPhone(p, kind) {
    var d = String(p || "").replace(/\D/g, "");
    if (d.length >= 2) return "00-" + d.slice(-2);
    return kind === "work" ? "00-02" : "00-01";
  }
  function row(channel, p, a, phoneKind) {
    var state = states[channel];
    var kindLabel = phoneKind === "work" ? "Рабочий номер" : "Личный номер";
    var sub = kindLabel + " · " + maskPhone(p, phoneKind);
    var subLine = '<span class="profile-muted profile-notify-sub">' + esc(sub) + "</span>";
    if (a) {
      subLine += '<button type="button" class="ma-link profile-notify-disc" data-ma="disconnect" data-channel="' + channel +
        '" data-account="' + esc(a.accountId) + '"' + (!state || !state.integrationEnabled ? " disabled" : "") +
        '>Отключить</button>';
    }
    var controls = a
      ? '<label class="profile-switch"><input type="checkbox" data-ma="toggle" data-channel="' + channel +
        '" data-account="' + esc(a.accountId) + '" ' + (a.notificationsEnabled ? "checked" : "") +
        (!state || !state.integrationEnabled ? " disabled" : "") + '><span class="profile-switch__ui"></span></label>'
      : '<button type="button" class="secondary-button ma-connect" data-ma="connect" data-channel="' + channel +
        '" data-phone="' + esc(p) + '" ' + (!p || !state || state.error || !state.integrationEnabled ? "disabled" : "") +
        '>+ Подключить</button>';
    return '<div class="profile-notify-row" data-testid="ma-' + channel + "-" + esc(p || (a && a.accountId) || "x") + '">' +
      '<span class="profile-notify-row__icon" aria-hidden="true">' + (channel === "max" ? "💬" : "✈") + "</span>" +
      '<div class="profile-notify-row__text"><strong>' + names[channel] + "</strong>" + subLine + "</div>" +
      '<div class="profile-notify-row__ctrl">' + controls + "</div></div>";
  }
  function render() {
    if (!user || !Object.keys(states).length) return;
    root.hidden = false;
    var ps = [phone(user.phone), phone(user.additionalPhone)].filter(function (p, i, arr) { return p && arr.indexOf(p) === i; });
    var enabled = ["max", "telegram"].reduce(function (n, c) {
      return n + accounts(c).filter(function (a) { return a.notificationsEnabled; }).length;
    }, 0);
    var legacy = [];
    ["max", "telegram"].forEach(function (c) {
      accounts(c).forEach(function (a) { if (ps.indexOf(a.phoneE164) < 0) legacy.push({ channel: c, account: a }); });
    });
    var shell = document.getElementById("profile-notifications-shell");
    var personalPhone = phone(user.additionalPhone) || "";
    var workPhone = phone(user.phone) || "";
    function channelRows(p, kind) {
      return ["max", "telegram"].map(function (c) {
        return row(c, p, p ? accounts(c).find(function (a) { return a.phoneE164 === p; }) : null, kind);
      }).join("");
    }
    var html =
      '<h2 class="profile-section-title">Уведомления</h2>' +
      '<div class="profile-notify-row"><span class="profile-notify-row__icon" aria-hidden="true">🖥</span>' +
      '<div class="profile-notify-row__text"><strong>Личный кабинет</strong><span class="profile-muted profile-notify-sub">Все задачи и согласования</span></div>' +
      '<div class="profile-notify-row__ctrl"><span class="ma-badge ma-connected">Всегда</span></div></div>' +
      channelRows(personalPhone, "personal") +
      channelRows(workPhone, "work") +
      (legacy.length ? legacy.map(function (a) { return row(a.channel, null, a.account, "personal"); }).join("") : "") +
      '<p class="ma-feedback" role="status">' + esc(notice) + "</p>" +
      '<p class="profile-muted ma-consent-hint">Подключение бота даёт согласие на уведомления.</p>';
    if (shell) {
      shell.hidden = false;
      shell.innerHTML = html;
      if (!shell.dataset.maBound) bindShell(shell);
      window.dispatchEvent(new Event("tandoor:profile-notifications-rendered"));
    }
    root.hidden = true;
    root.innerHTML = "";
  }
  function bindShell(shell) {
    if (shell.dataset.maBound) return;
    shell.dataset.maBound = "1";
    shell.addEventListener("change", function (e) {
      var el = e.target;
      if (!el.dataset || el.dataset.ma !== "toggle") return;
      el.disabled = true;
      request(el.dataset.channel + "/notifications", { accountId: el.dataset.account, enabled: el.checked })
        .then(function () { notice = "Настройка этого аккаунта сохранена."; refresh(); })
        .catch(function (err) { el.checked = !el.checked; error(err); })
        .finally(function () { el.disabled = false; });
    });
    shell.addEventListener("click", function (e) {
      var el = e.target.closest("[data-ma]");
      if (!el || !shell.contains(el)) return;
      if (el.dataset.ma === "refresh") refresh();
      if (el.dataset.ma === "connect") connect(el.dataset.channel, el.dataset.phone);
      if (el.dataset.ma === "disconnect") {
        pending = { channel: el.dataset.channel, accountId: el.dataset.account };
        showDialog('<h2 id="ma-dialog-title">Отключить аккаунт ' + names[pending.channel] +
          '?</h2><p>Уведомления перестанут приходить только в этот аккаунт.</p>' +
          '<div class="button-row"><button type="button" class="primary-button" data-ma="confirm-disconnect">Отключить аккаунт</button>' +
          '<button type="button" class="secondary-button" data-ma="close">Оставить подключённым</button></div>');
      }
    });
  }
  function showDialog(html) {
    dialog.innerHTML = html + '<p class="ma-dialog-error" role="alert"></p>';
    if (!dialog.open) dialog.showModal();
  }
  function close() {
    dialog.close();
    pending = null;
    window.clearTimeout(timer);
  }
  function error(err) {
    var el = dialog.open ? dialog.querySelector(".ma-dialog-error") : root.querySelector(".ma-feedback");
    if (el) el.textContent = err.message || "Нет связи. Обновите подключения и повторите.";
  }
  function poll() {
    window.clearTimeout(timer);
    if (!pending || !dialog.open || pending.expiresAt <= Date.now()) return;
    timer = window.setTimeout(function () { refresh(); poll(); }, 3000);
  }
  function connect(channel, p) {
    pending = { channel: channel, phone: p };
    showDialog('<h2 id="ma-dialog-title">Подключить ' + names[channel] + '</h2><p>Номер в вашем профиле: <strong>' +
      esc(p) + '</strong></p><p>Откройте бота именно в аккаунте для этого номера. Первый аккаунт останется подключён.</p>' +
      '<label class="ma-consent"><input id="ma-enable" type="checkbox" checked> Получать уведомления в этом аккаунте</label>' +
      '<div class="button-row"><button type="button" class="primary-button" data-ma="start">Получить ссылку</button>' +
      '<button type="button" class="secondary-button" data-ma="close">Отмена</button></div>');
  }
  root.addEventListener("change", function (e) {
    var el = e.target;
    if (el.dataset.ma !== "toggle") return;
    el.disabled = true;
    request(el.dataset.channel + "/notifications", { accountId: el.dataset.account, enabled: el.checked })
      .then(function () { notice = "Настройка этого аккаунта сохранена."; refresh(); })
      .catch(function (err) { el.checked = !el.checked; error(err); })
      .finally(function () { el.disabled = false; });
  });
  root.addEventListener("click", function (e) {
    var el = e.target.closest("[data-ma]");
    if (!el) return;
    if (el.dataset.ma === "refresh") refresh();
    if (el.dataset.ma === "connect") connect(el.dataset.channel, el.dataset.phone);
    if (el.dataset.ma === "disconnect") {
      pending = { channel: el.dataset.channel, accountId: el.dataset.account };
      showDialog('<h2 id="ma-dialog-title">Отключить аккаунт ' + names[pending.channel] +
        '?</h2><p>Уведомления перестанут приходить только в этот аккаунт. Остальные подключения сохранятся.</p>' +
        '<div class="button-row"><button type="button" class="primary-button" data-ma="confirm-disconnect">Отключить аккаунт</button>' +
        '<button type="button" class="secondary-button" data-ma="close">Оставить подключённым</button></div>');
    }
  });
  dialog.addEventListener("cancel", function () { pending = null; window.clearTimeout(timer); });
  dialog.addEventListener("click", function (e) {
    var el = e.target.closest("[data-ma]");
    if (!el) return;
    if (el.dataset.ma === "close") { close(); return; }
    if (el.dataset.ma === "refresh") { refresh(); return; }
    if (!pending) return;
    var action = pending;
    if (el.dataset.ma === "confirm-disconnect") {
      el.disabled = true;
      request(action.channel + "/disconnect", { accountId: action.accountId }).then(function () {
        notice = "Аккаунт отключён. Остальные подключения сохранены."; close(); refresh();
      }).catch(error).finally(function () { el.disabled = false; });
    }
    if (el.dataset.ma === "start") {
      el.disabled = true;
      request(action.channel + "/link/start", { phone: action.phone,
        enableNotifications: dialog.querySelector("#ma-enable").checked }).then(function (result) {
        // Ignore a late result if this dialog was closed or replaced.
        if (pending !== action || !dialog.open) return;
        var link = new URL(result.deepLink);
        if (link.protocol !== "https:" || link.hostname !== (action.channel === "max" ? "max.ru" : "t.me") ||
          link.username || link.password || link.port) throw new Error("Получена некорректная ссылка подключения.");
        var startToken = link.searchParams.get("start");
        if (!startToken || !/^[A-Za-z0-9_-]{1,128}$/.test(startToken)) throw new Error("Получена некорректная ссылка подключения.");
        action.expiresAt = new Date(result.expiresAt).getTime();
        // No request is made to the messenger by the page; user follows the short-lived link.
        showDialog('<h2 id="ma-dialog-title">Подтверждение в ' + names[action.channel] +
          '</h2><p>Номер в ЛК: <strong>' + esc(action.phone) +
          '</strong></p><p>Откройте бота и нажмите «Начать» (Start). После подключения статус здесь обновится.</p>' +
          '<a class="primary-button ma-open" href="' + esc(result.deepLink) +
          '" target="_blank" rel="noopener noreferrer">Открыть ' + names[action.channel] +
          '</a><label class="field ma-copy-field"><span>Если мессенджер на другом устройстве, скопируйте ссылку</span>' +
          '<input class="field__input" readonly value="' + esc(result.deepLink) + '" aria-label="Ссылка подключения"></label>' +
          '<label class="field ma-copy-field"><span>Если после «Начать» нет подтверждения с номером, скопируйте и отправьте эту команду в тот же чат бота. Никому её не пересылайте.</span>' +
          '<input class="field__input" readonly value="/start ' + esc(startToken) + '" aria-label="Команда подключения"></label>' +
          '<div class="button-row"><button type="button" class="secondary-button" data-ma="refresh">Проверить подключение</button>' +
          '<button type="button" class="secondary-button" data-ma="close">Закрыть</button></div>');
        poll();
      }).catch(error).finally(function () { el.disabled = false; });
    }
  });
  window.TandoorMessengerAccounts = {
    setUser: function (value) { user = value; render(); },
    fail: function (channel) { states[channel] = { error: true, accounts: [] }; render(); },
    update: function (channel, value) {
      states[channel] = value;
      if (pending && pending.channel === channel && pending.phone && value.accounts.some(function (a) {
        return a.phoneE164 === pending.phone;
      })) {
        close();
        notice = "Аккаунт подключён. Остальные привязки сохранены.";
      }
      render();
    },
  };
})();
