(function () {
  "use strict";
  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  if (!api || !shell) return;

  var appEl = document.getElementById("kb-entry-app");
  var stateEl = document.getElementById("kb-entry-state");
  var TYPE_LABELS = {};
  var DEPT_LIST = [];
  var editOpen = false;

  function esc(s) {
    return shell.escapeHtml(s === null || s === undefined ? "" : String(s));
  }

  function deptLabel(code) {
    var row = DEPT_LIST.find(function (d) {
      return d.code === code;
    });
    return row ? row.title : code;
  }

  function deptList(codes) {
    return (codes || []).map(deptLabel).join(", ");
  }

  function pluralSources(count) {
    var n = Number(count) || 0;
    var m10 = n % 10;
    var m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return n + " источник";
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return n + " источника";
    return n + " источников";
  }

  function fmtKbDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var pad = function (x) {
      return String(x).padStart(2, "0");
    };
    var time = pad(d.getHours()) + ":" + pad(d.getMinutes());
    var now = new Date();
    if (d.getFullYear() === now.getFullYear()) {
      return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + " " + time;
    }
    return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + "." + d.getFullYear() + " " + time;
  }

  var SOURCE_KIND = { file: "Файл", link: "Ссылка", web: "Интернет", note: "Заметка" };

  function entryIdFromPath() {
    var m = window.location.pathname.match(/\/kb\/([0-9a-f-]{36})/i);
    return m ? m[1] : "";
  }

  function request(path, opts) {
    return api.apiRequest(path, opts || {}).then(function (r) {
      if (r.response.status >= 400) throw new Error(api.extractErrorMessage(r.data, "Ошибка запроса."));
      return r.data;
    });
  }

  function showState(msg) {
    stateEl.classList.remove("clients-hidden");
    stateEl.textContent = msg;
    appEl.classList.add("clients-hidden");
  }

  function buildChips(e, sources) {
    var chips = "";
    if (e.status === "draft" || e.status === "review") chips += '<span class="ork-tag">не подтверждено</span> ';
    if ((sources || []).some(function (s) {
      return s.kind === "web";
    })) {
      chips += '<span class="ork-tag">из интернета</span> ';
    }
    if (e.status === "approved") chips += '<span class="ork-tag ork-tag--ok">утверждено</span> ';
    if (e.status === "archive") chips += '<span class="ork-tag">архив</span> ';
    if (e.valid_until) {
      var p = String(e.valid_until).slice(0, 10).split("-");
      if (p.length === 3) chips += '<span class="kb-badge">Действует до ' + esc(p[2] + "." + p[1] + "." + p[0]) + "</span> ";
    }
    if (e.origin === "staff_answer") chips += '<span class="kb-badge kb-badge--staff">Из ответа сотрудника</span> ';
    chips += '<span class="ork-tag">' + esc(TYPE_LABELS[e.type] || e.type) + "</span>";
    (e.tags || []).forEach(function (t) {
      chips += ' <span class="ork-tag">#' + esc(t) + "</span>";
    });
    return chips;
  }

  function fieldsViewHtml(fields) {
    var keys = Object.keys(fields || {});
    if (!keys.length) return '<p class="ork-muted">Дополнительных полей нет.</p>';
    return (
      '<div class="ork-fields">' +
      keys
        .map(function (k) {
          return (
            '<div class="ork-field"><span class="ork-field__label">' +
            esc(k) +
            '</span><span class="ork-field__value">' +
            esc(String(fields[k])) +
            "</span></div>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function sourcesBlock(sources) {
    var n = (sources || []).length;
    var body = (sources || [])
      .map(function (s) {
        var unconf = s.kind === "web" ? ' <span class="ork-tag">не подтверждено</span>' : "";
        var link = s.url
          ? ' · <a class="kb-text-link" href="' + esc(s.url) + '" target="_blank" rel="noopener noreferrer">открыть</a>'
          : "";
        var date = s.source_date ? fmtKbDate(s.source_date) : fmtKbDate(s.created_at);
        return (
          '<div class="kb-source"><strong>' +
          esc(SOURCE_KIND[s.kind] || s.kind) +
          "</strong> · " +
          esc(s.name) +
          " · " +
          esc(s.author_label) +
          " · " +
          esc(date) +
          link +
          unconf +
          "</div>"
        );
      })
      .join("");
    return (
      '<section class="kb-sources-block" aria-labelledby="kb-sources-title">' +
      '<h2 class="ork-h2" id="kb-sources-title">Источники · ' +
      n +
      "</h2>" +
      body +
      "</section>"
    );
  }

  function bindActions(e, p) {
    if (document.getElementById("kb-approve")) {
      document.getElementById("kb-approve").onclick = function () {
        request("/api/kb/entries/" + e.id + "/approve", { method: "POST", body: {} }).then(load);
      };
    }
    if (document.getElementById("kb-archive")) {
      document.getElementById("kb-archive").onclick = function () {
        request("/api/kb/entries/" + e.id + "/archive", { method: "POST", body: {} }).then(load);
      };
    }
    if (document.getElementById("kb-submit")) {
      document.getElementById("kb-submit").onclick = function () {
        request("/api/kb/entries/" + e.id + "/submit-review", { method: "POST", body: {} }).then(load);
      };
    }
    if (document.getElementById("kb-edit-open")) {
      document.getElementById("kb-edit-open").onclick = function () {
        editOpen = true;
        render(lastPayload, TYPE_LABELS);
      };
    }
    if (document.getElementById("kb-edit-cancel")) {
      document.getElementById("kb-edit-cancel").onclick = function () {
        editOpen = false;
        render(lastPayload, TYPE_LABELS);
      };
    }
    if (p.canEdit && document.getElementById("kb-field-add")) {
      document.getElementById("kb-field-add").onclick = function () {
        var wrap = document.getElementById("kb-field-rows");
        var row = document.createElement("div");
        row.className = "kb-field-pair";
        row.innerHTML =
          '<label>Ключ<input class="field__input kb-f-key" type="text" /></label>' +
          '<label>Значение<input class="field__input kb-f-val" type="text" /></label>';
        wrap.appendChild(row);
      };
    }
    if (document.getElementById("kb-save-edit")) {
      document.getElementById("kb-save-edit").onclick = function () {
        var fields = {};
        document.querySelectorAll("#kb-field-rows .kb-field-pair").forEach(function (row) {
          var k = row.querySelector(".kb-f-key").value.trim();
          var v = row.querySelector(".kb-f-val").value.trim();
          if (k) fields[k] = v;
        });
        var tags = document
          .getElementById("kb-edit-tags")
          .value.split(",")
          .map(function (t) {
            return t.trim();
          })
          .filter(Boolean);
        var departments = [];
        document.querySelectorAll(".kb-dept-cb:checked").forEach(function (cb) {
          departments.push(cb.value);
        });
        var patchBody = {
          text: document.getElementById("kb-edit-text").value,
          tags: tags,
          departments: departments,
          fields: fields,
        };
        var vuEl = document.getElementById("kb-edit-valid-until");
        if (vuEl) patchBody.valid_until = vuEl.value ? vuEl.value : null;
        request("/api/kb/entries/" + e.id, {
          method: "PATCH",
          body: patchBody,
        }).then(function () {
          editOpen = false;
          load();
        });
      };
    }
  }

  var lastPayload = null;

  function render(data, typeLabels) {
    lastPayload = data;
    TYPE_LABELS = typeLabels || TYPE_LABELS;
    var e = data.entry;
    var p = data.permissions || {};
    var sources = data.sources || [];

    var adminBtns = "";
    if (p.canApprove) {
      if (e.status === "draft" || e.status === "review") {
        adminBtns +=
          '<button type="button" class="workspace-button workspace-button--primary" id="kb-approve">Подтвердить</button> ';
      }
      if (e.status !== "archive") {
        adminBtns +=
          '<button type="button" class="workspace-button workspace-button--secondary" id="kb-archive">В архив</button> ';
      }
    }
    if (p.canEdit && !editOpen) {
      adminBtns += '<button type="button" class="workspace-button workspace-button--secondary" id="kb-edit-open">Изменить</button>';
    }
    var userBtns =
      p.canSubmitReview && !editOpen
        ? '<button type="button" class="workspace-button workspace-button--primary" id="kb-submit">Отправить на проверку</button>' +
          '<p class="ork-muted">Подтвердить и архивировать запись может администратор.</p>'
        : !p.canApprove && !editOpen
          ? '<p class="ork-muted">Подтвердить и архивировать запись может администратор.</p>'
          : "";

    var viewPanel =
      '<div id="kb-view-panel" class="' +
      (editOpen ? "clients-hidden kb-view-panel" : "kb-view-panel") +
      '"><div class="kb-body-text">' +
      esc(e.text).replace(/\n/g, "<br>") +
      "</div>" +
      fieldsViewHtml(e.fields) +
      '<p class="kb-entry-usage">' +
      esc(
        (e.used_count || 0) > 0
          ? "Агенты использовали: " +
              e.used_count +
              " раз, последний раз " +
              (e.last_used_at ? fmtKbDate(e.last_used_at) : "—")
          : "Агенты пока не использовали",
      ) +
      "</p></div>";

    var fieldRows = Object.keys(e.fields || {})
      .map(function (k) {
        return (
          '<div class="kb-field-pair"><label>Ключ<input class="field__input kb-f-key" type="text" value="' +
          esc(k) +
          '" /></label><label>Значение<input class="field__input kb-f-val" type="text" value="' +
          esc(String(e.fields[k])) +
          '" /></label></div>'
        );
      })
      .join("");
    var deptChecks = DEPT_LIST.map(function (d) {
      var on = (e.departments || []).indexOf(d.code) >= 0;
      return (
        '<label class="ork-cp-check"><input type="checkbox" class="kb-dept-cb" value="' +
        esc(d.code) +
        '"' +
        (on ? " checked" : "") +
        " /> " +
        esc(d.title) +
        "</label>"
      );
    }).join("");
    var editPanel =
      '<div id="kb-edit-panel" class="kb-edit-panel' +
      (editOpen ? "" : " clients-hidden") +
      '"><label class="kb-edit-block">Текст<textarea id="kb-edit-text" class="ork-textarea" rows="8">' +
      esc(e.text) +
      '</textarea></label><div class="kb-edit-block"><h3 class="kb-edit-subtitle">Поля «ключ — значение»</h3><div id="kb-field-rows">' +
      fieldRows +
      '</div><button type="button" class="workspace-button workspace-button--secondary" id="kb-field-add">+ поле</button></div>' +
      '<div class="kb-edit-block"><h3 class="kb-edit-subtitle">Отделы</h3><div class="kb-dept-checks">' +
      deptChecks +
      '</div></div><label class="kb-edit-block kb-edit-tags">Теги (через запятую)<input id="kb-edit-tags" class="field__input" type="text" value="' +
      esc((e.tags || []).join(", ")) +
      '" /></label>' +
      (p.canApprove
        ? '<label class="kb-edit-block">Действует до<input id="kb-edit-valid-until" class="field__input" type="date" value="' +
          esc(e.valid_until ? String(e.valid_until).slice(0, 10) : "") +
          '" /><span class="ork-muted">Пустое поле — без срока.</span></label>'
        : "") +
      '<div class="ork-action-form__btns kb-edit-actions"><button type="button" class="workspace-button workspace-button--primary" id="kb-save-edit">Сохранить</button><button type="button" class="workspace-button workspace-button--secondary" id="kb-edit-cancel">Отмена</button></div></div>';

    var versions = (data.versions || [])
      .map(function (v) {
        return (
          "<li>v" +
          v.version_n +
          " — " +
          esc(v.author_label) +
          ": " +
          esc(v.change_summary) +
          " · " +
          esc(fmtKbDate(v.created_at)) +
          "</li>"
        );
      })
      .join("");

    var related = (data.related || [])
      .map(function (r) {
        return (
          '<li><a class="kb-text-link" href="/kb/' + esc(r.id) + '">' + esc(r.title) + "</a></li>"
        );
      })
      .join("");

    var mergeBlock =
      e.merged_count > 0
        ? "<p>Объединено записей: " + e.merged_count + ". Все источники и авторы сохранены.</p>"
        : "<p>Объединённых дублей нет.</p>";

    appEl.innerHTML =
      '<div class="kb-entry-grid"><div class="ork-panel">' +
      "<h1 class=\"clients-page-title\">" +
      esc(e.title) +
      '</h1><div class="kb-chip-row">' +
      buildChips(e, sources) +
      "</div>" +
      viewPanel +
      editPanel +
      '<div class="ork-actions" style="margin-top:12px">' +
      adminBtns +
      userBtns +
      "</div>" +
      sourcesBlock(sources) +
      '</div><aside class="ork-panel"><h2 class="ork-h2">Похожие записи и объединение</h2>' +
      mergeBlock +
      "<ul class=\"kb-related-list\">" +
      related +
      '</ul><h2 class="ork-h2">История версий</h2><ol>' +
      versions +
      '</ol><h2 class="ork-h2">Отделы и теги</h2><p>' +
      esc(deptList(e.departments)) +
      "</p><p>" +
      (e.tags || [])
        .map(function (t) {
          return "#" + esc(t);
        })
        .join(" ") +
      "</p></aside></div>";

    bindActions(e, p);
  }

  function load() {
    var id = entryIdFromPath();
    if (!id) {
      showState("Запись не найдена.");
      return;
    }
    Promise.all([
      request("/api/kb/entries/" + id),
      request("/api/kb/me"),
      request("/api/kb/departments"),
    ])
      .then(function (parts) {
        DEPT_LIST = parts[2].items || [];
        stateEl.classList.add("clients-hidden");
        appEl.classList.remove("clients-hidden");
        document.title = parts[0].entry.title + " | База знаний";
        render(parts[0], parts[1].typeLabels || {});
      })
      .catch(function (err) {
        showState((err && err.message) || "Не удалось загрузить запись.");
      });
  }

  shell.mountAuthenticatedShell("kb", function (user) {
    if (!user) return;
    request("/api/kb/me").then(function (me) {
      if (!me.isAdmin) {
        var home = "/clients";
        if (shell.canReadClients && !shell.canReadClients(user)) home = "/profile";
        window.location.replace(home);
        return;
      }
      load();
    }).catch(function (err) {
      showState((err && err.message) || "Не удалось загрузить запись.");
    });
  });
})();