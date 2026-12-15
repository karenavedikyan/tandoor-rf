(function () {
  "use strict";

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderBold(segment) {
    return segment.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  }

  function renderMarkdown(text) {
    var lines = String(text).replace(/\r\n/g, "\n").split("\n");
    var html = [];
    var inList = false;

    function closeList() {
      if (inList) {
        html.push("</ul>");
        inList = false;
      }
    }

    lines.forEach(function (rawLine) {
      var line = rawLine.replace(/\s+$/, "");
      var listMatch = /^[-*]\s+(.+)$/.exec(line);
      if (listMatch) {
        if (!inList) {
          closeList();
          html.push("<ul>");
          inList = true;
        }
        html.push("<li>" + renderBold(escapeHtml(listMatch[1])) + "</li>");
        return;
      }
      closeList();
      if (line === "") {
        html.push("<br />");
        return;
      }
      html.push("<p>" + renderBold(escapeHtml(line)) + "</p>");
    });
    closeList();
    return html.join("");
  }

  window.LkAnalystChatMarkdown = { renderMarkdown: renderMarkdown };
})();