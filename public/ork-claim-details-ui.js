(function (global) {
  "use strict";

  function splitSectionTitle(title) {
    var t = String(title || "");
    var i = t.indexOf(" · ");
    if (i < 0) return { name: t, subtitle: "" };
    return { name: t.slice(0, i), subtitle: t.slice(i + 3) };
  }

  function pluralChatMessages(n) {
    var num = Number(n) || 0;
    var mod10 = num % 10;
    var mod100 = num % 100;
    if (mod100 >= 11 && mod100 <= 14) return num + " сообщений";
    if (mod10 === 1) return num + " сообщение";
    if (mod10 >= 2 && mod10 <= 4) return num + " сообщения";
    return num + " сообщений";
  }

  function chatDetailSubtitle(chat) {
    chat = chat || {};
    var n = chat.count || 0;
    if (!n) return "В общем чате пока нет сообщений";
    var tail =
      chat.last_author_kind === "agent"
        ? "последним писал агент"
        : chat.last_author_kind === "human"
          ? "последним писал человек"
          : "";
    return "В общем чате: " + pluralChatMessages(n) + (tail ? " · " + tail : "");
  }

  function approvalsDetailSubtitle(approvals, hasApprovals) {
    var list = approvals || [];
    if (!list.length) return hasApprovals ? "пока не было" : "";
    var sui = global.OrkClaimSectionsUi;
    var full = sui ? sui.approvalsSummary(list) : "Согласования";
    return full.replace(/^Согласования · /, "") || "пока не было";
  }

  function documentsDetailSubtitle(mediaCount, b24FilesInTask) {
    var n = mediaCount || 0;
    if (n) return "файлов: " + n;
    if (b24FilesInTask) return "файлы в задаче Битрикс24";
    return "пока не было";
  }

  function draftsDetailSubtitle(drafts) {
    var list = drafts || [];
    return list.length ? "черновиков: " + list.length : "пока не было";
  }

  function detailRowNeedsAttention(id, input) {
    input = input || {};
    if (id === "intake" && input.intake && input.intake.missing && input.intake.missing.length) return true;
    if (id === "expert" && input.openExpertRequest && !input.openExpertRequest.closed_at) {
      if (input.openExpertRequest.expert_user_id === input.viewerUserId) return true;
      if (!input.openExpertRequest.answered_at) return true;
    }
    if (id === "approvals" && input.mineApprovalsCount > 0) return true;
    return false;
  }

  /** @returns {Array<{id:string,link?:boolean,title:string,subtitle:string,attention:boolean}>} */
  function buildDetailRows(input) {
    input = input || {};
    var sui = global.OrkClaimSectionsUi;
    if (!sui) return [];
    var hasDrafts = (input.enriched_drafts || []).length > 0;
    var agentWork = input.hasAgentWork;
    var b24FilesInTask = Boolean(input.b24FilesInTask);
    var sections = sui.defaultSections({
      intake: input.intake,
      chat: input.chat,
      agent_work: input.agent_work,
      approvals: input.approvals,
      events: input.events,
      mediaCount: input.mediaCount,
      claim: input.claim,
      hasExpert: Boolean(input.openExpertRequest),
      hasDrafts: hasDrafts,
      hasApprovals: input.hasApprovals,
      hasAgentWork: false,
    });

    var rows = [];
    sections.forEach(function (sec) {
      if (sec.id === "agents") return;
      if (sec.id === "meta") return;
      var title = sec.title;
      var subtitle = "";
      var attention = detailRowNeedsAttention(sec.id, input);
      if (sec.id === "chat") {
        title = "Чат рекламации";
        subtitle = chatDetailSubtitle(input.chat);
        rows.push({ id: "chat", link: true, title: title, subtitle: subtitle, attention: attention });
        return;
      }
      if (sec.id === "documents") {
        rows.push({
          id: "documents",
          title: "Документы",
          subtitle: documentsDetailSubtitle(input.mediaCount, b24FilesInTask),
          attention: attention,
        });
        return;
      }
      if (sec.id === "drafts") {
        rows.push({
          id: "drafts",
          title: "Черновики агентов",
          subtitle: draftsDetailSubtitle(input.enriched_drafts),
          attention: attention,
        });
        return;
      }
      if (sec.id === "approvals") {
        rows.push({
          id: "approvals",
          title: "Согласования",
          subtitle: approvalsDetailSubtitle(input.approvals, input.hasApprovals),
          attention: attention,
        });
        return;
      }
      if (sec.id === "analysis") {
        rows.push({ id: "analysis", title: "Анализ", subtitle: "сроки, клиент, похожие случаи", attention: false });
        return;
      }
      var split = splitSectionTitle(title);
      rows.push({
        id: sec.id,
        title: split.name,
        subtitle: split.subtitle,
        attention: attention,
      });
    });

    if (input.hasApprovals && !rows.some(function (r) { return r.id === "approvals"; })) {
      rows.push({
        id: "approvals",
        title: "Согласования",
        subtitle: approvalsDetailSubtitle(input.approvals, input.hasApprovals),
        attention: detailRowNeedsAttention("approvals", input),
      });
    }
    var metaTitle = sui.metaSummary(input.claim);
    var metaSplit = splitSectionTitle(metaTitle);
    rows.push({
      id: "meta",
      title: "Сведения",
      subtitle: metaSplit.subtitle || metaSplit.name.replace(/^Сведения · /, ""),
      attention: false,
    });

    var order = [
      "intake",
      "chat",
      "expert",
      "drafts",
      "approvals",
      "documents",
      "timeline",
      "analysis",
      "meta",
    ];
    rows.sort(function (a, b) {
      var ia = order.indexOf(a.id);
      var ib = order.indexOf(b.id);
      if (ia < 0) ia = 99;
      if (ib < 0) ib = 99;
      return ia - ib;
    });
    return rows;
  }

  function detailTileIconHtml(id) {
    var ui = global.OrkClaimIconsUi;
    if (ui && ui.detailIcon) return ui.detailIcon(id, 18);
    return '<span class="' + detailTileGlyphClass(id) + '" aria-hidden="true"></span>';
  }

  function detailChevronHtml(link, size) {
    var ui = global.OrkClaimIconsUi;
    var px = Number(size) > 0 ? Number(size) : 16;
    if (ui && ui.svg) return ui.svg("chevron-down", px);
    return link
      ? '<span class="ork-detail-row__arrow" aria-hidden="true"></span>'
      : '<span class="ork-detail-row__chev" aria-hidden="true"></span>';
  }

  function detailTileGlyphClass(id) {
    var map = {
      intake: "data",
      chat: "chat",
      expert: "expert",
      drafts: "drafts",
      approvals: "approvals",
      documents: "documents",
      timeline: "timeline",
      analysis: "analysis",
      meta: "meta",
    };
    return "ork-dtile__glyph ork-dtile__glyph--" + (map[id] || "data");
  }

  function renderDetailsTilesCard(rows, esc, opts) {
    opts = opts || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var openMap = opts.openMap || {};
    var claimId = opts.claimId || "";
    var list = rows || [];
    var cols = 4;
    var row1 = list.slice(0, cols);
    var row2 = list.slice(cols);

    function tileHtml(row) {
      var open = Boolean(openMap[row.id]);
      var subCls = row.attention ? " ork-dtile__sub--attention" : "";
      var chev = detailChevronHtml(row.link);
      var top =
        '<span class="ork-dtile__top">' +
        '<span class="ork-dtile__icon-wrap">' +
        detailTileIconHtml(row.id) +
        "</span>" +
        chev +
        "</span>";
      var textBlock =
        '<span class="ork-dtile__title ork-detail-row__title">' +
        esc(row.title) +
        '</span><span class="ork-dtile__sub ork-detail-row__sub' +
        subCls +
        '">' +
        esc(row.subtitle) +
        "</span>";
      if (row.link) {
        return (
          '<a class="ork-dtile ork-dtile--link" data-testid="ork-detail-' +
          esc(row.id) +
          '" href="/ork/chats?claim=' +
          esc(claimId) +
          '">' +
          top +
          textBlock +
          "</a>"
        );
      }
      return (
        '<button type="button" class="ork-dtile' +
        (open ? " ork-dtile--open" : "") +
        '" data-testid="ork-detail-' +
        esc(row.id) +
        '" data-claim-detail-toggle="' +
        esc(row.id) +
        '" aria-expanded="' +
        (open ? "true" : "false") +
        '" aria-controls="ork-detail-body-' +
        esc(row.id) +
        '">' +
        top +
        textBlock +
        "</button>"
      );
    }

    var panels = "";
    list.forEach(function (row) {
      if (row.link) return;
      var open = Boolean(openMap[row.id]);
      panels +=
        '<div class="ork-dtile-panel' +
        (open ? "" : " clients-hidden") +
        '" id="ork-detail-body-' +
        esc(row.id) +
        '"><div class="ork-dtile-panel__head"><span class="ork-dtile-panel__title">' +
        esc(row.title) +
        '</span><button type="button" class="pc-link" data-claim-detail-collapse="' +
        esc(row.id) +
        '">Свернуть</button></div>' +
        '<div class="ork-dtile-panel__body">' +
        (opts.panelHtml && opts.panelHtml[row.id] ? opts.panelHtml[row.id] : "") +
        "</div></div>";
    });

    function rowHtml(cells) {
      var padded = cells.slice();
      if (padded.length > 0) {
        while (padded.length < cols) padded.push(null);
      }
      return (
        '<div class="ork-dtiles__row" style="--ork-dtiles-cols:' +
        cols +
        '">' +
        padded
          .map(function (row) {
            if (row === null) {
              return '<span class="ork-dtile ork-dtile--pad" aria-hidden="true"></span>';
            }
            return tileHtml(row);
          })
          .join("") +
        "</div>"
      );
    }

    return (
      '<section class="ork-claim-card ork-dtiles" data-testid="ork-details">' +
      '<h2 class="ork-details__heading">Подробности</h2>' +
      '<div class="ork-dtiles__grid">' +
      rowHtml(row1) +
      (row2.length ? rowHtml(row2) : "") +
      "</div>" +
      panels +
      "</section>"
    );
  }

  function renderDetailsCard(rows, esc, opts) {
    opts = opts || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var openMap = opts.openMap || {};
    var claimId = opts.claimId || "";
    var inner = (rows || [])
      .map(function (row) {
        var open = Boolean(openMap[row.id]);
        var subCls = row.attention ? " ork-detail-row__sub--attention" : "";
        var chev = detailChevronHtml(row.link, 18);
        var tag = row.link ? "a" : "button";
        var attrs = row.link
          ? ' class="ork-detail-row ork-detail-row--link" href="/ork/chats?claim=' + esc(claimId) + '"'
          : ' type="button" class="ork-detail-row" data-claim-detail-toggle="' +
            esc(row.id) +
            '" aria-expanded="' +
            (open ? "true" : "false") +
            '" aria-controls="ork-detail-body-' +
            esc(row.id) +
            '"';
        var icon = '<span class="ork-detail-row__icon-wrap" aria-hidden="true">' + detailTileIconHtml(row.id) + "</span>";
        var head =
          "<" +
          tag +
          attrs +
          ' data-testid="ork-detail-' +
          esc(row.id) +
          '">' +
          icon +
          '<span class="ork-detail-row__text"><span class="ork-detail-row__title">' +
          esc(row.title) +
          '</span><span class="ork-detail-row__sub' +
          subCls +
          '">' +
          esc(row.subtitle) +
          "</span></span>" +
          chev +
          "</" +
          tag +
          ">";
        if (row.link) return head;
        var body =
          '<div class="ork-detail-row__panel' +
          (open ? "" : " clients-hidden") +
          '" id="ork-detail-body-' +
          esc(row.id) +
          '">' +
          (opts.panelHtml && opts.panelHtml[row.id] ? opts.panelHtml[row.id] : "") +
          "</div>";
        return head + body;
      })
      .join("");
    return (
      '<section class="ork-claim-card ork-details" data-testid="ork-details">' +
      '<h2 class="ork-details__heading">Подробности</h2>' +
      '<div class="ork-details__list">' +
      inner +
      "</div></section>"
    );
  }

  var api = {
    splitSectionTitle: splitSectionTitle,
    chatDetailSubtitle: chatDetailSubtitle,
    detailRowNeedsAttention: detailRowNeedsAttention,
    buildDetailRows: buildDetailRows,
    renderDetailsCard: renderDetailsCard,
    renderDetailsTilesCard: renderDetailsTilesCard,
    detailTileGlyphClass: detailTileGlyphClass,
    pluralChatMessages: pluralChatMessages,
  };

  global.OrkClaimDetailsUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);