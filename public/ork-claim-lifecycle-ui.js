(function (global) {
  "use strict";

  function pluralClaimsRu(n) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 14) return n + " рекламаций";
    if (mod10 === 1) return n + " рекламация";
    if (mod10 >= 2 && mod10 <= 4) return n + " рекламации";
    return n + " рекламаций";
  }

  function claimRowsPreview(esc, rows, max) {
    var show = rows.slice(0, max || 6);
    var blocks = show.map(function (r) {
      return "<div class=\"ork-lc-row\">№" + esc(String(r.num || r.claim_no || "")) + " · " + esc(String(r.client || r.client_name || "")) + "</div>";
    });
    if (rows.length > show.length) {
      blocks.push("<div class=\"ork-lc-row ork-muted\">и ещё " + (rows.length - show.length) + "</div>");
    }
    return '<div class="ork-lc-rows">' + blocks.join("") + "</div>";
  }

  function modalTitles(modal) {
    var rows = modal.rows || [];
    var n = rows.length;
    var one = n === 1 ? rows[0] : null;
    var num = one ? String(one.num || one.claim_no || "") : "";
    if (modal.kind === "archive") {
      return one ? "В архив №" + num + "?" : "В архив " + pluralClaimsRu(n) + "?";
    }
    if (modal.kind === "purge") {
      return one ? "Удалить №" + num + " навсегда?" : "Удалить " + pluralClaimsRu(n) + " навсегда?";
    }
    return one ? "Удалить №" + num + "?" : "Удалить " + pluralClaimsRu(n) + "?";
  }

  function modalBody(modal, me) {
    if (modal.kind === "archive") {
      return "Рекламации пропадут из списка, дашборда и напоминаний, агенты перестанут по ним работать. Вернуть можно на вкладке «Архив».";
    }
    if (modal.kind === "purge") {
      return "Удаление безвозвратное: вместе с рекламацией удалятся согласования, черновики и ход работы. Задачи в Битрикс24 останутся. Удаление запишется в журнал.";
    }
  var admin = me && me.user && me.user.canManageDeletedClaims;
    if (admin) {
      return "Рекламации пропадут у всех сотрудников, агенты перестанут по ним работать. Вернуть можно 30 дней: вкладка «Архив», «Удалённые». Потом они удалятся окончательно.";
    }
    return "Рекламации пропадут у всех сотрудников, агенты перестанут по ним работать. Администратор может вернуть их в течение 30 дней. Потом они удалятся окончательно.";
  }

  function purgeExpect(modal) {
    var rows = modal.rows || [];
    if (rows.length === 1) return String(rows[0].num || rows[0].claim_no || "").trim();
    return String(rows.length);
  }

  function renderModalHtml(esc, modal, me) {
    if (!modal) return "";
    var rows = modal.rows || [];
    var n = rows.length;
    var one = n === 1;
    var confirmPh = modal.kind === "purge"
      ? "Для подтверждения введите номер рекламации: " + (one ? String(rows[0].num || rows[0].claim_no || "") : String(n))
      : "";
    var reasonBlock = modal.kind === "purge"
      ? '<label class="ork-lc-field"><span class="ork-lc-label">' + esc(confirmPh) + '</span><input class="field__input" data-lc-confirm autocomplete="off" value="' +
        esc(modal.confirm || "") + '"></label>'
      : '<label class="ork-lc-field"><span class="ork-lc-label">Причина, необязательно</span><input class="field__input" data-lc-reason maxlength="120" placeholder="Например: дубль, заведена по ошибке" value="' +
        esc(modal.reason || "") + '"></label>';
    var okLabel = modal.kind === "archive" ? "В архив" : modal.kind === "purge" ? "Удалить навсегда" : "Удалить";
    var okCls = modal.kind === "archive" ? "workspace-button--outline" : "workspace-button--danger-outline";
    var purgeDisabled = modal.kind === "purge" && String(modal.confirm || "").trim() !== purgeExpect(modal);
    var iconArchive = '<span class="ork-btn-icon" aria-hidden="true">📦</span>';
    var iconDel = '<span class="ork-btn-icon" aria-hidden="true">🗑</span>';
    var okIcon = modal.kind === "archive" ? iconArchive : iconDel;
    return '<div class="ork-lc-overlay" data-lc-overlay><div class="ork-lc-modal" role="dialog" aria-modal="true" aria-labelledby="ork-lc-title">' +
      '<button type="button" class="ork-lc-close" data-lc-cancel aria-label="Закрыть">×</button>' +
      '<h2 class="ork-h2" id="ork-lc-title">' + esc(modalTitles(modal)) + "</h2>" +
      claimRowsPreview(esc, rows) +
      '<p class="ork-muted ork-lc-body">' + esc(modalBody(modal, me)) + "</p>" + reasonBlock +
      '<div class="ork-lc-actions">' +
      '<button type="button" class="workspace-button workspace-button--secondary" data-lc-cancel>Отмена</button>' +
      '<button type="button" class="workspace-button ' + okCls + '"' + (purgeDisabled ? " disabled" : "") + " data-lc-ok>" + okIcon + esc(okLabel) + "</button></div>" +
      '<p class="ork-status" data-lc-status></p></div></div>';
  }

  function syncPurgeOk(root, modal) {
    var ok = root.querySelector("[data-lc-ok]");
    if (!ok || !modal || modal.kind !== "purge") return;
    ok.disabled = String(modal.confirm || "").trim() !== purgeExpect(modal);
  }

  function bindModal(root, getModal, setModal, onOk) {
    if (!root) return;
    root.querySelectorAll("[data-lc-overlay]").forEach(function (ov) {
      ov.addEventListener("click", function (e) {
        if (e.target === ov) setModal(null);
      });
    });
    root.querySelectorAll("[data-lc-cancel]").forEach(function (btn) {
      btn.addEventListener("click", function () { setModal(null); });
    });
    var lcReason = root.querySelector("[data-lc-reason]");
    if (lcReason) {
      lcReason.addEventListener("input", function () {
        var m = getModal();
        if (m) m.reason = lcReason.value;
      });
      lcReason.focus();
    }
    var lcConfirm = root.querySelector("[data-lc-confirm]");
    if (lcConfirm) {
      lcConfirm.addEventListener("input", function () {
        var m = getModal();
        if (m) {
          m.confirm = lcConfirm.value;
          syncPurgeOk(root, m);
        }
      });
      lcConfirm.focus();
    }
    root.querySelectorAll("[data-lc-ok]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var m = getModal();
        if (!m || btn.disabled) return;
        var body = { ids: m.ids };
        if (m.kind === "purge") body.confirm = String(m.confirm || "").trim();
        else body.reason = String(m.reason || "").trim();
        var path = m.kind === "archive" ? "archive" : m.kind === "purge" ? "purge" : "delete";
        onOk(path, body, root.querySelector("[data-lc-status]"));
      });
    });
  }

  global.OrkClaimLifecycleUi = {
    pluralClaimsRu: pluralClaimsRu,
    renderModalHtml: renderModalHtml,
    bindModal: bindModal,
    purgeExpect: purgeExpect,
  };
})(window);