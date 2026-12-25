(function () {
  "use strict";
  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  if (!api || !shell) return;

  var appEl = document.getElementById("kb-app");
  var stateEl = document.getElementById("kb-state");
  var titleEl = document.getElementById("kb-page-title");
  var subtitleEl = document.getElementById("kb-page-subtitle");
  var meCache = null;
  var TYPE_LABELS = {};
  var DEPT_LABELS = {};

  var UPLOAD_STATE_LABELS = {
    queue: "В очереди",
    done: "Обработано",
    ask: "Нужен ответ",
    conf: "Ждёт админа",
  };

  function deptLabel(code) {
    return DEPT_LABELS[code] || code;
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

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function safeHttpUrl(url) {
    var t = String(url || "").trim();
    if (!/^https?:\/\//i.test(t)) return null;
    return t;
  }

  function uploadFileExt(name) {
    var parts = String(name || "").split(".");
    return parts.length > 1 ? parts.pop().toLowerCase() : "";
  }

  function uploadFileActionLabel(name) {
    var ext = uploadFileExt(name);
    return ext === "pdf" || ext === "jpg" || ext === "jpeg" || ext === "png" ? "Открыть" : "Скачать";
  }

  function renderUploadRow(u) {
    var kindLabel = u.kind === "file" ? "Файл" : u.kind === "link" ? "Ссылка" : "Заметка";
    var dt = fmtKbDate(u.created_at);
    var actionHtml = "";
    if (u.kind === "file") {
      actionHtml =
        '<a class="workspace-button workspace-button--secondary kb-upload-action" href="/api/kb/mine/uploads/' +
        encodeURIComponent(u.id) +
        '/file">' +
        esc(uploadFileActionLabel(u.name)) +
        "</a>";
    } else if (u.kind === "note") {
      actionHtml =
        '<button type="button" class="workspace-button workspace-button--secondary kb-upload-action" data-kb-note-toggle>Показать</button>';
    } else if (u.kind === "link") {
      var linkUrl = safeHttpUrl(u.url);
      if (linkUrl) {
        actionHtml =
          '<a class="workspace-button workspace-button--secondary kb-upload-action" href="' +
          esc(linkUrl) +
          '" target="_blank" rel="noopener noreferrer">Открыть</a>';
      }
    }
    var noteBody =
      u.kind === "note"
        ? '<p class="kb-upload-note-text kb-body-text clients-hidden" data-kb-note-body>' + esc(u.note_text || "") + "</p>"
        : "";
    var actions = actionHtml ? '<div class="kb-upload-actions">' + actionHtml + "</div>" : "";
    return (
      '<li class="kb-upload-item"><div class="kb-upload-item-head"><strong class="kb-upload-name">' +
      esc(u.name) +
      "</strong>" +
      actions +
      '</div><div class="kb-entry-meta">' +
      kindLabel +
      " · " +
      dt +
      (u.result_text ? " · " + esc(u.result_text) : "") +
      ' <span class="ork-tag">' +
      esc(UPLOAD_STATE_LABELS[u.state] || u.state) +
      "</span></div>" +
      noteBody +
      "</li>"
    );
  }

  function viewFromPath() {
    var p = window.location.pathname;
    if (p.indexOf("/kb/mine") === 0) return "mine";
    if (p.indexOf("/kb/review") === 0) return "review";
    return "browse";
  }

  function activeKey() {
    var v = viewFromPath();
    if (v === "mine") return "kb-mine";
    if (v === "review") return "kb-review";
    return "kb";
  }

  function request(path, opts) {
    return api.apiRequest(path, opts || {}).then(function (r) {
      if (r.response.status >= 400) throw new Error(api.extractErrorMessage(r.data, "Ошибка запроса."));
      return r.data;
    });
  }

  function showState(title, msg) {
    stateEl.classList.remove("clients-hidden");
    stateEl.innerHTML = "<strong>" + esc(title) + "</strong><p>" + esc(msg) + "</p>";
    appEl.classList.add("clients-hidden");
  }

  function tagChips(tags) {
    return (tags || [])
      .map(function (t) {
        return '<span class="ork-tag">#' + esc(t) + "</span>";
      })
      .join(" ");
  }

  function statusChip(entry) {
    var chips = "";
    if (entry.unconfirmed || entry.status === "draft" || entry.status === "review") {
      chips += '<span class="ork-tag">не подтверждено</span> ';
    }
    if (entry.status === "approved") chips += '<span class="ork-tag ork-tag--ok">утверждено</span> ';
    if (entry.status === "archive") chips += '<span class="ork-tag">архив</span> ';
    return chips;
  }

  function fmtKbDay(iso) {
    if (!iso) return "";
    var p = String(iso).slice(0, 10).split("-");
    if (p.length !== 3) return String(iso);
    return p[2] + "." + p[1] + "." + p[0];
  }

  function entryUsageMeta(entry) {
    if ((entry.used_count || 0) > 0) {
      return (
        "Агенты использовали: " +
        entry.used_count +
        " раз, последний раз " +
        fmtKbDay(entry.last_used_at || "")
      );
    }
    return "Агенты пока не использовали";
  }

  function entryExtraBadges(entry) {
    var html = "";
    if (entry.valid_until) {
      html += '<span class="kb-badge">Действует до ' + esc(fmtKbDay(entry.valid_until)) + "</span> ";
    }
    if (entry.origin === "staff_answer") {
      html += '<span class="kb-badge kb-badge--staff">Из ответа сотрудника</span> ';
    }
    var ref = entry.last_used_at || entry.created_at;
    if (entry.status === "approved" && ref && !(entry.used_count > 0)) {
      var days = (Date.now() - new Date(ref).getTime()) / 86400000;
      if (days >= 90) html += '<span class="kb-badge kb-badge--warn">Не использовалась 90 дней</span> ';
    }
    return html;
  }

  function renderBrowse() {
    titleEl.textContent = "База знаний";
    subtitleEl.textContent =
      "ИИ-агенты ОРК читают утверждённое. Черновики и записи на проверке они видят с пометкой «не подтверждено».";
    appEl.innerHTML =
      '<div class="kb-layout">' +
      '<aside class="ork-panel"><h2 class="ork-h2">Отделы</h2><ul class="kb-depts" id="kb-depts"></ul>' +
      '<h2 class="ork-h2">Разделы</h2><ul class="kb-types" id="kb-types"></ul>' +
      '<p class="kb-side-note">Список отделов правит администратор.</p></aside>' +
      '<section class="ork-panel"><div class="kb-list-toolbar">' +
      '<label class="ork-cl-search kb-list-search"><span class="ork-cl-search__ico" aria-hidden="true"></span>' +
      '<input id="kb-search" type="search" class="field__input" placeholder="Поиск по базе знаний" autocomplete="off" /></label>' +
      '<div class="kb-filter-row" id="kb-filters"></div></div>' +
      '<ul class="kb-entry-list" id="kb-list"></ul>' +
      '<p id="kb-empty" class="ork-muted clients-hidden">Ничего не найдено. Измените запрос или сбросьте фильтры.</p></section></div>';

    var selectedDept = "";
    var selectedType = "";

    function loadEntries() {
      var q = document.getElementById("kb-search").value.trim();
      var type = document.getElementById("kb-f-type").value;
      var tag = document.getElementById("kb-f-tag").value.trim();
      var status = document.getElementById("kb-f-status").value;
      var apiStatus = status === "unused90" ? "approved" : status;
      var source = document.getElementById("kb-f-source").value;
      var params =
        "?status=" +
        encodeURIComponent(apiStatus) +
        (q ? "&q=" + encodeURIComponent(q) : "") +
        (type ? "&type=" + encodeURIComponent(type) : "") +
        (tag ? "&tag=" + encodeURIComponent(tag) : "") +
        (selectedDept ? "&department=" + encodeURIComponent(selectedDept) : "") +
        (source ? "&source=" + encodeURIComponent(source) : "");
      request("/api/kb/entries" + params).then(function (data) {
        var list = document.getElementById("kb-list");
        var empty = document.getElementById("kb-empty");
        var statusFilter = status;
        var items = (data.items || []).filter(function (e) {
          if (selectedType && e.type !== selectedType) return false;
          if (statusFilter === "unused90") {
            if (e.status !== "approved") return false;
            var ref = e.last_used_at || e.created_at;
            if (!ref) return true;
            return !(e.used_count > 0) && Date.now() - new Date(ref).getTime() >= 90 * 86400000;
          }
          return true;
        });
        if (!items.length) {
          list.innerHTML = "";
          empty.classList.remove("clients-hidden");
          return;
        }
        empty.classList.add("clients-hidden");
        list.innerHTML = items
          .map(function (e) {
            return (
              '<li><a class="kb-entry-link" href="/kb/' +
              esc(e.id) +
              '">' +
              esc(e.title) +
              "</a>" +
              '<div class="kb-entry-meta">' +
              esc(TYPE_LABELS[e.type] || e.type) +
              " · " +
              esc(deptList(e.departments)) +
              " · " +
              tagChips(e.tags) +
              " " +
              statusChip(e) +
              entryExtraBadges(e) +
              '<span class="ork-tag">' +
              esc(pluralSources(e.sources_count)) +
              "</span>" +
              '<div class="kb-entry-usage">' +
              esc(entryUsageMeta(e)) +
              "</div></div></li>"
            );
          })
          .join("");
      });
    }

    request("/api/kb/departments").then(function (data) {
      var depts = document.getElementById("kb-depts");
      depts.innerHTML =
        '<li><button type="button" aria-current="true" data-dept="">Все</button></li>' +
        (data.items || [])
          .map(function (d) {
            return (
              '<li><button type="button" data-dept="' +
              esc(d.code) +
              '">' +
              esc(d.title) +
              " · " +
              (d.entry_count || 0) +
              "</button></li>"
            );
          })
          .join("");
      depts.querySelectorAll("button").forEach(function (btn) {
        btn.addEventListener("click", function () {
          selectedDept = btn.getAttribute("data-dept") || "";
          depts.querySelectorAll("button").forEach(function (b) {
            b.setAttribute("aria-current", b === btn ? "true" : "false");
          });
          renderTypes();
          loadEntries();
        });
      });
      renderTypes();
    });

    function renderTypes() {
      var types = document.getElementById("kb-types");
      var keys = Object.keys(TYPE_LABELS);
      types.innerHTML =
        '<li><button type="button" aria-current="true" data-type="">Все разделы</button></li>' +
        keys
          .map(function (k) {
            return '<li><button type="button" data-type="' + esc(k) + '">' + esc(TYPE_LABELS[k]) + "</button></li>";
          })
          .join("");
      types.querySelectorAll("button").forEach(function (btn) {
        btn.addEventListener("click", function () {
          selectedType = btn.getAttribute("data-type") || "";
          types.querySelectorAll("button").forEach(function (b) {
            b.setAttribute("aria-current", b === btn ? "true" : "false");
          });
          loadEntries();
        });
      });
    }

    document.getElementById("kb-filters").innerHTML =
      '<select id="kb-f-type" class="field__input kb-filter-ctl" aria-label="Раздел"><option value="">Раздел</option>' +
      Object.keys(TYPE_LABELS)
        .map(function (k) {
          return '<option value="' + esc(k) + '">' + esc(TYPE_LABELS[k]) + "</option>";
        })
        .join("") +
      '</select><input id="kb-f-tag" class="field__input kb-filter-ctl kb-filter-tag" type="text" placeholder="Тег" aria-label="Тег" />' +
      '<select id="kb-f-status" class="field__input kb-filter-ctl" aria-label="Статус"><option value="no_archive">Статус</option>' +
      '<option value="approved">Утверждено</option><option value="draft">Черновик</option>' +
      '<option value="review">На проверке</option><option value="archive">Архив</option>' +
      (meCache && meCache.isAdmin ? '<option value="unused90">Не использовалась 90 дней</option>' : "") +
      "</select>" +
      '<select id="kb-f-source" class="field__input kb-filter-ctl" aria-label="Источник"><option value="">Источник</option>' +
      '<option value="file">Файл</option><option value="link">Ссылка</option><option value="web">Интернет</option><option value="note">Заметка</option></select>' +
      '<button type="button" class="workspace-button workspace-button--secondary kb-filter-reset" id="kb-f-reset">Сбросить</button>';

    ["kb-search", "kb-f-type", "kb-f-tag", "kb-f-status", "kb-f-source"].forEach(function (id) {
      document.getElementById(id).addEventListener("change", loadEntries);
      document.getElementById(id).addEventListener("input", loadEntries);
    });
    document.getElementById("kb-f-reset").addEventListener("click", function () {
      document.getElementById("kb-search").value = "";
      document.getElementById("kb-f-type").value = "";
      document.getElementById("kb-f-tag").value = "";
      document.getElementById("kb-f-status").value = "no_archive";
      document.getElementById("kb-f-source").value = "";
      loadEntries();
    });
    loadEntries();
  }

  function renderMine() {
    titleEl.textContent = "Мои знания";
    subtitleEl.textContent = "";
    request("/api/kb/me").then(function (me) {
      var s = me.stats || {};
      appEl.innerHTML =
        '<p class="kb-muted-note">Библиотекарь читает загрузки, делит на факты, ищет дубли и противоречия. Спорное уходит администратору. Заметки и файлы видны только вам, пока запись не стала общей.</p>' +
        '<div class="kb-stats"><div class="kb-stat"><strong>' +
        (s.entries_with_contribution || 0) +
        '</strong><span>записей с моим вкладом</span></div><div class="kb-stat"><strong>' +
        (s.uploads || 0) +
        '</strong><span>загрузок</span></div><div class="kb-stat"><strong>' +
        (s.awaiting_answer || 0) +
        '</strong><span>ждут ответа</span></div></div>' +
        '<section class="ork-panel kb-upload-card"><h2 class="ork-h2">Добавить знания</h2>' +
        '<div class="kb-drop" id="kb-drop"><p>Перетащите файл сюда</p>' +
        '<button type="button" class="workspace-button workspace-button--secondary" id="kb-pick-file">Выбрать файл</button>' +
        '<input type="file" id="kb-file-input" hidden accept=".doc,.docx,.xls,.xlsx,.pdf,.jpg,.jpeg,.png" /></div>' +
        '<div class="kb-chip-row"><span class="kb-chip-soon">Аудио: скоро</span><span class="kb-chip-soon">Видео: скоро</span></div>' +
        '<div class="kb-upload-row"><input type="url" class="field__input" id="kb-link-url" placeholder="Ссылка" /><button type="button" class="workspace-button workspace-button--secondary" id="kb-link-add">Добавить</button></div>' +
        '<div class="kb-upload-row"><input type="text" class="field__input" id="kb-note-text" placeholder="Короткая заметка" /><button type="button" class="workspace-button workspace-button--secondary" id="kb-note-add">Добавить заметку</button></div>' +
        '<p id="kb-upload-msg" class="kb-status-msg clients-hidden" role="status"></p></section>' +
        '<section class="ork-panel"><h2 class="ork-h2">Мои загрузки</h2><ul class="kb-entry-list" id="kb-uploads"></ul></section>';

      function flash(msg) {
        var el = document.getElementById("kb-upload-msg");
        el.textContent = msg;
        el.classList.remove("clients-hidden");
      }

      var uploadsList = document.getElementById("kb-uploads");
      if (!uploadsList.dataset.kbActionsBound) {
        uploadsList.dataset.kbActionsBound = "1";
        uploadsList.addEventListener("click", function (ev) {
          var btn = ev.target.closest("[data-kb-note-toggle]");
          if (!btn) return;
          var row = btn.closest(".kb-upload-item");
          if (!row) return;
          var body = row.querySelector("[data-kb-note-body]");
          if (!body) return;
          var hidden = body.classList.contains("clients-hidden");
          if (hidden) {
            body.classList.remove("clients-hidden");
            btn.textContent = "Скрыть";
          } else {
            body.classList.add("clients-hidden");
            btn.textContent = "Показать";
          }
        });
      }

      function reloadUploads() {
        request("/api/kb/mine/uploads").then(function (data) {
          uploadsList.innerHTML = (data.items || []).map(renderUploadRow).join("");
        });
      }
      reloadUploads();

      var fileInput = document.getElementById("kb-file-input");
      document.getElementById("kb-pick-file").onclick = function () {
        fileInput.click();
      };
      function uploadFile(file) {
        if (!file) return;
        fetch("/api/kb/mine/uploads/file", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
          body: file,
        })
          .then(function (r) {
            return r.json().then(function (d) {
              if (!r.ok) throw new Error(d.message || d.error || "Ошибка загрузки.");
              return d;
            });
          })
          .then(function (d) {
            flash(d.message || "Добавлено в очередь Библиотекаря.");
            reloadUploads();
          })
          .catch(function (err) {
            flash(err.message || "Не удалось загрузить файл.");
          });
      }
      fileInput.onchange = function () {
        uploadFile(fileInput.files && fileInput.files[0]);
        fileInput.value = "";
      };
      var drop = document.getElementById("kb-drop");
      drop.addEventListener("dragover", function (e) {
        e.preventDefault();
        drop.classList.add("is-drag");
      });
      drop.addEventListener("dragleave", function () {
        drop.classList.remove("is-drag");
      });
      drop.addEventListener("drop", function (e) {
        e.preventDefault();
        drop.classList.remove("is-drag");
        uploadFile(e.dataTransfer.files && e.dataTransfer.files[0]);
      });

      document.getElementById("kb-link-add").onclick = function () {
        request("/api/kb/mine/uploads/link", {
          method: "POST",
          body: { url: document.getElementById("kb-link-url").value, name: document.getElementById("kb-link-url").value },
        }).then(function (d) {
          flash(d.message);
          document.getElementById("kb-link-url").value = "";
          reloadUploads();
        });
      };
      document.getElementById("kb-note-add").onclick = function () {
        request("/api/kb/mine/uploads/note", {
          method: "POST",
          body: { text: document.getElementById("kb-note-text").value },
        }).then(function (d) {
          flash(d.message);
          document.getElementById("kb-note-text").value = "";
          reloadUploads();
        });
      };
    });
  }

  var Q_KIND = { conflict: "Противоречие", dup: "Возможный дубль", private: "Конфиденциальное", web: "Из интернета" };

  function renderReview() {
    titleEl.textContent = "На согласование";
    subtitleEl.textContent = "Кто отвечает по отделам, определим позже. Пока решает администратор.";
    if (!meCache || !meCache.isAdmin) {
      showState("Нет доступа", "Раздел только для администратора");
      return;
    }
    request("/api/kb/review/questions").then(function (data) {
      appEl.innerHTML =
        '<div class="kb-review-tabs"><span class="ork-tag">Ждут решения: ' +
        (data.counts.open || 0) +
        '</span><span class="ork-tag ork-tag--ok">Решено: ' +
        (data.counts.decided || 0) +
        '</span></div><div id="kb-review-open"></div><h2 class="ork-h2">Решено</h2><div id="kb-review-done"></div>';

      function card(q, resolved) {
        var vb =
          q.variant_b && q.variant_b.text
            ? '<div class="kb-variant"><strong>Вариант B (' +
              esc(q.variant_b.who) +
              ")</strong><p>" +
              esc(q.variant_b.text) +
              "</p></div>"
            : "";
        var btns = resolved
          ? "<p class=\"ork-muted\">Итог: " + esc(q.result || q.state) + (q.comment_text ? " — " + esc(q.comment_text) : "") + "</p>"
          : '<div class="ork-actions kb-review-actions">' +
            '<button type="button" class="workspace-button workspace-button--primary" data-review-dec="accepted">Принять</button>' +
            '<button type="button" class="workspace-button workspace-button--secondary" data-review-dec="rejected">Отклонить</button>' +
            '<button type="button" class="workspace-button workspace-button--secondary" data-review-comment-open>Ответить комментарием</button></div>' +
            '<div class="kb-comment-panel clients-hidden">' +
            '<label class="ork-muted">Комментарий<textarea rows="3" class="ork-textarea kb-comment"></textarea></label>' +
            '<div class="ork-action-form__btns">' +
            '<button type="button" class="workspace-button workspace-button--primary" data-review-dec="answered">Отправить</button>' +
            '<button type="button" class="workspace-button workspace-button--secondary" data-review-comment-cancel>Отмена</button></div></div>';
        return (
          '<article class="kb-question-card" data-qid="' +
          esc(q.id) +
          '"><h3 class="ork-h2">' +
          esc(q.title) +
          '</h3><p class="ork-muted">' +
          esc(fmtKbDate(q.created_at)) +
          (q.entry_id ? ' · <a class="kb-text-link" href="/kb/' + esc(q.entry_id) + '">Запись</a>' : "") +
          ' <span class="ork-tag">' +
          esc(Q_KIND[q.kind] || q.kind) +
          "</span></p>" +
          '<div class="kb-variant"><strong>Вариант A (' +
          esc((q.variant_a && q.variant_a.who) || "") +
          ")</strong><p>" +
          esc((q.variant_a && q.variant_a.text) || "") +
          "</p></div>" +
          vb +
          (q.url ? '<p><a class="kb-text-link" href="' + esc(q.url) + '" target="_blank" rel="noopener noreferrer">Ссылка</a></p>' : "") +
          (q.hint_text ? '<p class="ork-muted">' + esc(q.hint_text) + "</p>" : "") +
          btns +
          "</article>"
        );
      }

      document.getElementById("kb-review-open").innerHTML = (data.open || []).map(function (q) {
        return card(q, false);
      }).join("");
      document.getElementById("kb-review-done").innerHTML = (data.decided || []).slice(0, 30).map(function (q) {
        return card(q, true);
      }).join("");

      appEl.querySelectorAll("[data-review-comment-open]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var cardEl = btn.closest(".kb-question-card");
          var panel = cardEl.querySelector(".kb-comment-panel");
          if (panel) panel.classList.remove("clients-hidden");
        });
      });
      appEl.querySelectorAll("[data-review-comment-cancel]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var panel = btn.closest(".kb-comment-panel");
          if (panel) {
            panel.classList.add("clients-hidden");
            var ta = panel.querySelector(".kb-comment");
            if (ta) ta.value = "";
          }
        });
      });
      appEl.querySelectorAll("[data-review-dec]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var cardEl = btn.closest(".kb-question-card");
          var id = cardEl.getAttribute("data-qid");
          var decision = btn.getAttribute("data-review-dec");
          var commentEl = cardEl.querySelector(".kb-comment");
          var comment = decision === "answered" && commentEl ? commentEl.value.trim() : null;
          if (decision === "answered" && !comment) {
            window.alert("Введите комментарий.");
            return;
          }
          request("/api/kb/review/questions/" + id + "/decide", {
            method: "POST",
            body: { decision: decision, comment: comment },
          }).then(function () {
            renderReview();
            if (shell.syncKbNav) shell.syncKbNav();
          });
        });
      });
    });
  }

  function lkHomeHref() {
    var user = shell.getActorUser && shell.getActorUser();
    if (user && shell.canReadClients && !shell.canReadClients(user)) return "/profile";
    return "/clients";
  }

  function boot() {
    request("/api/kb/me")
      .then(function (me) {
        meCache = me;
        TYPE_LABELS = me.typeLabels || {};
        var v = viewFromPath();
        if (!me.isAdmin && (v === "browse" || v === "review")) {
          window.location.replace(lkHomeHref());
          return;
        }
        stateEl.classList.add("clients-hidden");
        appEl.classList.remove("clients-hidden");
        if (v === "mine") {
          renderMine();
          return;
        }
        return request("/api/kb/departments").then(function (depts) {
          DEPT_LABELS = {};
          (depts.items || []).forEach(function (d) {
            DEPT_LABELS[d.code] = d.title;
          });
          if (v === "review") renderReview();
          else renderBrowse();
        });
      })
      .catch(function (err) {
        showState("Ошибка", (err && err.message) || "Не удалось загрузить раздел.");
      });
  }

  shell.mountAuthenticatedShell(activeKey(), function () {
    boot();
  });
})();