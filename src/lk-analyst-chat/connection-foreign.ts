import type { LkAnalystChatConnectionType } from "./connection-types";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export function isForeignLkAnalystChatDataTransfer(
  type: LkAnalystChatConnectionType,
  apiUrl: string | null,
): boolean {
  if (type === "anthropic" || type === "perplexity") return true;
  if (type === "evo") return false;
  if (type !== "openai_compatible" || !apiUrl) return false;
  try {
    const host = new URL(apiUrl).hostname.toLowerCase();
    if (LOCAL_HOSTS.has(host)) return false;
    if (host.endsWith(".ru")) return false;
    return true;
  } catch {
    return true;
  }
}