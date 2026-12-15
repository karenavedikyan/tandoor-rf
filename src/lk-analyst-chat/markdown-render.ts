/** Safe subset of markdown for assistant replies (no raw HTML). */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderBold(segment: string): string {
  return segment.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

export function renderLkAnalystChatMarkdown(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const html: string[] = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      html.push("</ul>");
      inList = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const listMatch = /^[-*]\s+(.+)$/.exec(line);
    if (listMatch) {
      if (!inList) {
        closeList();
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${renderBold(escapeHtml(listMatch[1]!))}</li>`);
      continue;
    }
    closeList();
    if (line === "") {
      html.push("<br />");
      continue;
    }
    html.push(`<p>${renderBold(escapeHtml(line))}</p>`);
  }
  closeList();
  return html.join("");
}