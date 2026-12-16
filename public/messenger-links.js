(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var appEl = document.getElementById("ml-app");
  var accessEl = document.getElementById("ml-access");
  var resultEl = document.getElementById("ml-result");
  var flashEl = document.getElementById("ml-flash");
  var journalEl = document.getElementById("ml-journal");
  var journalListEl = document.getElementById("ml-journal-list");
  var searchForm = document.getElementById("ml-search-form");
  var searchInput = document.getElementById("ml-search-input");
  if (!api || !shell || !appEl || !resultEl || !searchForm || !searchInput) return;

  var esc = shell.escapeHtml;
  var channelNames = { max: "MAX", telegram: "Telegram" };
  var state = {
    searched: false,
    data: null,
    openConfirmKey: null,
    released: {},
    journal: [],
  };

  function channelIcon(channel) {
    var kind = channel === "max" ? "max" : "telegram";
    return (
      '<span class="ml-row__channel ml-row__channel--' +
      kind +
      '" aria-hidden="true"><span class="ml-icon ml-icon--' +
      kind +
      '"></span></span>'
    );
  }

  function accountShortLabel(link) {
    var name = channelNames[link.channel] || link.channel;
    return link.username ? name + " @" + link.username : name;
  }

  function formatLinkedAt(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    var dd = String(d.getDate()).padStart(2, "0");
    var mm = String(d.getMonth() + 1).padStart(2, "0");
    return dd + "." + mm;
  }

  function accountTitle(link) {
    var name = channelNames[link.channel] || link.channel;
    if (link.username) return name + " · @" + link.username;
    return name;
  }

  function statusBadge(link) {
    if (state.released[link.releaseKey]) {
      return '<span class="ml-status ml-status--ok"><span class="ml-icon ml-icon--check" aria-hidden="true"></span>Свободен</span>';
    }
    if (link.stopped) {
      return '<span class="ml-status ml-status--warn"><span class="ml-icon ml-icon--pause" aria-hidden="true"></span>Отключён, аккаунт занят</span>';
    }
    if (link.notificationsEnabled) {
      return '<span class="ml-status ml-status--ok">Подключён</span>';
    }
    return '<span class="ml-status ml-status--neutral">Уведомления выключены</span>';
  }

  function metaLine(link) {
    var parts = ["ID …" + esc(link.idLast4), "привязан " + esc(formatLinkedAt(link.linkedAt))];
    if (link.phoneLast4) {
      var kind =
        link.phoneKind === "work"
          ? " (рабочий)"
          : link.phoneKind === "personal"
            ? " (личный)"
            : "";
      parts.push("номер " + esc(link.phoneLast4) + kind);
    }
    return parts.join(" · ");
  }

  function emptyState(iconClass, title, text) {
    return (
      '<div class="ml-empty">' +
      '<span class="ml-icon ' +
      iconClass +
      ' ml-empty__icon" aria-hidden="true"></span>' +
      '<p class="ml-empty__title">' +
      esc(title) +
      "</p>" +
      '<p class="ml-empty__text">' +
      esc(text) +
      "</p></div>"
    );
  }

  function renderProfileBlock(people) {
    var body =
      people.length === 0
        ? '<strong>никого</strong>'
        : people
            .map(function (p) {
              return (
                '<span class="ml-profile-person"><strong>' +
                esc(p.fullName) +
                '</strong> <span class="ml-muted">' +
                esc(p.position) +
                "</span></span>"
              );
            })
            .join("");
    return (
      '<div class="ml-profile-block"><p class="ml-muted">В профиле номер указан у</p>' +
      '<div class="ml-profile-people">' +
      body +
      "</div></div>"
    );
  }

  function renderConfirm(link) {
    var title = accountShortLabel(link);
    var notifyPart = link.notificationsEnabled ? " и перестанет получать у него уведомления" : "";
    return (
      '<div class="ml-confirm" role="alertdialog" aria-labelledby="ml-confirm-title-' +
      esc(link.releaseKey) +
      '">' +
      '<p class="ml-confirm__title" id="ml-confirm-title-' +
      esc(link.releaseKey) +
      '">Освободить ' +
      esc(title) +
      "?</p>" +
      '<p class="ml-muted">Аккаунт перестанет быть записан за сотрудником ' +
      esc(link.holder.fullName) +
      notifyPart +
      ". Подключить его можно будет к любому сотруднику. Записывается в журнал.</p>" +
      '<div class="ml-confirm__actions">' +
      '<button type="button" class="workspace-button workspace-button--primary" data-ml="confirm-release" data-key="' +
      esc(link.releaseKey) +
      '" data-channel="' +
      esc(link.channel) +
      '">Освободить</button>' +
      '<button type="button" class="workspace-button workspace-button--secondary" data-ml="cancel-release">Отмена</button>' +
      "</div></div>"
    );
  }

  function renderRow(link, showMismatchHint) {
    var freed = state.released[link.releaseKey];
    var rowClass = "ml-row" + (link.mismatch && !freed ? " ml-row--warn" : "");
    var holderHtml = freed
      ? '<span class="ml-muted">Сотрудник подключит заново в своём профиле.</span>'
      : link.holder
        ? '<strong>' +
          esc(link.holder.fullName) +
          '</strong> <span class="ml-muted">' +
          esc(link.holder.position) +
          "</span>" +
          (link.mismatch && showMismatchHint
            ? '<p class="ml-row__warn"><span class="ml-icon ml-icon--alert" aria-hidden="true"></span>Записан за другим сотрудником</p>'
            : "")
        : "";
    var action =
      freed || !link.holder
        ? ""
        : '<button type="button" class="workspace-button workspace-button--secondary ml-row__release" data-ml="open-release" data-key="' +
          esc(link.releaseKey) +
          '" aria-label="Освободить ' +
          esc(accountShortLabel(link)) +
          '">Освободить</button>';
    var confirm =
      state.openConfirmKey === link.releaseKey && !freed ? renderConfirm(link) : "";
    return (
      '<article class="' +
      rowClass +
      '" data-release-key="' +
      esc(link.releaseKey) +
      '">' +
      '<div class="ml-row__grid">' +
      channelIcon(link.channel) +
      '<div class="ml-row__main"><strong>' +
      esc(accountTitle(link)) +
      '</strong><p class="ml-muted">' +
      metaLine(link) +
      "</p></div>" +
      '<div class="ml-row__holder">' +
      holderHtml +
      "</div>" +
      '<div class="ml-row__status">' +
      statusBadge(link) +
      "</div>" +
      '<div class="ml-row__action">' +
      action +
      "</div></div>" +
      confirm +
      "</article>"
    );
  }

  function renderResult() {
    if (!state.searched) {
      resultEl.innerHTML = emptyState(
        "ml-icon--search",
        "Введите номер сотрудника",
        "Покажу, за кем записаны его аккаунты MAX и Telegram. Можно искать и по @имени или ID аккаунта.",
      );
      return;
    }
    var data = state.data;
    if (!data || data.searchType === "empty" || data.searchType === "none" || !data.links.length) {
      if (data && data.searchType === "phone" && data.profilePeople.length && !data.links.length) {
        resultEl.innerHTML =
          renderProfileBlock(data.profilePeople) +
          '<p class="ml-info"><span class="ml-icon ml-icon--info" aria-hidden="true"></span>Привязок с этим номером нет. Сотрудник может подключить MAX или Telegram в профиле.</p>';
        return;
      }
      resultEl.innerHTML = emptyState(
        "ml-icon--search-x",
        "Ничего не найдено",
        "Этот номер не указан ни в одном профиле и не записан ни в одной привязке. Проверьте цифры.",
      );
      return;
    }
    var html = "";
    if (data.searchType === "phone") {
      html += renderProfileBlock(data.profilePeople);
    }
    var showMismatch = data.searchType === "phone";
    html += '<div class="ml-list">' + data.links.map(function (l) { return renderRow(l, showMismatch); }).join("") + "</div>";
    if (showMismatch && data.links.some(function (l) { return l.mismatch && !state.released[l.releaseKey]; })) {
      html +=
        '<p class="ml-info"><span class="ml-icon ml-icon--info" aria-hidden="true"></span>Поэтому сотруднику приходит «Этот аккаунт уже привязан к другому сотруднику». Освободите аккаунт, и он подключит его заново.</p>';
    }
    resultEl.innerHTML = html;
    if (state.openConfirmKey) {
      var btn = resultEl.querySelector('[data-ml="confirm-release"][data-key="' + state.openConfirmKey + '"]');
      if (btn) btn.focus();
    }
  }

  function renderJournal() {
    if (!state.journal.length) {
      journalEl.classList.add("clients-hidden");
      journalEl.hidden = true;
      return;
    }
    journalEl.classList.remove("clients-hidden");
    journalEl.hidden = false;
    journalListEl.innerHTML = state.journal
      .map(function (entry) {
        return "<li>" + esc(entry) + "</li>";
      })
      .join("");
  }

  function renderFlash() {
    if (!state.flashMessage) {
      flashEl.classList.add("clients-hidden");
      flashEl.hidden = true;
      flashEl.textContent = "";
      return;
    }
    flashEl.classList.remove("clients-hidden");
    flashEl.hidden = false;
    flashEl.innerHTML =
      '<span class="ml-icon ml-icon--check" aria-hidden="true"></span><span>' + esc(state.flashMessage) + "</span>";
  }

  function render() {
    renderFlash();
    renderResult();
    renderJournal();
  }

  function journalEntryText(result) {
    var now = new Date();
    var hh = String(now.getHours()).padStart(2, "0");
    var mm = String(now.getMinutes()).padStart(2, "0");
  var label = (channelNames[result.channel] || result.channel) + (result.username ? " @" + result.username : "");
    return (
      "сегодня в " +
      hh +
      ":" +
      mm +
      ", администратор: освобождён " +
      label +
      ", был записан за сотрудником " +
      result.holderFullName
    );
  }

  function apiGet(q) {
    return api.apiRequest("/api/admin/messenger-links?q=" + encodeURIComponent(q)).then(function (r) {
      if (r.response.status === 403) throw Object.assign(new Error("Недоступно"), { forbidden: true });
      if (r.response.status !== 200) {
        throw new Error(api.extractErrorMessage(r.data, "Не удалось выполнить поиск."));
      }
      return r.data;
    });
  }

  function apiRelease(channel, releaseKey) {
    return api
      .apiRequest("/api/admin/messenger-links/release", {
        method: "POST",
        body: { channel: channel, releaseKey: releaseKey },
      })
      .then(function (r) {
        if (r.response.status === 409) {
          throw new Error(api.extractErrorMessage(r.data, "Привязка уже освобождена."));
        }
        if (r.response.status !== 200) {
          throw new Error(api.extractErrorMessage(r.data, "Не удалось освободить привязку."));
        }
        return r.data;
      });
  }

  function runSearch() {
    state.openConfirmKey = null;
    state.flashMessage = "";
    state.searched = true;
    var q = searchInput.value.trim();
    apiGet(q)
      .then(function (data) {
        state.data = data;
        render();
      })
      .catch(function (err) {
        if (err.forbidden) {
          showNoAccess();
          return;
        }
        resultEl.innerHTML = '<p class="ml-info ml-info--error" role="alert">' + esc(err.message) + "</p>";
      });
  }

  function showNoAccess() {
    appEl.classList.add("clients-hidden");
    accessEl.classList.remove("clients-hidden");
    accessEl.hidden = false;
    accessEl.innerHTML = emptyState(
      "ml-icon--lock",
      "Недоступно для вашей роли",
      "Привязки мессенджеров смотрит и освобождает администратор.",
    );
  }

  searchForm.addEventListener("submit", function (e) {
    e.preventDefault();
    runSearch();
  });

  resultEl.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || !t.dataset) return;
    if (t.dataset.ml === "open-release") {
      state.openConfirmKey = t.dataset.key;
      renderResult();
      return;
    }
    if (t.dataset.ml === "cancel-release") {
      state.openConfirmKey = null;
      renderResult();
      return;
    }
    if (t.dataset.ml === "confirm-release") {
      var key = t.dataset.key;
      var channel = t.dataset.channel;
      t.disabled = true;
      apiRelease(channel, key)
        .then(function (result) {
          state.released[key] = true;
          state.openConfirmKey = null;
          var label = (channelNames[result.channel] || result.channel) + (result.username ? " @" + result.username : "");
          state.flashMessage = label + " свободен. Сотрудник подключит его заново в своём профиле.";
          state.journal.unshift(journalEntryText(result));
          render();
        })
        .catch(function (err) {
          t.disabled = false;
          window.alert(err.message || "Не удалось освободить.");
        });
    }
  });

  shell.ensureAuthenticated(function (user, reason) {
    shell.mountShell("messenger-links", { showClients: true });
    if (reason || !user) {
      window.location.replace("/login");
      return;
    }
    if (user.role !== "admin") {
      showNoAccess();
      return;
    }
    appEl.classList.remove("clients-hidden");
    render();
  });
})();