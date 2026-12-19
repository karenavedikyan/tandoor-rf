(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var appEl = document.getElementById("ae-app");
  var accessEl = document.getElementById("ae-access");
  if (!api || !shell || !appEl) return;

  var esc = shell.escapeHtml;
  var ROLE_LABELS = {
    admin: "Администратор",
    director: "Директор",
    rop: "РОП",
    regional_manager: "Региональный менеджер",
    manager: "Менеджер",
    marketer: "Маркетолог",
    analyst: "Аналитик",
    category_manager: "Категорийный менеджер",
    assistant: "Ассистент",
    coordinator: "РОА",
  };
  var CREATABLE_ROLES = [
    "director",
    "rop",
    "regional_manager",
    "manager",
    "marketer",
    "analyst",
    "category_manager",
    "assistant",
    "coordinator",
  ];

  var state = {
    items: [],
    tab: "all",
    search: "",
    expandedId: null,
    confirm: null,
    editingId: null,
    credentials: null,
    loading: false,
  };

  function formatWhen(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function initials(name) {
    var parts = String(name || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!parts.length) return "?";
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  function displayStatus(item) {
    if (item.status === "disabled") return { code: "disabled", label: "Отключён" };
    if (!item.lastLoginAt) return { code: "never", label: "Не входил" };
    return { code: "active", label: "Активен" };
  }

  function matchesTab(item, tab) {
    var st = displayStatus(item);
    if (tab === "all") return true;
    if (tab === "disabled") return st.code === "disabled";
    if (tab === "never") return st.code === "never";
    if (tab === "active") return st.code === "active";
    return true;
  }

  function matchesSearch(item, q) {
    if (!q) return true;
    var hay =
      (item.fullName || "") +
      " " +
      (item.email || "") +
      " " +
      (ROLE_LABELS[item.role] || item.role || "") +
      " " +
      (item.b24UserId != null ? String(item.b24UserId) : "");
    return hay.toLowerCase().indexOf(q) !== -1;
  }

  function filteredItems() {
    var q = state.search.trim().toLowerCase();
    return state.items.filter(function (item) {
      return matchesTab(item, state.tab) && matchesSearch(item, q);
    });
  }

  function updateCounts() {
    var all = state.items.length;
    var never = 0;
    var active = 0;
    var disabled = 0;
    state.items.forEach(function (item) {
      var st = displayStatus(item);
      if (st.code === "never") never += 1;
      else if (st.code === "active") active += 1;
      else if (st.code === "disabled") disabled += 1;
    });
    document.getElementById("ae-count-all").textContent = String(all);
    document.getElementById("ae-count-never").textContent = String(never);
    document.getElementById("ae-count-active").textContent = String(active);
    document.getElementById("ae-count-disabled").textContent = String(disabled);
  }

  function clearCredentials() {
    state.credentials = null;
    renderCredentials();
  }

  function setCredentials(payload) {
    state.credentials = payload;
    renderCredentials();
  }

  function renderCredentials() {
    var wrap = document.getElementById("ae-credentials");
    if (!wrap) return;
    if (!state.credentials) {
      wrap.classList.add("clients-hidden");
      wrap.hidden = true;
      wrap.innerHTML = "";
      return;
    }
    var c = state.credentials;
    wrap.classList.remove("clients-hidden");
    wrap.hidden = false;
    wrap.innerHTML =
      '<h2 class="admin-employees-credentials__title">Данные для входа: ' +
      esc(c.fullName) +
      "</h2>" +
      '<p class="admin-employees-credentials__row">Логин: <code data-ae-copy-login>' +
      esc(c.email) +
      "</code></p>" +
      '<p class="admin-employees-credentials__row">Временный пароль: <code data-ae-copy-password>' +
      esc(c.temporaryPassword) +
      "</code></p>" +
      '<p class="admin-employees-credentials__hint">Пароль показан один раз и нигде не хранится в открытом виде. Передайте его сотруднику лично. При первом входе кабинет попросит задать свой пароль.</p>" +
      '<div class="admin-employees-credentials__actions">' +
      '<button type="button" class="workspace-button workspace-button--primary" id="ae-copy-creds">Скопировать</button>' +
      '<button type="button" class="workspace-button" id="ae-dismiss-creds">Готово, пароль передан</button>' +
      "</div>";
  }

  function renderList() {
    updateCounts();
    var list = document.getElementById("ae-list");
    var rows = filteredItems();
    if (!rows.length) {
      list.innerHTML = '<li class="ork-empty">Сотрудники не найдены.</li>';
      return;
    }
    list.innerHTML = rows
      .map(function (item) {
        var expanded = state.expandedId === item.id;
        var st = displayStatus(item);
        var sub =
          esc(item.email) +
          " · " +
          esc(ROLE_LABELS[item.role] || item.role) +
          (item.missingB24 ? " · без ID Б24" : "");
        var rowBtn =
          '<button type="button" class="admin-tasks-item__row admin-employees-item__row" data-ae-expand="' +
          esc(item.id) +
          '" aria-expanded="' +
          (expanded ? "true" : "false") +
          '">' +
          '<div class="admin-employees-item__head">' +
          '<span class="admin-employees-item__initials" aria-hidden="true">' +
          esc(initials(item.fullName)) +
          "</span>" +
          "<span><strong>" +
          esc(item.fullName) +
          '</strong><div class="admin-employees-item__sub">' +
          sub +
          "</div></span></div>" +
          '<span class="admin-employees-item__status"><span class="admin-employees-chip admin-employees-chip--' +
          st.code +
          '">' +
          esc(st.label) +
          '</span><span aria-hidden="true">›</span></span></button>';
        var body = "";
        if (expanded) {
          body = renderExpanded(item);
        }
        return (
          '<li class="admin-tasks-item' +
          (expanded ? " admin-tasks-item--expanded" : "") +
          '">' +
          rowBtn +
          (body ? '<div class="admin-tasks-item__body">' + body + "</div>" : "") +
          "</li>"
        );
      })
      .join("");
  }

  function renderExpanded(item) {
    if (item.role === "admin") {
      return (
        '<dl class="admin-employees-facts">' +
        "<dt>Логин</dt><dd>" +
        esc(item.email) +
        "</dd>" +
        "<dt>Роль</dt><dd>" +
        esc(ROLE_LABELS.admin) +
        "</dd></dl>" +
        '<p class="admin-employees-note">Аккаунт администратора на этом экране не меняется. Свой пароль вы меняете в «Мой профиль».</p>"
      );
    }
    var html =
      '<dl class="admin-employees-facts">' +
      "<dt>Логин</dt><dd>" +
      esc(item.email) +
      "</dd>" +
      "<dt>Роль</dt><dd>" +
      esc(ROLE_LABELS[item.role] || item.role) +
      "</dd>" +
      "<dt>ID Битрикс24</dt><dd>" +
      (item.b24UserId != null ? esc(String(item.b24UserId)) : "—") +
      "</dd>" +
      "<dt>Добавлен</dt><dd>" +
      esc(formatWhen(item.createdAt)) +
      "</dd>" +
      "<dt>Последний вход</dt><dd>" +
      esc(formatWhen(item.lastLoginAt)) +
      "</dd>" +
      "<dt>Раздел ОРК</dt><dd>" +
      esc(item.orkSection || "нет доступа") +
      "</dd></dl>";

    if (state.confirm === item.id + ":password") {
      html +=
        '<div class="admin-employees-confirm">Выдать новый временный пароль? Прежний пароль и открытые сеансы сотрудника перестанут работать. Новый пароль будет показан один раз." +
        '<div class="admin-employees-confirm__actions">' +
        '<button type="button" class="workspace-button workspace-button--primary" data-ae-confirm-password="' +
        esc(item.id) +
        '">Выдать</button>' +
        '<button type="button" class="workspace-button" data-ae-cancel-confirm>Отмена</button></div></div>';
    } else if (state.confirm === item.id + ":disable") {
      html +=
        '<div class="admin-employees-confirm">Отключить ' +
        esc(item.fullName) +
        "? Сотрудник не сможет войти, открытые сеансы закроются. Его клиенты, рекламации и история остаются. Включить можно в любой момент." +
        '<div class="admin-employees-confirm__actions">' +
        '<button type="button" class="workspace-button workspace-button--primary" data-ae-confirm-disable="' +
        esc(item.id) +
        '">Отключить</button>' +
        '<button type="button" class="workspace-button" data-ae-cancel-confirm>Отмена</button></div></div>';
    } else if (state.editingId === item.id) {
      html += renderEditForm(item);
    } else if (item.status === "disabled") {
      html +=
        '<div class="admin-tasks-item__actions">' +
        '<button type="button" class="workspace-button workspace-button--primary" data-ae-enable="' +
        esc(item.id) +
        '">Включить</button></div>';
    } else {
      if (!item.lastLoginAt) {
        html +=
          '<p class="admin-employees-note">Сотрудник ещё не входил. Если пароль потерян, выдайте новый временный пароль.</p>';
      }
      html += '<div class="admin-tasks-item__actions admin-employees-item__actions">';
      html +=
        '<button type="button" class="workspace-button workspace-button--primary" data-ae-password="' +
        esc(item.id) +
        '">Новый временный пароль</button>';
      if (item.lastLoginAt) {
        html +=
          '<a class="workspace-button workspace-button--secondary" href="/admin/access?employeeEmail=' +
          encodeURIComponent(item.email) +
          '">Код через бота</a>';
        html +=
          '<a class="workspace-button workspace-button--secondary" href="/admin/access?previewUserId=' +
          encodeURIComponent(item.id) +
          '">Посмотреть как сотрудник</a>';
      }
      html +=
        '<button type="button" class="workspace-button workspace-button--secondary" data-ae-edit="' +
        esc(item.id) +
        '">Изменить</button>';
      html +=
        '<button type="button" class="workspace-button" data-ae-disable="' +
        esc(item.id) +
        '">Отключить</button></div>';
    }
    return html;
  }

  function renderEditForm(item) {
    var options = CREATABLE_ROLES.map(function (r) {
      var sel = r === item.role ? " selected" : "";
      return '<option value="' + esc(r) + '"' + sel + ">" + esc(ROLE_LABELS[r] || r) + "</option>";
    }).join("");
    return (
      '<form class="admin-employees-form" data-ae-edit-form="' +
      esc(item.id) +
      '">' +
      '<label class="field"><span class="field__label">Роль</span><select name="role" class="field__input">' +
      options +
      "</select></label>" +
      '<label class="field"><span class="field__label">ID в Битрикс24</span><input name="b24UserId" class="field__input" type="number" min="1" value="' +
      (item.b24UserId != null ? esc(String(item.b24UserId)) : "") +
      '" required /></label>' +
      '<p class="admin-employees-note">Роли раздела ОРК настраиваются отдельно: «Настройка рекламаций», вкладка «Сотрудники».</p>' +
      '<div class="admin-employees-form__actions">' +
      '<button type="submit" class="workspace-button workspace-button--primary">Сохранить</button>' +
      '<button type="button" class="workspace-button" data-ae-edit-cancel>Отмена</button></div>' +
      '<p class="admin-employees-form__error" data-ae-edit-error hidden role="alert"></p></form>'
    );
  }

  function loadEmployees() {
    state.loading = true;
    return api.apiRequest("/api/admin/access/employees").then(function (r) {
      if (!r.response.ok) {
        throw new Error(api.extractErrorMessage(r.data, "Не удалось загрузить список."));
      }
      state.items = r.data.items || [];
      state.loading = false;
      renderList();
    });
  }

  function employeePath(id, suffix) {
    return "/api/admin/access/employees/" + encodeURIComponent(id) + suffix;
  }

  function showCreateError(msg) {
    var el = document.getElementById("ae-create-error");
    if (!el) return;
    if (msg) {
      el.textContent = msg;
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  }

  function fillRoleSelect() {
    var sel = document.getElementById("ae-create-role");
    if (!sel) return;
    sel.innerHTML = CREATABLE_ROLES.map(function (r) {
      return '<option value="' + r + '">' + esc(ROLE_LABELS[r] || r) + "</option>";
    }).join("");
  }

  document.querySelectorAll("[data-ae-tab]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.tab = btn.getAttribute("data-ae-tab") || "all";
      document.querySelectorAll("[data-ae-tab]").forEach(function (b) {
        var on = b.getAttribute("data-ae-tab") === state.tab;
        b.classList.toggle("ork-subtabs__btn--active", on);
        b.setAttribute("aria-selected", on ? "true" : "false");
      });
      renderList();
    });
  });

  document.getElementById("ae-search")?.addEventListener("input", function (ev) {
    state.search = ev.target.value || "";
    renderList();
  });

  document.getElementById("ae-add-toggle")?.addEventListener("click", function () {
    var wrap = document.getElementById("ae-create-wrap");
    if (!wrap) return;
    var open = wrap.hidden;
    wrap.hidden = !open;
    wrap.classList.toggle("clients-hidden", !open);
    showCreateError("");
  });

  document.getElementById("ae-create-cancel")?.addEventListener("click", function () {
    var wrap = document.getElementById("ae-create-wrap");
    if (wrap) {
      wrap.hidden = true;
      wrap.classList.add("clients-hidden");
    }
    document.getElementById("ae-create-form")?.reset();
    showCreateError("");
  });

  document.getElementById("ae-create-form")?.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var form = ev.target;
    var fd = new FormData(form);
    showCreateError("");
    api
      .apiRequest("/api/admin/access/employees", {
        method: "POST",
        body: {
          fullName: String(fd.get("fullName") || "").trim(),
          email: String(fd.get("email") || "").trim(),
          role: String(fd.get("role") || ""),
          b24UserId: Number(fd.get("b24UserId")),
          mode: "active",
        },
      })
      .then(function (r) {
        if (r.response.status === 409) {
          showCreateError(
            api.extractErrorMessage(
              r.data,
              "Сотрудник с такой почтой уже есть. Найдите его в списке и выдайте новый временный пароль.",
            ),
          );
          return;
        }
        if (r.response.status !== 201) {
          showCreateError(api.extractErrorMessage(r.data, "Не удалось создать сотрудника."));
          return;
        }
        document.getElementById("ae-create-wrap").hidden = true;
        document.getElementById("ae-create-wrap").classList.add("clients-hidden");
        form.reset();
        setCredentials({
          fullName: String(fd.get("fullName") || "").trim(),
          email: r.data.email,
          temporaryPassword: r.data.temporaryPassword,
        });
        return loadEmployees();
      })
      .catch(function (err) {
        showCreateError(err.message || "Ошибка");
      });
  });

  appEl.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.id === "ae-copy-creds" || t.closest("#ae-copy-creds")) {
      if (!state.credentials) return;
      var text = "Логин: " + state.credentials.email + "\nПароль: " + state.credentials.temporaryPassword;
      navigator.clipboard.writeText(text).catch(function () {});
      return;
    }
    if (t.id === "ae-dismiss-creds" || t.closest("#ae-dismiss-creds")) {
      clearCredentials();
      return;
    }
    var expand = t.closest("[data-ae-expand]");
    if (expand) {
      var id = expand.getAttribute("data-ae-expand");
      state.expandedId = state.expandedId === id ? null : id;
      state.confirm = null;
      state.editingId = null;
      renderList();
      return;
    }
    if (t.closest("[data-ae-cancel-confirm]")) {
      state.confirm = null;
      renderList();
      return;
    }
    if (t.closest("[data-ae-edit-cancel]")) {
      state.editingId = null;
      renderList();
      return;
    }
    var pwd = t.closest("[data-ae-password]");
    if (pwd) {
      state.confirm = pwd.getAttribute("data-ae-password") + ":password";
      state.editingId = null;
      renderList();
      return;
    }
    var dis = t.closest("[data-ae-disable]");
    if (dis) {
      state.confirm = dis.getAttribute("data-ae-disable") + ":disable";
      state.editingId = null;
      renderList();
      return;
    }
    var edit = t.closest("[data-ae-edit]");
    if (edit) {
      state.editingId = edit.getAttribute("data-ae-edit");
      state.confirm = null;
      renderList();
      return;
    }
    var confirmPwd = t.closest("[data-ae-confirm-password]");
    if (confirmPwd) {
      var uid = confirmPwd.getAttribute("data-ae-confirm-password");
      state.confirm = null;
      api
        .apiRequest(employeePath(uid, "/temporary-password"), { method: "POST", body: {} })
        .then(function (r) {
          if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось выдать пароль."));
          setCredentials({
            fullName: r.data.fullName,
            email: r.data.email,
            temporaryPassword: r.data.temporaryPassword,
          });
          return loadEmployees();
        })
        .then(function () {
          state.expandedId = uid;
          renderList();
        })
        .catch(function (err) {
          alert(err.message || "Ошибка");
        });
      return;
    }
    var confirmDis = t.closest("[data-ae-confirm-disable]");
    if (confirmDis) {
      var disableId = confirmDis.getAttribute("data-ae-confirm-disable");
      state.confirm = null;
      api
        .apiRequest(employeePath(disableId, "/disable"), { method: "POST", body: {} })
        .then(function (r) {
          if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось отключить."));
          state.expandedId = disableId;
          return loadEmployees();
        })
        .catch(function (err) {
          alert(err.message || "Ошибка");
        });
      return;
    }
    var enableBtn = t.closest("[data-ae-enable]");
    if (enableBtn) {
      var enableId = enableBtn.getAttribute("data-ae-enable");
      api
        .apiRequest(employeePath(enableId, "/enable"), { method: "POST", body: {} })
        .then(function (r) {
          if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось включить."));
          setCredentials({
            fullName: r.data.fullName,
            email: r.data.email,
            temporaryPassword: r.data.temporaryPassword,
          });
          state.expandedId = enableId;
          return loadEmployees();
        })
        .catch(function (err) {
          alert(err.message || "Ошибка");
        });
      return;
    }
  });

  appEl.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!form || !form.getAttribute || !form.getAttribute("data-ae-edit-form")) return;
    ev.preventDefault();
    var uid = form.getAttribute("data-ae-edit-form");
    var errEl = form.querySelector("[data-ae-edit-error]");
    var fd = new FormData(form);
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = "";
    }
    api
      .apiRequest(employeePath(uid, ""), {
        method: "PATCH",
        body: {
          role: String(fd.get("role") || ""),
          b24UserId: Number(fd.get("b24UserId")),
        },
      })
      .then(function (r) {
        if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось сохранить."));
        state.editingId = null;
        return loadEmployees();
      })
      .then(function () {
        state.expandedId = uid;
        renderList();
      })
      .catch(function (err) {
        if (errEl) {
          errEl.textContent = err.message || "Ошибка";
          errEl.hidden = false;
        }
      });
  });

  window.addEventListener("pagehide", clearCredentials);
  window.addEventListener("beforeunload", clearCredentials);

  shell.ensureAuthenticated(function (user, reason) {
    if (reason === "forbidden" || !user) return;
    if (user.role !== "admin") {
      accessEl.textContent = "Недоступно для вашей роли";
      accessEl.classList.remove("clients-hidden");
      return;
    }
    shell.mountAuthenticatedChrome("admin-employees", {
      showClients: true,
      showAdminAccess: true,
      showAccessWorkspace: true,
    });
    appEl.classList.remove("clients-hidden");
    fillRoleSelect();
    loadEmployees().catch(function (err) {
      accessEl.textContent = err.message || "Ошибка загрузки";
      accessEl.classList.remove("clients-hidden");
    });
  });
})();