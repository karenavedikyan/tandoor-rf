/** Разбор заголовка Accept для Streamable HTTP (JSON vs SSE). */

function parseAcceptTokens(accept: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!accept) return out;
  for (const part of accept.split(",")) {
    const media = part.trim().split(";")[0]?.trim().toLowerCase();
    if (media) out.add(media);
  }
  return out;
}

export function clientAcceptsJson(accept: string | undefined): boolean {
  const tokens = parseAcceptTokens(accept);
  if (tokens.size === 0) return true;
  return tokens.has("application/json") || tokens.has("*/*");
}

export function clientAcceptsEventStream(accept: string | undefined): boolean {
  return parseAcceptTokens(accept).has("text/event-stream");
}

/** true, если клиент допускает только SSE (без application/json). */
export function prefersSseResponse(accept: string | undefined): boolean {
  return clientAcceptsEventStream(accept) && !clientAcceptsJson(accept);
}