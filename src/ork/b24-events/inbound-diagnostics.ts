import type { Bitrix24TransportFailure } from "../../bitrix24/types";

const MAX_LOG_MESSAGE = 200;

const REDACT_PATTERNS: RegExp[] = [
  /https?:\/\/[^\s]+/gi,
  /rest\/\d+\/[a-z0-9_-]+\/?/gi,
  /\b(?:application_token|access_token|refresh_token|auth|webhook|token)[=:]\s*\S+/gi,
  /(?:POST_MESSAGE|postMessage|MESSAGE|message|text)\s*[=:]\s*\S+/gi,
  /\b[a-f0-9]{24,}\b/gi,
];

export type B24WebhookKeyHints = {
  topKeys: string[];
  dataKeys: string[];
  fieldsAfterKeys: string[];
};

function objectKeyNames(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>).sort();
}

function readNested(obj: unknown, path: string[]): unknown {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

export function b24WebhookBodyKeyHints(body: Record<string, unknown>): B24WebhookKeyHints {
  const data = body.data;
  const after =
    readNested(body, ["data", "FIELDS_AFTER"]) ??
    readNested(body, ["data", "fields_after"]) ??
    readNested(body, ["data", "Fields_After"]);
  return {
    topKeys: objectKeyNames(body),
    dataKeys: objectKeyNames(data),
    fieldsAfterKeys: objectKeyNames(after),
  };
}

export function sanitizeInboundLogMessage(raw: string): string {
  let text = raw.slice(0, MAX_LOG_MESSAGE * 2);
  for (const pattern of REDACT_PATTERNS) {
    text = text.replace(pattern, "[redacted]");
  }
  if (text.length > MAX_LOG_MESSAGE) {
    return `${text.slice(0, MAX_LOG_MESSAGE)}…`;
  }
  return text;
}

export function formatB24InboundProcessingError(err: unknown): {
  errorType: string;
  message: string;
  bitrixMethod?: string;
  bitrixCode?: string;
  httpStatus?: number;
} {
  const failure = err as Partial<Bitrix24TransportFailure> & { name?: string; message?: string };
  if (failure && failure.ok === false && typeof failure.code === "string") {
    return {
      errorType: "Bitrix24TransportFailure",
      message: sanitizeInboundLogMessage(String(failure.message ?? failure.code)),
      bitrixMethod: typeof (failure as { method?: string }).method === "string" ? (failure as { method?: string }).method : undefined,
      bitrixCode: failure.code,
      httpStatus: failure.httpStatus,
    };
  }
  if (err instanceof Error) {
    return {
      errorType: err.name || "Error",
      message: sanitizeInboundLogMessage(err.message || "unknown"),
    };
  }
  return {
    errorType: typeof err,
    message: sanitizeInboundLogMessage(String(err ?? "unknown")),
  };
}

export function formatInboundRejectedLogLine(
  reason: string,
  body: Record<string, unknown>,
  hints: B24WebhookKeyHints,
): string {
  const event = typeof body.event === "string" ? body.event : "";
  return `ORK B24 inbound event rejected reason=${reason} event=${event} topKeys=${hints.topKeys.join(",")} dataKeys=${hints.dataKeys.join(",")} fieldsAfterKeys=${hints.fieldsAfterKeys.join(",")}`;
}